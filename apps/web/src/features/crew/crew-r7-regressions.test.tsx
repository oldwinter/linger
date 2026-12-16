import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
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
  MAX_SYNC_ATTEMPTS,
  SYNC_BACKOFF_BASE_MS,
} from "./crew-diagnosis-remount";
import {
  cancelCrewDiagnosis,
  getCrewDiagnosisActiveTimerCountForTests,
  getCrewDiagnosisSnapshot,
  hydrateCrewDiagnosisFromOverview,
  resetCrewDiagnosisStoreForTests,
  setCrewDiagnosisPollIntervalForTests,
  setCrewDialogOpen,
  startCrewDiagnosis,
} from "./crew-diagnosis-store";
import {
  crewScopeKey,
  type CrewDiagnosisJob,
  type CrewHelperSummary,
  type CrewOverview,
  type CrewSuggestion,
} from "./crew-model";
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
    started_at: "2026-12-16T11:00:00Z",
    status: "running",
    template_lens: "auto",
    updated_at: "2026-12-16T11:00:01Z",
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
    created_at: "2026-12-16T11:00:00Z",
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
      updated_at: "2026-12-16T11:00:00Z",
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
      defaultOptions: { queries: { gcTime: Infinity, retry: false } },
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

function ToggleShellHarness({
  adapter,
  testId,
}: {
  readonly adapter: CrewApiAdapter;
  readonly testId: string;
}) {
  const [mounted, setMounted] = useState(true);
  return (
    <>
      <button
        data-testid={testId}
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

describe("PR #1392 R7 unified state-machine invariants (strict attempt ownership, unified retry budget & backoff, exact-once retirement)", () => {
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

  it("T1 [I1 P1]: stale uncancelled attempt A (202 AND rejection) is a pure no-op and never settles attempt C cancel or lets empty hydration flip to idle", async () => {
    const scopeKey = crewScopeKey("acct-1", "tenant-1");
    const jARunning = makeJob("cjob_r7_t1_a", {
      started_at: "2026-12-16T11:01:00Z",
      template_lens: "expert_panel",
      updated_at: "2026-12-16T11:01:01Z",
    });
    const jCRunning = makeJob("cjob_r7_t1_c", {
      started_at: "2026-12-16T11:01:05Z",
      template_lens: "expert_panel",
      updated_at: "2026-12-16T11:01:06Z",
    });

    for (const staleOutcome of ["resolve_202", "reject_error"] as const) {
      // Subcase 1: Attempt C already dropped 202 and is awaiting cancel verify GET.
      resetCrewDiagnosisStoreForTests();
      const attemptADeferred = createDeferred<CrewStartDiagnosisResult>();
      const attemptCDeferred = createDeferred<CrewStartDiagnosisResult>();
      const verifyGetDeferred = createDeferred<CrewOverview>();
      let startCalls = 0;
      let getCalls = 0;
      const adapter = makeAdapter({
        getOverview: vi.fn(() => {
          getCalls += 1;
          return verifyGetDeferred.promise;
        }),
        startDiagnosis: vi.fn(() => {
          startCalls += 1;
          return startCalls === 1
            ? attemptADeferred.promise
            : attemptCDeferred.promise;
        }),
      });
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: Infinity, retry: false } },
      });

      const startA = startCrewDiagnosis({
        accountId: "acct-1",
        adapter,
        queryClient: qc,
        templateLens: "expert_panel",
        tenantId: "tenant-1",
      });
      const startC = startCrewDiagnosis({
        accountId: "acct-1",
        adapter,
        queryClient: qc,
        templateLens: "expert_panel",
        tenantId: "tenant-1",
      });
      let cancelCResolved = false;
      const cancelC = cancelCrewDiagnosis({
        accountId: "acct-1",
        adapter,
        queryClient: qc,
        tenantId: "tenant-1",
      }).then(() => {
        cancelCResolved = true;
      });

      attemptCDeferred.reject(
        new TeamHubTransportError("attempt C 202 dropped"),
      );
      await Promise.resolve();
      await Promise.resolve();
      expect(getCalls).toBe(1);
      expect(cancelCResolved).toBe(false);

      // Stale uncancelled attempt A resolves or rejects -> MUST be a pure no-op.
      if (staleOutcome === "resolve_202") {
        attemptADeferred.resolve({
          kind: "accepted",
          response: { crew_state_version: 3, diagnosis_job: jARunning },
        });
      } else {
        attemptADeferred.reject(new TeamHubTransportError("attempt A failed"));
      }
      await startA;
      await Promise.resolve();

      expect(cancelCResolved).toBe(false);

      // Premature empty hydration before C's verify GET MUST NOT flip to idle.
      hydrateCrewDiagnosisFromOverview({
        accountId: "acct-1",
        adapter,
        overview: makeOverview({ diagnosis_job: undefined }),
        queryClient: qc,
        tenantId: "tenant-1",
      });
      const midSnap = getCrewDiagnosisSnapshot(scopeKey);
      expect(midSnap.phase).toBe("running");
      expect(midSnap.cancelling).toBe(true);
      expect(midSnap.error?.code).toBe("CREW_CANCEL_UNCONFIRMED");
      expect(cancelCResolved).toBe(false);

      // Resolve C's verify GET -> now C's cancel settles honestly.
      verifyGetDeferred.resolve(makeOverview({ diagnosis_job: undefined }));
      await Promise.all([startC, cancelC]);
      expect(cancelCResolved).toBe(true);
      expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("failed");
      expect(getCrewDiagnosisSnapshot(scopeKey).error?.code).toBe(
        "CREW_CANCEL_UNCONFIRMED",
      );

      // Subcase 2: Attempt C is still awaiting its own 202 with an active pre-202 cancel.
      resetCrewDiagnosisStoreForTests();
      const attemptA2Deferred = createDeferred<CrewStartDiagnosisResult>();
      const attemptC2Deferred = createDeferred<CrewStartDiagnosisResult>();
      const cancelCalls: Array<{ readonly job_id?: string }> = [];
      let startCalls2 = 0;
      const adapter2 = makeAdapter({
        cancelDiagnosis: vi.fn(async (_tenantId, body) => {
          cancelCalls.push(body ?? {});
          return {
            cancelled: true,
            diagnosis_job: { ...jCRunning, status: "cancelled" as const },
          };
        }),
        startDiagnosis: vi.fn(() => {
          startCalls2 += 1;
          return startCalls2 === 1
            ? attemptA2Deferred.promise
            : attemptC2Deferred.promise;
        }),
      });
      const qc2 = new QueryClient({
        defaultOptions: { queries: { gcTime: Infinity, retry: false } },
      });

      const startA2 = startCrewDiagnosis({
        accountId: "acct-1",
        adapter: adapter2,
        queryClient: qc2,
        templateLens: "expert_panel",
        tenantId: "tenant-1",
      });
      const startC2 = startCrewDiagnosis({
        accountId: "acct-1",
        adapter: adapter2,
        queryClient: qc2,
        templateLens: "expert_panel",
        tenantId: "tenant-1",
      });
      let cancelC2Resolved = false;
      const cancelC2 = cancelCrewDiagnosis({
        accountId: "acct-1",
        adapter: adapter2,
        queryClient: qc2,
        tenantId: "tenant-1",
      }).then(() => {
        cancelC2Resolved = true;
      });

      if (staleOutcome === "resolve_202") {
        attemptA2Deferred.resolve({
          kind: "accepted",
          response: { crew_state_version: 3, diagnosis_job: jARunning },
        });
      } else {
        attemptA2Deferred.reject(
          new TeamHubTransportError("attempt A2 failed"),
        );
      }
      await startA2;
      await Promise.resolve();

      expect(cancelC2Resolved).toBe(false);
      hydrateCrewDiagnosisFromOverview({
        accountId: "acct-1",
        adapter: adapter2,
        overview: makeOverview({ diagnosis_job: undefined }),
        queryClient: qc2,
        tenantId: "tenant-1",
      });
      expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("running");
      expect(getCrewDiagnosisSnapshot(scopeKey).cancelling).toBe(true);

      attemptC2Deferred.resolve({
        kind: "accepted",
        response: { crew_state_version: 4, diagnosis_job: jCRunning },
      });
      await Promise.all([startC2, cancelC2]);
      expect(cancelC2Resolved).toBe(true);
      expect(cancelCalls).toEqual([{ job_id: jCRunning.job_id }]);
      expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("idle");
    }
  });

  it("T2 [I2 P2]: rate-limits unsettled POST + empty HTTP 200 overview across 6 rapid unmount/remount cycles within 30ms (>= 1000ms wall-clock backoff)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-16T11:10:00.000Z"));
    const scopeKey = crewScopeKey("acct-1", "tenant-1");

    const startDeferred = createDeferred<CrewStartDiagnosisResult>();
    let initialDone = false;
    const remountGetTimestamps: number[] = [];
    const adapter = makeAdapter({
      getOverview: vi.fn(async () => {
        if (!initialDone) {
          initialDone = true;
          return makeOverview();
        }
        remountGetTimestamps.push(Date.now());
        // HTTP 200 empty overview (diagnosis_job omitted).
        return makeOverview({ diagnosis_job: undefined });
      }),
      startDiagnosis: vi.fn(() => startDeferred.promise),
    });

    const view = renderWithRealQueryClient(
      <ToggleShellHarness adapter={adapter} testId="toggle-r7-t2" />,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(initialDone).toBe(true);

    // Start unsettled POST -> unmount #1.
    void startCrewDiagnosis({
      accountId: "acct-1",
      adapter,
      queryClient: view.queryClient,
      tenantId: "tenant-1",
    });
    fireEvent.click(screen.getByTestId("toggle-r7-t2"));
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("idle");

    // 6 rapid unmount/remount cycles within 30ms (every 5ms).
    fireEvent.click(screen.getByTestId("toggle-r7-t2")); // Remount #1 at t = 0ms
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5);
    });
    for (let i = 0; i < 5; i += 1) {
      fireEvent.click(screen.getByTestId("toggle-r7-t2")); // Unmount
      fireEvent.click(screen.getByTestId("toggle-r7-t2")); // Remount
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5);
      });
    }

    // Strictly 1 GET within the first 30ms — never 6 GETs in 30ms!
    expect(remountGetTimestamps).toHaveLength(1);

    // Just before 1000ms wall-clock backoff -> still only 1 GET.
    const remainingBeforeSecond =
      remountGetTimestamps[0]! + SYNC_BACKOFF_BASE_MS - Date.now();
    expect(remainingBeforeSecond).toBeGreaterThan(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(remainingBeforeSecond - 1);
    });
    expect(remountGetTimestamps).toHaveLength(1);

    // Crossing >= 1000ms fires GET #2.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(remountGetTimestamps).toHaveLength(2);
    expect(
      remountGetTimestamps[1]! - remountGetTimestamps[0]!,
    ).toBeGreaterThanOrEqual(SYNC_BACKOFF_BASE_MS);

    // Trigger another remount -> waits >= 2000ms before GET #3, then stops at 3 with 0 timers.
    fireEvent.click(screen.getByTestId("toggle-r7-t2"));
    fireEvent.click(screen.getByTestId("toggle-r7-t2"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SYNC_BACKOFF_BASE_MS * 2 - 1);
    });
    expect(remountGetTimestamps).toHaveLength(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(remountGetTimestamps).toHaveLength(MAX_SYNC_ATTEMPTS);
    expect(
      remountGetTimestamps[2]! - remountGetTimestamps[1]!,
    ).toBeGreaterThanOrEqual(SYNC_BACKOFF_BASE_MS * 2);
    expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(0);

    // Further remounts / elapsed time produce 0 extra pre-202 GETs and 0 timers.
    fireEvent.click(screen.getByTestId("toggle-r7-t2"));
    fireEvent.click(screen.getByTestId("toggle-r7-t2"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(25_000);
    });
    expect(remountGetTimestamps).toHaveLength(MAX_SYNC_ATTEMPTS);
    expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    view.unmount();
  });

  it("T3 [I3 P2]: enforces one unified 3-attempt budget across remount + partial completed(J1) + pruned misses + stale replies over 16s with 0 live timers", async () => {
    vi.useFakeTimers();
    const scopeKey = crewScopeKey("acct-1", "tenant-1");
    const s1Id = "csug_r7_t3_s1";
    const j1Completed = makeJob("cjob_r7_t3_j1", {
      stage: "saving_suggestion",
      started_at: "2026-12-16T11:20:00Z",
      status: "completed",
      suggestion_id: s1Id,
      template_ids: ["expert_panel"],
      template_lens: "expert_panel",
      updated_at: "2026-12-16T11:20:03Z",
    });

    // Subcase A: 2 pruned misses THEN partial completed(J1) missing S1 ->
    // strictly 3 GETs total (never 6!), 0 live timers over 16s.
    vi.setSystemTime(new Date("2026-12-16T11:20:00.000Z"));
    const startDeferredA = createDeferred<CrewStartDiagnosisResult>();
    let initialDoneA = false;
    let remountGetsA = 0;
    const adapterA = makeAdapter({
      getOverview: vi.fn(async () => {
        if (!initialDoneA) {
          initialDoneA = true;
          return makeOverview();
        }
        remountGetsA += 1;
        if (remountGetsA <= 2) {
          return makeOverview({
            active_suggestion: undefined,
            crew_state_version: 4,
            diagnosis_job: undefined,
            recent_suggestions: [],
          });
        }
        // GET #3 returns partial completed(J1) missing S1.
        return makeOverview({
          active_suggestion: undefined,
          crew_state_version: 4,
          diagnosis_job: j1Completed,
        });
      }),
      startDiagnosis: vi.fn(() => startDeferredA.promise),
    });

    const viewA = renderWithRealQueryClient(
      <ToggleShellHarness adapter={adapterA} testId="toggle-r7-t3a" />,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    const startPA = startCrewDiagnosis({
      accountId: "acct-1",
      adapter: adapterA,
      queryClient: viewA.queryClient,
      templateLens: "expert_panel",
      tenantId: "tenant-1",
    });
    fireEvent.click(screen.getByTestId("toggle-r7-t3a"));
    await act(async () => {
      startDeferredA.resolve({
        kind: "accepted",
        response: { crew_state_version: 4, diagnosis_job: j1Completed },
      });
      await startPA;
    });

    fireEvent.click(screen.getByTestId("toggle-r7-t3a"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(25_000);
    });

    expect(remountGetsA).toBe(MAX_SYNC_ATTEMPTS);
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("failed");
    expect(getCrewDiagnosisSnapshot(scopeKey).error?.code).toBe(
      "CREW_OVERVIEW_SYNC_MISMATCH",
    );
    expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    viewA.unmount();

    // Subcase B: Partial completed(J1) missing S1 + stale out-of-order replies
    // over 16s -> strictly <= 3 GETs total (never 11 GETs!) and 0 live timers.
    resetCrewDiagnosisStoreForTests();
    setCrewDiagnosisPollIntervalForTests(20);
    vi.setSystemTime(new Date("2026-12-16T11:25:00.000Z"));
    const staleOlderJob = makeJob("cjob_r7_t3_old", {
      started_at: "2026-12-16T11:15:00Z",
      status: "running",
      updated_at: "2026-12-16T11:15:02Z",
    });
    const startDeferredB = createDeferred<CrewStartDiagnosisResult>();
    let initialDoneB = false;
    let syncGetsB = 0;
    const adapterB = makeAdapter({
      getOverview: vi.fn(async () => {
        if (!initialDoneB) {
          initialDoneB = true;
          return makeOverview();
        }
        syncGetsB += 1;
        if (syncGetsB === 1) {
          return makeOverview({
            active_suggestion: undefined,
            crew_state_version: 4,
            diagnosis_job: j1Completed,
          });
        }
        // Subsequent GETs return stale older overview replies.
        return makeOverview({
          active_suggestion: undefined,
          crew_state_version: 2,
          diagnosis_job: staleOlderJob,
        });
      }),
      startDiagnosis: vi.fn(() => startDeferredB.promise),
    });

    const viewB = renderWithRealQueryClient(
      <ToggleShellHarness adapter={adapterB} testId="toggle-r7-t3b" />,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    const startPB = startCrewDiagnosis({
      accountId: "acct-1",
      adapter: adapterB,
      queryClient: viewB.queryClient,
      templateLens: "expert_panel",
      tenantId: "tenant-1",
    });
    fireEvent.click(screen.getByTestId("toggle-r7-t3b"));
    await act(async () => {
      startDeferredB.resolve({
        kind: "accepted",
        response: { crew_state_version: 4, diagnosis_job: j1Completed },
      });
      await startPB;
    });

    fireEvent.click(screen.getByTestId("toggle-r7-t3b"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(25_000);
    });

    expect(syncGetsB).toBe(MAX_SYNC_ATTEMPTS);
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("failed");
    expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    viewB.unmount();

    // Subcase C: Delayed stale reply from an invalidated GET arrives AFTER
    // delivery -> MUST NOT re-arm any timer or mutate state.
    resetCrewDiagnosisStoreForTests();
    setCrewDiagnosisPollIntervalForTests(20);
    vi.setSystemTime(new Date("2026-12-16T11:28:00.000Z"));
    const s1 = makeSuggestion(s1Id);
    const startDeferredC = createDeferred<CrewStartDiagnosisResult>();
    const delayedStaleGet = createDeferred<CrewOverview>();
    let initialDoneC = false;
    let syncGetsC = 0;
    const adapterC = makeAdapter({
      getOverview: vi.fn(() => {
        if (!initialDoneC) {
          initialDoneC = true;
          return Promise.resolve(makeOverview());
        }
        syncGetsC += 1;
        return delayedStaleGet.promise;
      }),
      startDiagnosis: vi.fn(() => startDeferredC.promise),
    });

    const viewC = renderWithRealQueryClient(
      <ToggleShellHarness adapter={adapterC} testId="toggle-r7-t3c" />,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    const startPC = startCrewDiagnosis({
      accountId: "acct-1",
      adapter: adapterC,
      queryClient: viewC.queryClient,
      templateLens: "expert_panel",
      tenantId: "tenant-1",
    });
    fireEvent.click(screen.getByTestId("toggle-r7-t3c"));
    await act(async () => {
      startDeferredC.resolve({
        kind: "accepted",
        response: { crew_state_version: 4, diagnosis_job: j1Completed },
      });
      await startPC;
    });

    // Remount launches GET #1 (kept hanging in delayedStaleGet).
    fireEvent.click(screen.getByTestId("toggle-r7-t3c"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(syncGetsC).toBe(1);

    // Live hydration delivers S1 while GET #1 is still in flight.
    hydrateCrewDiagnosisFromOverview({
      accountId: "acct-1",
      adapter: adapterC,
      overview: makeOverview({
        active_suggestion: s1,
        crew_state_version: 5,
        diagnosis_job: j1Completed,
      }),
      queryClient: viewC.queryClient,
      tenantId: "tenant-1",
    });
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("ready");
    expect(getCrewDiagnosisSnapshot(scopeKey).completedSeq).toBe(1);

    // Delayed GET #1 resolves late with partial completed(J1) missing S1.
    await act(async () => {
      delayedStaleGet.resolve(
        makeOverview({
          active_suggestion: undefined,
          crew_state_version: 4,
          diagnosis_job: j1Completed,
        }),
      );
      await vi.advanceTimersByTimeAsync(25_000);
    });
    expect(syncGetsC).toBe(1);
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("ready");
    expect(getCrewDiagnosisSnapshot(scopeKey).completedSeq).toBe(1);
    expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    viewC.unmount();
  });

  it("T4 [I4 P2]: sync-failed J1 receiving same-job overview omitting suggestion_id keeps J1 unconsumed and immediately self-heals failed -> ready when J1 + S1 arrives", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-16T11:30:00.000Z"));
    const scopeKey = crewScopeKey("acct-1", "tenant-1");
    const overviewKey = crewOverviewQueryKey("tenant-1", "acct-1");
    const s1 = makeSuggestion("csug_r7_t4_s1", {
      headline: "Healed After Missing Suggestion ID",
    });
    const j1Completed = makeJob("cjob_r7_t4_j1", {
      stage: "saving_suggestion",
      started_at: "2026-12-16T11:30:00Z",
      status: "completed",
      suggestion_id: s1.id,
      template_ids: ["expert_panel"],
      template_lens: "expert_panel",
      updated_at: "2026-12-16T11:30:03Z",
    });
    const j1CompletedWithoutSugId = makeJob("cjob_r7_t4_j1", {
      stage: "saving_suggestion",
      started_at: "2026-12-16T11:30:00Z",
      status: "completed",
      suggestion_id: undefined,
      template_ids: ["expert_panel"],
      template_lens: "expert_panel",
      updated_at: "2026-12-16T11:30:03Z",
    });

    const startDeferred = createDeferred<CrewStartDiagnosisResult>();
    let initialDone = false;
    let remountGets = 0;
    const adapter = makeAdapter({
      getOverview: vi.fn(async () => {
        if (!initialDone) {
          initialDone = true;
          return makeOverview();
        }
        remountGets += 1;
        // Return same-job completed overview omitting suggestion_id on remount GETs.
        return makeOverview({
          active_suggestion: undefined,
          crew_state_version: 4,
          diagnosis_job: j1CompletedWithoutSugId,
        });
      }),
      startDiagnosis: vi.fn(() => startDeferred.promise),
    });

    const view = renderWithRealQueryClient(
      <ToggleShellHarness adapter={adapter} testId="toggle-r7-t4" />,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    const startP = startCrewDiagnosis({
      accountId: "acct-1",
      adapter,
      queryClient: view.queryClient,
      templateLens: "expert_panel",
      tenantId: "tenant-1",
    });
    fireEvent.click(screen.getByTestId("toggle-r7-t4"));
    await act(async () => {
      startDeferred.resolve({
        kind: "accepted",
        response: { crew_state_version: 4, diagnosis_job: j1Completed },
      });
      await startP;
    });

    // Remount exhausts 3 GETs returning completed(J1) omitting suggestion_id -> `failed`.
    fireEvent.click(screen.getByTestId("toggle-r7-t4"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(remountGets).toBe(MAX_SYNC_ATTEMPTS);
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("failed");
    expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(0);

    // Another cache hydration with same-job completed(J1) omitting suggestion_id
    // MUST NOT consume J1 or flip failed -> idle.
    hydrateCrewDiagnosisFromOverview({
      accountId: "acct-1",
      adapter,
      overview: makeOverview({
        active_suggestion: undefined,
        crew_state_version: 4,
        diagnosis_job: j1CompletedWithoutSugId,
      }),
      queryClient: view.queryClient,
      tenantId: "tenant-1",
    });
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("failed");
    expect(getCrewDiagnosisSnapshot(scopeKey).completedSeq).toBe(0);

    // Late overview carrying J1 + S1 MUST immediately self-heal failed -> ready once.
    hydrateCrewDiagnosisFromOverview({
      accountId: "acct-1",
      adapter,
      overview: makeOverview({
        active_suggestion: s1,
        crew_state_version: 5,
        diagnosis_job: j1Completed,
      }),
      queryClient: view.queryClient,
      tenantId: "tenant-1",
    });

    const healedSnap = getCrewDiagnosisSnapshot(scopeKey);
    expect(healedSnap.phase).toBe("ready");
    expect(healedSnap.completedSeq).toBe(1);
    expect(healedSnap.completedSuggestionId).toBe(s1.id);
    expect(healedSnap.error).toBeNull();
    expect(
      view.queryClient.getQueryData<CrewOverview>(overviewKey)
        ?.active_suggestion?.id,
    ).toBe(s1.id);
    view.unmount();
  });

  it("T5 [P2 #5]: pruned S1 delivery with dialog open or closed retires pendingCompletedSyncJob atomically so subsequent hydrations and remounts never double-increment completedSeq or revert to failed", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-16T11:40:00.000Z"));
    const scopeKey = crewScopeKey("acct-1", "tenant-1");
    const overviewKey = crewOverviewQueryKey("tenant-1", "acct-1");
    const s1 = makeSuggestion("csug_r7_t5_s1", {
      headline: "Delivered Once With Dialog Open",
    });
    const j1Completed = makeJob("cjob_r7_t5_j1", {
      stage: "saving_suggestion",
      started_at: "2026-12-16T11:40:00Z",
      status: "completed",
      suggestion_id: s1.id,
      template_ids: ["expert_panel"],
      template_lens: "expert_panel",
      updated_at: "2026-12-16T11:40:02Z",
    });

    // Subcase A: Dialog OPEN when pruned S1 hydration delivers.
    const startDeferredA = createDeferred<CrewStartDiagnosisResult>();
    let initialDoneA = false;
    let extraGetsA = 0;
    const adapterA = makeAdapter({
      getOverview: vi.fn(async () => {
        if (!initialDoneA) {
          initialDoneA = true;
          return makeOverview();
        }
        extraGetsA += 1;
        return makeOverview({
          active_suggestion: undefined,
          crew_state_version: 5,
          diagnosis_job: undefined,
        });
      }),
      startDiagnosis: vi.fn(() => startDeferredA.promise),
    });

    const viewA = renderWithRealQueryClient(
      <ToggleShellHarness adapter={adapterA} testId="toggle-r7-t5a" />,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    const runtimeA = {
      accountId: "acct-1",
      adapter: adapterA,
      queryClient: viewA.queryClient,
      tenantId: "tenant-1",
    };

    const startPA = startCrewDiagnosis({
      ...runtimeA,
      templateLens: "expert_panel",
    });
    fireEvent.click(screen.getByTestId("toggle-r7-t5a"));
    await act(async () => {
      startDeferredA.resolve({
        kind: "accepted",
        response: { crew_state_version: 4, diagnosis_job: j1Completed },
      });
      await startPA;
    });

    // Open dialog BEFORE pruned S1 hydration arrives.
    setCrewDialogOpen(scopeKey, true, runtimeA);
    expect(getCrewDiagnosisSnapshot(scopeKey).dialogOpen).toBe(true);

    // Pruned overview carrying active_suggestion = S1 hydrates while dialog is open.
    const prunedS1Overview = makeOverview({
      active_suggestion: s1,
      crew_state_version: 5,
      diagnosis_job: undefined,
    });
    hydrateCrewDiagnosisFromOverview({
      ...runtimeA,
      overview: prunedS1Overview,
    });

    const afterOpenDeliver = getCrewDiagnosisSnapshot(scopeKey);
    expect(afterOpenDeliver.completedSeq).toBe(1);
    expect(afterOpenDeliver.completedSuggestionId).toBe(s1.id);
    expect(afterOpenDeliver.phase).toBe("idle");
    expect(
      viewA.queryClient.getQueryData<CrewOverview>(overviewKey)
        ?.active_suggestion?.id,
    ).toBe(s1.id);

    // Repeated pruned S1 hydration, full J1+S1 hydration, empty hydration,
    // dialog close, and host remount MUST NEVER increment completedSeq twice or
    // revert to `failed`.
    hydrateCrewDiagnosisFromOverview({
      ...runtimeA,
      overview: prunedS1Overview,
    });
    hydrateCrewDiagnosisFromOverview({
      ...runtimeA,
      overview: makeOverview({
        active_suggestion: s1,
        crew_state_version: 6,
        diagnosis_job: j1Completed,
      }),
    });
    hydrateCrewDiagnosisFromOverview({
      ...runtimeA,
      overview: makeOverview({
        active_suggestion: undefined,
        crew_state_version: 7,
        diagnosis_job: undefined,
      }),
    });
    setCrewDialogOpen(scopeKey, false);
    fireEvent.click(screen.getByTestId("toggle-r7-t5a"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });

    const finalSnapA = getCrewDiagnosisSnapshot(scopeKey);
    expect(finalSnapA.completedSeq).toBe(1);
    expect(finalSnapA.phase).not.toBe("failed");
    expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(0);
    // Note: initial extraGetsA may be 1 if opening dialog launched GET before
    // hydration, but after delivery 0 further retries/failures occur.
    expect(extraGetsA).toBeLessThanOrEqual(1);
    viewA.unmount();

    // Subcase B: Dialog CLOSED when pruned S1 hydration delivers `ready` ->
    // subsequent pruned empty hydration + unmount/remount never revert `ready` to `failed`.
    resetCrewDiagnosisStoreForTests();
    setCrewDiagnosisPollIntervalForTests(20);
    const startDeferredB = createDeferred<CrewStartDiagnosisResult>();
    let initialDoneB = false;
    let postDeliverGetsB = 0;
    const adapterB = makeAdapter({
      getOverview: vi.fn(async () => {
        if (!initialDoneB) {
          initialDoneB = true;
          return makeOverview();
        }
        postDeliverGetsB += 1;
        return makeOverview({
          active_suggestion: undefined,
          crew_state_version: 7,
          diagnosis_job: undefined,
        });
      }),
      startDiagnosis: vi.fn(() => startDeferredB.promise),
    });

    const viewB = renderWithRealQueryClient(
      <ToggleShellHarness adapter={adapterB} testId="toggle-r7-t5b" />,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    const startPB = startCrewDiagnosis({
      accountId: "acct-1",
      adapter: adapterB,
      queryClient: viewB.queryClient,
      templateLens: "expert_panel",
      tenantId: "tenant-1",
    });
    fireEvent.click(screen.getByTestId("toggle-r7-t5b"));
    await act(async () => {
      startDeferredB.resolve({
        kind: "accepted",
        response: { crew_state_version: 4, diagnosis_job: j1Completed },
      });
      await startPB;
    });

    hydrateCrewDiagnosisFromOverview({
      accountId: "acct-1",
      adapter: adapterB,
      overview: prunedS1Overview,
      queryClient: viewB.queryClient,
      tenantId: "tenant-1",
    });
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("ready");
    expect(getCrewDiagnosisSnapshot(scopeKey).completedSeq).toBe(1);

    // Subsequent empty hydration + remount MUST stay `ready` with completedSeq === 1.
    hydrateCrewDiagnosisFromOverview({
      accountId: "acct-1",
      adapter: adapterB,
      overview: makeOverview({
        active_suggestion: undefined,
        crew_state_version: 6,
        diagnosis_job: undefined,
      }),
      queryClient: viewB.queryClient,
      tenantId: "tenant-1",
    });
    fireEvent.click(screen.getByTestId("toggle-r7-t5b"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });

    const finalSnapB = getCrewDiagnosisSnapshot(scopeKey);
    expect(finalSnapB.phase).toBe("ready");
    expect(finalSnapB.completedSeq).toBe(1);
    expect(postDeliverGetsB).toBe(0);
    expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(0);
    viewB.unmount();
  });

  it("T6 [P2 #6]: invalidated J1 unwinding asynchronously while J2 starts and remounts never strands J2 in idle and lets J2 issue its GET to reach ready", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-16T11:50:00.000Z"));
    const scopeKey = crewScopeKey("acct-1", "tenant-1");
    const overviewKey = crewOverviewQueryKey("tenant-1", "acct-1");
    const s2 = makeSuggestion("csug_r7_t6_s2", {
      headline: "J2 Reached Ready Despite J1 Unwind",
    });
    const j2Completed = makeJob("cjob_r7_t6_j2", {
      stage: "saving_suggestion",
      started_at: "2026-12-16T11:50:05Z",
      status: "completed",
      suggestion_id: s2.id,
      template_ids: ["expert_panel"],
      template_lens: "expert_panel",
      updated_at: "2026-12-16T11:50:08Z",
    });

    for (const j1UnwindOutcome of ["reject", "resolve"] as const) {
      resetCrewDiagnosisStoreForTests();
      setCrewDiagnosisPollIntervalForTests(20);
      vi.setSystemTime(new Date("2026-12-16T11:50:00.000Z"));

      const j1StartDeferred = createDeferred<CrewStartDiagnosisResult>();
      const j2StartDeferred = createDeferred<CrewStartDiagnosisResult>();
      const j1UnwindingGet = createDeferred<CrewOverview>();
      let startCalls = 0;
      let initialDone = false;
      let reconcileGets = 0;
      const adapter = makeAdapter({
        getOverview: vi.fn(() => {
          if (!initialDone) {
            initialDone = true;
            return Promise.resolve(makeOverview());
          }
          reconcileGets += 1;
          if (reconcileGets === 1) {
            // J1's remount GET stays open / unwinding asynchronously even after abort.
            return j1UnwindingGet.promise;
          }
          return Promise.resolve(
            makeOverview({
              active_suggestion: s2,
              crew_state_version: 5,
              diagnosis_job: j2Completed,
            }),
          );
        }),
        startDiagnosis: vi.fn(() => {
          startCalls += 1;
          return startCalls === 1
            ? j1StartDeferred.promise
            : j2StartDeferred.promise;
        }),
      });

      const view = renderWithRealQueryClient(
        <ToggleShellHarness adapter={adapter} testId="toggle-r7-t6" />,
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(initialDone).toBe(true);

      // 1. Start J1 -> unmount -> remount -> J1's reconcile GET #1 starts and hangs.
      void startCrewDiagnosis({
        accountId: "acct-1",
        adapter,
        queryClient: view.queryClient,
        templateLens: "expert_panel",
        tenantId: "tenant-1",
      });
      fireEvent.click(screen.getByTestId("toggle-r7-t6")); // unmount J1
      fireEvent.click(screen.getByTestId("toggle-r7-t6")); // remount -> GET #1 starts
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(reconcileGets).toBe(1);

      // 2. While J1's GET #1 is STILL unwinding asynchronously, start J2, unmount,
      // and remount!
      void startCrewDiagnosis({
        accountId: "acct-1",
        adapter,
        queryClient: view.queryClient,
        templateLens: "expert_panel",
        tenantId: "tenant-1",
      });
      fireEvent.click(screen.getByTestId("toggle-r7-t6")); // unmount J2
      fireEvent.click(screen.getByTestId("toggle-r7-t6")); // remount J2 while J1 still unwinding
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      // 3. J1's invalidated GET #1 finally finishes unwinding (reject OR resolve) ->
      // J2 MUST immediately issue GET #2 (never stranded in idle) and reach `ready`!
      await act(async () => {
        if (j1UnwindOutcome === "reject") {
          j1UnwindingGet.reject(new TeamHubTransportError("J1 aborted unwind"));
        } else {
          j1UnwindingGet.resolve(makeOverview({ diagnosis_job: undefined }));
        }
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(reconcileGets).toBe(2);
      const snap = getCrewDiagnosisSnapshot(scopeKey);
      expect(snap.phase).toBe("ready");
      expect(snap.completedSeq).toBe(1);
      expect(snap.completedSuggestionId).toBe(s2.id);
      expect(snap.job?.job_id).toBe(j2Completed.job_id);
      expect(
        view.queryClient.getQueryData<CrewOverview>(overviewKey)
          ?.active_suggestion?.id,
      ).toBe(s2.id);
      expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(0);
      view.unmount();
    }
  });

  it("T7 [P2 #7]: late completed(J1, S1) 202 from a non-superseded unmounted POST is never dropped after 3 pre-202 reconcile GETs exhaust and delivers ready cleanly", async () => {
    vi.useFakeTimers();
    const scopeKey = crewScopeKey("acct-1", "tenant-1");
    const overviewKey = crewOverviewQueryKey("tenant-1", "acct-1");
    const s1 = makeSuggestion("csug_r7_t7_s1", {
      headline: "Late 202 Survived Pre-202 Exhaustion",
    });
    const j1Completed = makeJob("cjob_r7_t7_j1", {
      stage: "saving_suggestion",
      started_at: "2026-12-16T12:00:00Z",
      status: "completed",
      suggestion_id: s1.id,
      template_ids: ["expert_panel"],
      template_lens: "expert_panel",
      updated_at: "2026-12-16T12:00:04Z",
    });

    for (const mountedWhen202Arrives of [false, true] as const) {
      resetCrewDiagnosisStoreForTests();
      setCrewDiagnosisPollIntervalForTests(20);
      vi.setSystemTime(new Date("2026-12-16T12:00:00.000Z"));

      const startDeferred = createDeferred<CrewStartDiagnosisResult>();
      let initialDone = false;
      let pre202Exhausted = false;
      let postInitialGets = 0;
      const adapter = makeAdapter({
        getOverview: vi.fn(async () => {
          if (!initialDone) {
            initialDone = true;
            return makeOverview();
          }
          postInitialGets += 1;
          if (!pre202Exhausted) {
            throw new TeamHubTransportError(
              `pre-202 GET #${postInitialGets} failed`,
            );
          }
          return makeOverview({
            active_suggestion: s1,
            crew_state_version: 5,
            diagnosis_job: j1Completed,
          });
        }),
        startDiagnosis: vi.fn(() => startDeferred.promise),
      });

      const view = renderWithRealQueryClient(
        <ToggleShellHarness adapter={adapter} testId="toggle-r7-t7" />,
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });

      // 1. Start unmounted POST while keeping POST pending.
      const startP = startCrewDiagnosis({
        accountId: "acct-1",
        adapter,
        queryClient: view.queryClient,
        templateLens: "expert_panel",
        tenantId: "tenant-1",
      });
      fireEvent.click(screen.getByTestId("toggle-r7-t7")); // unmount

      // 2. Remount and let all 3 pre-202 reconcile GETs exhaust to `failed`.
      fireEvent.click(screen.getByTestId("toggle-r7-t7")); // remount
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(postInitialGets).toBe(MAX_SYNC_ATTEMPTS);
      expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("failed");
      expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(0);

      pre202Exhausted = true;
      if (!mountedWhen202Arrives) {
        // Unmount before the late 202 arrives.
        fireEvent.click(screen.getByTestId("toggle-r7-t7"));
      }

      // 3. Late non-superseded POST resolves with 202 completed(J1, S1) ->
      // MUST NOT be dropped; transitions cleanly to target `job:J1` with a
      // fresh retry budget and delivers `ready`.
      await act(async () => {
        startDeferred.resolve({
          kind: "accepted",
          response: { crew_state_version: 4, diagnosis_job: j1Completed },
        });
        await startP;
      });

      if (!mountedWhen202Arrives) {
        // Remount immediately fetches S1 with fresh budget (0ms wait!).
        fireEvent.click(screen.getByTestId("toggle-r7-t7"));
        await act(async () => {
          await vi.advanceTimersByTimeAsync(0);
        });
      }

      expect(postInitialGets).toBe(MAX_SYNC_ATTEMPTS + 1);
      const readySnap = getCrewDiagnosisSnapshot(scopeKey);
      expect(readySnap.phase).toBe("ready");
      expect(readySnap.completedSeq).toBe(1);
      expect(readySnap.completedSuggestionId).toBe(s1.id);
      expect(readySnap.job?.job_id).toBe(j1Completed.job_id);
      expect(readySnap.error).toBeNull();
      expect(
        view.queryClient.getQueryData<CrewOverview>(overviewKey)
          ?.active_suggestion?.id,
      ).toBe(s1.id);
      expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(0);
      view.unmount();
    }
  });
});
