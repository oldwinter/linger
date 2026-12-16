import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { StrictMode, useState } from "react";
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
  getCrewDiagnosisActiveTimerCountForTests,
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
import { crewOverviewQueryKey, crewOverviewQueryOptions } from "./crew-queries";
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
    started_at: "2026-12-16T13:00:00Z",
    status: "running",
    template_lens: "auto",
    updated_at: "2026-12-16T13:00:01Z",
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
    created_at: "2026-12-16T13:00:00Z",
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
      updated_at: "2026-12-16T13:00:00Z",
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
  options?: { readonly strictMode?: boolean },
) {
  const queryClient =
    existingQueryClient ??
    new QueryClient({
      defaultOptions: { queries: { gcTime: Infinity, retry: false } },
    });
  const providers = (
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={makeRuntimeStub(accountId)}>
        {ui}
      </TeamHubRuntimeProvider>
    </QueryClientProvider>
  );
  const tree = options?.strictMode ? (
    <StrictMode>{providers}</StrictMode>
  ) : (
    providers
  );
  const utils = render(tree);
  return { ...utils, queryClient };
}

function ToggleShellHarness({
  adapter,
  initialMounted = true,
  mode = "background",
  testId,
}: {
  readonly adapter: CrewApiAdapter;
  readonly initialMounted?: boolean;
  readonly mode?: "background" | "workspace";
  readonly testId: string;
}) {
  const [mounted, setMounted] = useState(initialMounted);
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
        mode === "workspace" ? (
          <CrewShellHost
            accountId="acct-1"
            adapter={adapter}
            intent={null}
            mode="workspace"
            onClose={() => undefined}
            onOpenOrganizer={() => undefined}
            rooms={[]}
            tenantId="tenant-1"
          />
        ) : (
          <CrewShellHost
            accountId="acct-1"
            adapter={adapter}
            mode="background"
            onOpenOrganizer={() => undefined}
            tenantId="tenant-1"
          />
        )
      ) : null}
    </>
  );
}

describe("PR #1392 R9 mid-GET #3 remount budget & post-failure recovery invariants", () => {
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

  it("R9-1 [P2]: mid-GET #3 CrewShellHost unmount/remount + GET #3 partial resolve caps sync GETs strictly at 3 (0/1/3s) with 0 live timers, including hydrate-before-retain ordering", async () => {
    vi.useFakeTimers();
    const scopeKey = crewScopeKey("acct-1", "tenant-1");
    const s1 = makeSuggestion("csug_r9_1_s1");
    const j1Completed = makeJob("cjob_r9_1_j1", {
      stage: "saving_suggestion",
      started_at: "2026-12-16T13:10:00Z",
      status: "completed",
      suggestion_id: s1.id,
      template_ids: ["expert_panel"],
      template_lens: "expert_panel",
      updated_at: "2026-12-16T13:10:03Z",
    });
    const partialOverview = makeOverview({
      active_suggestion: undefined,
      crew_state_version: 4,
      diagnosis_job: j1Completed,
    });

    // Subcase A: real CrewShellHost unmount/remount while GET #3 is pending ->
    // GET #3 resolves partial -> strictly 3 sync GETs at 0/1/3s, failed, 0 timers.
    const t0A = Date.parse("2026-12-16T13:10:00.000Z");
    vi.setSystemTime(t0A);
    const get3DeferredA = createDeferred<CrewOverview>();
    let initialDoneA = false;
    const syncOffsetsA: number[] = [];
    const adapterA = makeAdapter({
      getOverview: vi.fn(() => {
        if (!initialDoneA) {
          initialDoneA = true;
          return Promise.resolve(makeOverview());
        }
        syncOffsetsA.push(Date.now() - t0A);
        if (syncOffsetsA.length <= 2) {
          return Promise.resolve(partialOverview);
        }
        if (syncOffsetsA.length === 3) {
          return get3DeferredA.promise;
        }
        return Promise.resolve(partialOverview);
      }),
      startDiagnosis: vi.fn(
        async (): Promise<CrewStartDiagnosisResult> => ({
          kind: "accepted",
          response: { crew_state_version: 4, diagnosis_job: j1Completed },
        }),
      ),
    });

    const viewA = renderWithRealQueryClient(
      <ToggleShellHarness adapter={adapterA} testId="toggle-r9-1a" />,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(initialDoneA).toBe(true);

    // Start 202 completed(J1, S1): GET #1 at 0s -> partial -> GET #2 at 1s ->
    // partial -> GET #3 launched at 3s and held pending.
    await act(async () => {
      await startCrewDiagnosis({
        accountId: "acct-1",
        adapter: adapterA,
        queryClient: viewA.queryClient,
        templateLens: "expert_panel",
        tenantId: "tenant-1",
      });
      await vi.advanceTimersByTimeAsync(SYNC_BACKOFF_BASE_MS);
      await vi.advanceTimersByTimeAsync(SYNC_BACKOFF_BASE_MS * 2);
    });

    expect(syncOffsetsA).toEqual([0, 1000, 3000]);
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("running");

    // Unmount and remount CrewShellHost while GET #3 is still pending.
    fireEvent.click(screen.getByTestId("toggle-r9-1a"));
    fireEvent.click(screen.getByTestId("toggle-r9-1a"));

    // Resolve GET #3 with partial J1, then advance 20s.
    await act(async () => {
      get3DeferredA.resolve(partialOverview);
      await vi.advanceTimersByTimeAsync(20_000);
    });

    expect(syncOffsetsA).toEqual([0, 1000, 3000]);
    expect(syncOffsetsA).toHaveLength(MAX_SYNC_ATTEMPTS);
    const snapA = getCrewDiagnosisSnapshot(scopeKey);
    expect(snapA.phase).toBe("failed");
    expect(snapA.error?.code).toBe("CREW_OVERVIEW_SYNC_MISMATCH");
    expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    viewA.unmount();

    // Subcase B: direct store invariant probe — explicit hydrate BEFORE retain
    // while GET #3 is pending AND when GET #3 settles while unmounted before remount.
    for (const settleBeforeRemount of [false, true] as const) {
      resetCrewDiagnosisStoreForTests();
      setCrewDiagnosisPollIntervalForTests(20);
      const t0B = Date.parse("2026-12-16T13:15:00.000Z");
      vi.setSystemTime(t0B);
      const get3DeferredB = createDeferred<CrewOverview>();
      const syncOffsetsB: number[] = [];
      const adapterB = makeAdapter({
        getOverview: vi.fn(() => {
          syncOffsetsB.push(Date.now() - t0B);
          if (syncOffsetsB.length <= 2) {
            return Promise.resolve(partialOverview);
          }
          if (syncOffsetsB.length === 3) {
            return get3DeferredB.promise;
          }
          return Promise.resolve(partialOverview);
        }),
        startDiagnosis: vi.fn(
          async (): Promise<CrewStartDiagnosisResult> => ({
            kind: "accepted",
            response: { crew_state_version: 4, diagnosis_job: j1Completed },
          }),
        ),
      });
      const qcB = new QueryClient({
        defaultOptions: { queries: { gcTime: Infinity, retry: false } },
      });
      const runtimeB = {
        accountId: "acct-1",
        adapter: adapterB,
        queryClient: qcB,
        tenantId: "tenant-1",
      };

      retainCrewDiagnosisScopeHost(scopeKey, runtimeB);
      await startCrewDiagnosis({
        ...runtimeB,
        templateLens: "expert_panel",
      });
      await vi.advanceTimersByTimeAsync(SYNC_BACKOFF_BASE_MS);
      await vi.advanceTimersByTimeAsync(SYNC_BACKOFF_BASE_MS * 2);
      expect(syncOffsetsB).toEqual([0, 1000, 3000]);

      // Unmount while GET #3 is pending.
      releaseCrewDiagnosisScopeHost(scopeKey);
      if (settleBeforeRemount) {
        get3DeferredB.resolve(partialOverview);
        await vi.advanceTimersByTimeAsync(0);
      }

      // Explicitly invoke hydrate BEFORE retain on the same remount!
      hydrateCrewDiagnosisFromOverview({
        ...runtimeB,
        overview: partialOverview,
      });
      retainCrewDiagnosisScopeHost(scopeKey, runtimeB);

      if (!settleBeforeRemount) {
        get3DeferredB.resolve(partialOverview);
      }
      await vi.advanceTimersByTimeAsync(20_000);

      expect(syncOffsetsB).toEqual([0, 1000, 3000]);
      expect(syncOffsetsB).toHaveLength(MAX_SYNC_ATTEMPTS);
      expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("failed");
      expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      releaseCrewDiagnosisScopeHost(scopeKey);
    }
  });

  it("R9-2 [P2]: mid-GET #3 CrewShellHost unmount/remount + GET #3 reject caps sync GETs strictly at 3 (0/1/3s) with 0 live timers, including hydrate-before-retain ordering", async () => {
    vi.useFakeTimers();
    const scopeKey = crewScopeKey("acct-1", "tenant-1");
    const s1 = makeSuggestion("csug_r9_2_s1");
    const j1Completed = makeJob("cjob_r9_2_j1", {
      stage: "saving_suggestion",
      started_at: "2026-12-16T13:20:00Z",
      status: "completed",
      suggestion_id: s1.id,
      template_ids: ["expert_panel"],
      template_lens: "expert_panel",
      updated_at: "2026-12-16T13:20:03Z",
    });
    const partialOverview = makeOverview({
      active_suggestion: undefined,
      crew_state_version: 4,
      diagnosis_job: j1Completed,
    });

    // Subcase A: real CrewShellHost unmount/remount while GET #3 is pending ->
    // GET #3 rejects -> strictly 3 sync GETs at 0/1/3s, failed, 0 live timers.
    const t0A = Date.parse("2026-12-16T13:20:00.000Z");
    vi.setSystemTime(t0A);
    const get3DeferredA = createDeferred<CrewOverview>();
    let initialDoneA = false;
    const syncOffsetsA: number[] = [];
    const adapterA = makeAdapter({
      getOverview: vi.fn(() => {
        if (!initialDoneA) {
          initialDoneA = true;
          return Promise.resolve(makeOverview());
        }
        syncOffsetsA.push(Date.now() - t0A);
        if (syncOffsetsA.length <= 2) {
          return Promise.resolve(partialOverview);
        }
        if (syncOffsetsA.length === 3) {
          return get3DeferredA.promise;
        }
        return Promise.resolve(partialOverview);
      }),
      startDiagnosis: vi.fn(
        async (): Promise<CrewStartDiagnosisResult> => ({
          kind: "accepted",
          response: { crew_state_version: 4, diagnosis_job: j1Completed },
        }),
      ),
    });

    const viewA = renderWithRealQueryClient(
      <ToggleShellHarness adapter={adapterA} testId="toggle-r9-2a" />,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(initialDoneA).toBe(true);

    await act(async () => {
      await startCrewDiagnosis({
        accountId: "acct-1",
        adapter: adapterA,
        queryClient: viewA.queryClient,
        templateLens: "expert_panel",
        tenantId: "tenant-1",
      });
      await vi.advanceTimersByTimeAsync(SYNC_BACKOFF_BASE_MS);
      await vi.advanceTimersByTimeAsync(SYNC_BACKOFF_BASE_MS * 2);
    });
    expect(syncOffsetsA).toEqual([0, 1000, 3000]);

    // Unmount & remount CrewShellHost while GET #3 is pending, then reject GET #3.
    fireEvent.click(screen.getByTestId("toggle-r9-2a"));
    fireEvent.click(screen.getByTestId("toggle-r9-2a"));

    await act(async () => {
      get3DeferredA.reject(new TeamHubTransportError("GET #3 aborted/failed"));
      await vi.advanceTimersByTimeAsync(20_000);
    });

    expect(syncOffsetsA).toEqual([0, 1000, 3000]);
    expect(syncOffsetsA).toHaveLength(MAX_SYNC_ATTEMPTS);
    const snapA = getCrewDiagnosisSnapshot(scopeKey);
    expect(snapA.phase).toBe("failed");
    expect(snapA.error?.code).toBe("CREW_OVERVIEW_SYNC_MISMATCH");
    expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    viewA.unmount();

    // Subcase B: direct store hydrate-before-retain probe when GET #3 rejects.
    resetCrewDiagnosisStoreForTests();
    setCrewDiagnosisPollIntervalForTests(20);
    const t0B = Date.parse("2026-12-16T13:25:00.000Z");
    vi.setSystemTime(t0B);
    const get3DeferredB = createDeferred<CrewOverview>();
    const syncOffsetsB: number[] = [];
    const adapterB = makeAdapter({
      getOverview: vi.fn(() => {
        syncOffsetsB.push(Date.now() - t0B);
        if (syncOffsetsB.length <= 2) {
          return Promise.resolve(partialOverview);
        }
        if (syncOffsetsB.length === 3) {
          return get3DeferredB.promise;
        }
        return Promise.resolve(partialOverview);
      }),
      startDiagnosis: vi.fn(
        async (): Promise<CrewStartDiagnosisResult> => ({
          kind: "accepted",
          response: { crew_state_version: 4, diagnosis_job: j1Completed },
        }),
      ),
    });
    const qcB = new QueryClient({
      defaultOptions: { queries: { gcTime: Infinity, retry: false } },
    });
    const runtimeB = {
      accountId: "acct-1",
      adapter: adapterB,
      queryClient: qcB,
      tenantId: "tenant-1",
    };

    retainCrewDiagnosisScopeHost(scopeKey, runtimeB);
    await startCrewDiagnosis({
      ...runtimeB,
      templateLens: "expert_panel",
    });
    await vi.advanceTimersByTimeAsync(SYNC_BACKOFF_BASE_MS);
    await vi.advanceTimersByTimeAsync(SYNC_BACKOFF_BASE_MS * 2);
    expect(syncOffsetsB).toEqual([0, 1000, 3000]);

    releaseCrewDiagnosisScopeHost(scopeKey);
    hydrateCrewDiagnosisFromOverview({
      ...runtimeB,
      overview: partialOverview,
    });
    retainCrewDiagnosisScopeHost(scopeKey, runtimeB);

    get3DeferredB.reject(new TeamHubTransportError("GET #3 network error"));
    await vi.advanceTimersByTimeAsync(20_000);

    expect(syncOffsetsB).toEqual([0, 1000, 3000]);
    expect(syncOffsetsB).toHaveLength(MAX_SYNC_ATTEMPTS);
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("failed");
    expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    releaseCrewDiagnosisScopeHost(scopeKey);
  });

  it("R9-3: preserves genuine post-failure remount recovery (both post-failed unmount->remount AND genuine unmounted 3/3 exhaustion->mount) while keeping mid-round recovery bounded", async () => {
    vi.useFakeTimers();
    const scopeKey = crewScopeKey("acct-1", "tenant-1");
    const overviewKey = crewOverviewQueryKey("tenant-1", "acct-1");
    const s1 = makeSuggestion("csug_r9_3_s1", {
      headline: "Recovered After Genuine Post-Failure Remount",
    });
    const j1Completed = makeJob("cjob_r9_3_j1", {
      stage: "saving_suggestion",
      started_at: "2026-12-16T13:30:00Z",
      status: "completed",
      suggestion_id: s1.id,
      template_ids: ["expert_panel"],
      template_lens: "expert_panel",
      updated_at: "2026-12-16T13:30:03Z",
    });
    const partialOverview = makeOverview({
      active_suggestion: undefined,
      crew_state_version: 4,
      diagnosis_job: j1Completed,
    });
    const fullOverview = makeOverview({
      active_suggestion: s1,
      crew_state_version: 5,
      diagnosis_job: j1Completed,
    });

    // Subcase A: After mid-GET #3 remount settles to `failed` with 3 GETs and 0
    // timers, a SUBSEQUENT unmount (while already `failed`) + backoff + remount
    // executes genuine post-failure recovery and reaches `ready` once!
    vi.setSystemTime(new Date("2026-12-16T13:30:00.000Z"));
    const get3DeferredA = createDeferred<CrewOverview>();
    let initialDoneA = false;
    let syncGetsA = 0;
    const adapterA = makeAdapter({
      getOverview: vi.fn(() => {
        if (!initialDoneA) {
          initialDoneA = true;
          return Promise.resolve(makeOverview());
        }
        syncGetsA += 1;
        if (syncGetsA <= 2) return Promise.resolve(partialOverview);
        if (syncGetsA === 3) return get3DeferredA.promise;
        return Promise.resolve(fullOverview);
      }),
      startDiagnosis: vi.fn(
        async (): Promise<CrewStartDiagnosisResult> => ({
          kind: "accepted",
          response: { crew_state_version: 4, diagnosis_job: j1Completed },
        }),
      ),
    });

    const viewA = renderWithRealQueryClient(
      <ToggleShellHarness adapter={adapterA} testId="toggle-r9-3a" />,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    await act(async () => {
      await startCrewDiagnosis({
        accountId: "acct-1",
        adapter: adapterA,
        queryClient: viewA.queryClient,
        templateLens: "expert_panel",
        tenantId: "tenant-1",
      });
      await vi.advanceTimersByTimeAsync(SYNC_BACKOFF_BASE_MS);
      await vi.advanceTimersByTimeAsync(SYNC_BACKOFF_BASE_MS * 2);
    });
    expect(syncGetsA).toBe(3);

    // Mid-GET #3 unmount/remount settles cleanly to failed without extra GETs.
    fireEvent.click(screen.getByTestId("toggle-r9-3a"));
    fireEvent.click(screen.getByTestId("toggle-r9-3a"));
    await act(async () => {
      get3DeferredA.resolve(partialOverview);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(syncGetsA).toBe(3);
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("failed");
    expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(0);

    // Genuine post-failure unmount while ALREADY `failed`, advance past wall-clock
    // backoff (3000ms), then remount -> recovery GET #4 delivers `ready` once!
    fireEvent.click(screen.getByTestId("toggle-r9-3a"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SYNC_BACKOFF_BASE_MS * 3 + 50);
    });
    fireEvent.click(screen.getByTestId("toggle-r9-3a"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(syncGetsA).toBe(4);
    const readySnapA = getCrewDiagnosisSnapshot(scopeKey);
    expect(readySnapA.phase).toBe("ready");
    expect(readySnapA.completedSeq).toBe(1);
    expect(readySnapA.completedSuggestionId).toBe(s1.id);
    expect(readySnapA.error).toBeNull();
    expect(
      viewA.queryClient.getQueryData<CrewOverview>(overviewKey)
        ?.active_suggestion?.id,
    ).toBe(s1.id);
    expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(25_000);
    });
    expect(syncGetsA).toBe(4);
    expect(vi.getTimerCount()).toBe(0);
    viewA.unmount();

    // Subcase B: Unmounted `completed(J1, S1)` failing all 3 unmounted attempts
    // (0/1/3s) -> settles to `failed` with 0 timers -> later mounting CrewShellHost
    // recovers cleanly to `ready` with completedSeq === 1 and 0 live timers!
    resetCrewDiagnosisStoreForTests();
    setCrewDiagnosisPollIntervalForTests(20);
    const t0B = Date.parse("2026-12-16T13:35:00.000Z");
    vi.setSystemTime(t0B);
    const syncOffsetsB: number[] = [];
    const adapterB = makeAdapter({
      getOverview: vi.fn(async () => {
        syncOffsetsB.push(Date.now() - t0B);
        if (syncOffsetsB.length <= MAX_SYNC_ATTEMPTS) {
          return partialOverview;
        }
        return fullOverview;
      }),
      startDiagnosis: vi.fn(
        async (): Promise<CrewStartDiagnosisResult> => ({
          kind: "accepted",
          response: { crew_state_version: 4, diagnosis_job: j1Completed },
        }),
      ),
    });

    // Pre-populate fresh QueryClient cache so mounting CrewShellHost relies on
    // store post-failure remount recovery rather than an initial query fetch.
    const qcB = new QueryClient({
      defaultOptions: { queries: { gcTime: Infinity, retry: false } },
    });
    qcB.setQueryData(overviewKey, makeOverview());

    // Run startDiagnosis while NO CrewShellHost is mounted; all 3 attempts fail.
    await act(async () => {
      await startCrewDiagnosis({
        accountId: "acct-1",
        adapter: adapterB,
        queryClient: qcB,
        templateLens: "expert_panel",
        tenantId: "tenant-1",
      });
      await vi.advanceTimersByTimeAsync(10_000);
    });

    expect(syncOffsetsB).toEqual([0, 1000, 3000]);
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("failed");
    expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    // Mount CrewShellHost after unmounted exhaustion -> recovers cleanly to ready!
    const viewB = renderWithRealQueryClient(
      <ToggleShellHarness
        adapter={adapterB}
        initialMounted={true}
        testId="toggle-r9-3b"
      />,
      qcB,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(syncOffsetsB).toHaveLength(MAX_SYNC_ATTEMPTS + 1);
    const readySnapB = getCrewDiagnosisSnapshot(scopeKey);
    expect(readySnapB.phase).toBe("ready");
    expect(readySnapB.completedSeq).toBe(1);
    expect(readySnapB.completedSuggestionId).toBe(s1.id);
    expect(readySnapB.error).toBeNull();
    expect(
      qcB.getQueryData<CrewOverview>(overviewKey)?.active_suggestion?.id,
    ).toBe(s1.id);
    expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(25_000);
    });
    expect(syncOffsetsB).toHaveLength(MAX_SYNC_ATTEMPTS + 1);
    expect(vi.getTimerCount()).toBe(0);
    viewB.unmount();

    // Direct store `hydrate`-before-`retain` after genuine unmounted exhaustion
    // MUST preserve eligibility across `hydrate` (no consumers yet) and recover
    // cleanly once `retain` attaches a consumer (respecting wall-clock backoff).
    resetCrewDiagnosisStoreForTests();
    setCrewDiagnosisPollIntervalForTests(20);
    const t0B2 = Date.parse("2026-12-16T13:37:00.000Z");
    vi.setSystemTime(t0B2);
    const syncOffsetsB2: number[] = [];
    const adapterB2 = makeAdapter({
      getOverview: vi.fn(async () => {
        syncOffsetsB2.push(Date.now() - t0B2);
        if (syncOffsetsB2.length <= MAX_SYNC_ATTEMPTS) {
          return partialOverview;
        }
        return fullOverview;
      }),
      startDiagnosis: vi.fn(
        async (): Promise<CrewStartDiagnosisResult> => ({
          kind: "accepted",
          response: { crew_state_version: 4, diagnosis_job: j1Completed },
        }),
      ),
    });
    const qcB2 = new QueryClient({
      defaultOptions: { queries: { gcTime: Infinity, retry: false } },
    });
    const runtimeB2 = {
      accountId: "acct-1",
      adapter: adapterB2,
      queryClient: qcB2,
      tenantId: "tenant-1",
    };

    await startCrewDiagnosis({
      ...runtimeB2,
      templateLens: "expert_panel",
    });
    await vi.advanceTimersByTimeAsync(SYNC_BACKOFF_BASE_MS);
    await vi.advanceTimersByTimeAsync(SYNC_BACKOFF_BASE_MS * 2);
    expect(syncOffsetsB2).toEqual([0, 1000, 3000]);
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("failed");
    expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(0);

    // At t = 4000ms (2000ms before 6000ms backoff expires), hydrate runs BEFORE
    // retain: MUST NOT fire early or drop eligibility.
    await vi.advanceTimersByTimeAsync(1_000);
    hydrateCrewDiagnosisFromOverview({
      ...runtimeB2,
      overview: partialOverview,
    });
    expect(syncOffsetsB2).toEqual([0, 1000, 3000]);

    retainCrewDiagnosisScopeHost(scopeKey, runtimeB2);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(syncOffsetsB2).toEqual([0, 1000, 3000]);

    await vi.advanceTimersByTimeAsync(1);
    expect(syncOffsetsB2).toEqual([0, 1000, 3000, 6000]);
    const readySnapB2 = getCrewDiagnosisSnapshot(scopeKey);
    expect(readySnapB2.phase).toBe("ready");
    expect(readySnapB2.completedSeq).toBe(1);
    expect(readySnapB2.completedSuggestionId).toBe(s1.id);
    expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    releaseCrewDiagnosisScopeHost(scopeKey);

    // Subcase C: Mid-GET #6 unmount/remount during Round 2 post-failure recovery
    // stays bounded at 3 GETs for Round 2 (6 total, never 9) with 0 live timers.
    resetCrewDiagnosisStoreForTests();
    setCrewDiagnosisPollIntervalForTests(20);
    vi.setSystemTime(new Date("2026-12-16T13:40:00.000Z"));
    const get6DeferredC = createDeferred<CrewOverview>();
    let initialDoneC = false;
    let syncGetsC = 0;
    const adapterC = makeAdapter({
      getOverview: vi.fn(() => {
        if (!initialDoneC) {
          initialDoneC = true;
          return Promise.resolve(makeOverview());
        }
        syncGetsC += 1;
        if (syncGetsC === 6) return get6DeferredC.promise;
        return Promise.resolve(partialOverview);
      }),
      startDiagnosis: vi.fn(
        async (): Promise<CrewStartDiagnosisResult> => ({
          kind: "accepted",
          response: { crew_state_version: 4, diagnosis_job: j1Completed },
        }),
      ),
    });

    const viewC = renderWithRealQueryClient(
      <ToggleShellHarness adapter={adapterC} testId="toggle-r9-3c" />,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    // Exhaust Round 1 (3 GETs -> failed).
    await act(async () => {
      await startCrewDiagnosis({
        accountId: "acct-1",
        adapter: adapterC,
        queryClient: viewC.queryClient,
        templateLens: "expert_panel",
        tenantId: "tenant-1",
      });
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(syncGetsC).toBe(3);
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("failed");

    // Genuine post-failure unmount -> remount starts Round 2: GET #4 (0s), GET #5 (1s),
    // GET #6 (3s pending).
    fireEvent.click(screen.getByTestId("toggle-r9-3c"));
    fireEvent.click(screen.getByTestId("toggle-r9-3c"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SYNC_BACKOFF_BASE_MS);
      await vi.advanceTimersByTimeAsync(SYNC_BACKOFF_BASE_MS * 2);
    });
    expect(syncGetsC).toBe(6);

    // Unmount & remount mid-GET #6 -> MUST NOT launch Round 3 (GET #7-#9)!
    fireEvent.click(screen.getByTestId("toggle-r9-3c"));
    fireEvent.click(screen.getByTestId("toggle-r9-3c"));
    await act(async () => {
      get6DeferredC.resolve(partialOverview);
      await vi.advanceTimersByTimeAsync(20_000);
    });

    expect(syncGetsC).toBe(6);
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("failed");
    expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    viewC.unmount();
  });

  it("R10-1 [P2 StrictMode]: prefetched workspace CrewShellHost mid-GET #3 toggle off/on + GET #3 partial resolve stays strictly at 3 sync GETs (0/1/3s) with 0 timers", async () => {
    vi.useFakeTimers();
    const scopeKey = crewScopeKey("acct-1", "tenant-1");
    const s1 = makeSuggestion("csug_r10_1_s1");
    const j1Completed = makeJob("cjob_r10_1_j1", {
      stage: "saving_suggestion",
      started_at: "2026-12-16T14:00:00Z",
      status: "completed",
      suggestion_id: s1.id,
      template_ids: ["expert_panel"],
      template_lens: "expert_panel",
      updated_at: "2026-12-16T14:00:03Z",
    });
    const partialOverview = makeOverview({
      active_suggestion: undefined,
      crew_state_version: 4,
      diagnosis_job: j1Completed,
    });

    const t0 = Date.parse("2026-12-16T14:00:00.000Z");
    vi.setSystemTime(t0);
    const get3Deferred = createDeferred<CrewOverview>();
    let initialPrefetched = false;
    const syncOffsets: number[] = [];
    const adapter = makeAdapter({
      getOverview: vi.fn(() => {
        if (!initialPrefetched) {
          initialPrefetched = true;
          return Promise.resolve(makeOverview());
        }
        syncOffsets.push(Date.now() - t0);
        if (syncOffsets.length <= 2) {
          return Promise.resolve(partialOverview);
        }
        if (syncOffsets.length === 3) {
          return get3Deferred.promise;
        }
        return Promise.resolve(partialOverview);
      }),
      startDiagnosis: vi.fn(
        async (): Promise<CrewStartDiagnosisResult> => ({
          kind: "accepted",
          response: { crew_state_version: 4, diagnosis_job: j1Completed },
        }),
      ),
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { gcTime: Infinity, retry: false } },
    });
    await queryClient.prefetchQuery(
      crewOverviewQueryOptions(adapter, "tenant-1", "acct-1"),
    );
    expect(initialPrefetched).toBe(true);

    const view = renderWithRealQueryClient(
      <ToggleShellHarness
        adapter={adapter}
        mode="workspace"
        testId="toggle-r10-1"
      />,
      queryClient,
      "acct-1",
      { strictMode: true },
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    await act(async () => {
      await startCrewDiagnosis({
        accountId: "acct-1",
        adapter,
        queryClient,
        templateLens: "expert_panel",
        tenantId: "tenant-1",
      });
      await vi.advanceTimersByTimeAsync(SYNC_BACKOFF_BASE_MS);
      await vi.advanceTimersByTimeAsync(SYNC_BACKOFF_BASE_MS * 2);
    });

    expect(syncOffsets).toEqual([0, 1000, 3000]);
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("running");

    // Toggle workspace CrewShellHost off/on during GET #3 under <StrictMode>.
    fireEvent.click(screen.getByTestId("toggle-r10-1"));
    fireEvent.click(screen.getByTestId("toggle-r10-1"));

    await act(async () => {
      get3Deferred.resolve(partialOverview);
      await vi.advanceTimersByTimeAsync(20_000);
    });

    expect(syncOffsets).toEqual([0, 1000, 3000]);
    expect(syncOffsets).toHaveLength(MAX_SYNC_ATTEMPTS);
    const snap = getCrewDiagnosisSnapshot(scopeKey);
    expect(snap.phase).toBe("failed");
    expect(snap.error?.code).toBe("CREW_OVERVIEW_SYNC_MISMATCH");
    expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    view.unmount();
  });

  it("R10-2 [P2 StrictMode]: prefetched workspace CrewShellHost mid-GET #3 toggle off/on + GET #3 reject stays strictly at 3 sync GETs (0/1/3s) with 0 timers", async () => {
    vi.useFakeTimers();
    const scopeKey = crewScopeKey("acct-1", "tenant-1");
    const s1 = makeSuggestion("csug_r10_2_s1");
    const j1Completed = makeJob("cjob_r10_2_j1", {
      stage: "saving_suggestion",
      started_at: "2026-12-16T14:10:00Z",
      status: "completed",
      suggestion_id: s1.id,
      template_ids: ["expert_panel"],
      template_lens: "expert_panel",
      updated_at: "2026-12-16T14:10:03Z",
    });
    const partialOverview = makeOverview({
      active_suggestion: undefined,
      crew_state_version: 4,
      diagnosis_job: j1Completed,
    });

    const t0 = Date.parse("2026-12-16T14:10:00.000Z");
    vi.setSystemTime(t0);
    const get3Deferred = createDeferred<CrewOverview>();
    let initialPrefetched = false;
    const syncOffsets: number[] = [];
    const adapter = makeAdapter({
      getOverview: vi.fn(() => {
        if (!initialPrefetched) {
          initialPrefetched = true;
          return Promise.resolve(makeOverview());
        }
        syncOffsets.push(Date.now() - t0);
        if (syncOffsets.length <= 2) {
          return Promise.resolve(partialOverview);
        }
        if (syncOffsets.length === 3) {
          return get3Deferred.promise;
        }
        return Promise.resolve(partialOverview);
      }),
      startDiagnosis: vi.fn(
        async (): Promise<CrewStartDiagnosisResult> => ({
          kind: "accepted",
          response: { crew_state_version: 4, diagnosis_job: j1Completed },
        }),
      ),
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { gcTime: Infinity, retry: false } },
    });
    await queryClient.prefetchQuery(
      crewOverviewQueryOptions(adapter, "tenant-1", "acct-1"),
    );
    expect(initialPrefetched).toBe(true);

    const view = renderWithRealQueryClient(
      <ToggleShellHarness
        adapter={adapter}
        mode="workspace"
        testId="toggle-r10-2"
      />,
      queryClient,
      "acct-1",
      { strictMode: true },
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    await act(async () => {
      await startCrewDiagnosis({
        accountId: "acct-1",
        adapter,
        queryClient,
        templateLens: "expert_panel",
        tenantId: "tenant-1",
      });
      await vi.advanceTimersByTimeAsync(SYNC_BACKOFF_BASE_MS);
      await vi.advanceTimersByTimeAsync(SYNC_BACKOFF_BASE_MS * 2);
    });

    expect(syncOffsets).toEqual([0, 1000, 3000]);
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("running");

    fireEvent.click(screen.getByTestId("toggle-r10-2"));
    fireEvent.click(screen.getByTestId("toggle-r10-2"));

    await act(async () => {
      get3Deferred.reject(new TeamHubTransportError("GET #3 rejected"));
      await vi.advanceTimersByTimeAsync(20_000);
    });

    expect(syncOffsets).toEqual([0, 1000, 3000]);
    expect(syncOffsets).toHaveLength(MAX_SYNC_ATTEMPTS);
    const snap = getCrewDiagnosisSnapshot(scopeKey);
    expect(snap.phase).toBe("failed");
    expect(snap.error?.code).toBe("CREW_OVERVIEW_SYNC_MISMATCH");
    expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    view.unmount();
  });

  it("R10-3 [StrictMode]: genuine post-failure unmount -> backoff -> remount recovers cleanly to ready with completedSeq === 1 and 0 store timers", async () => {
    vi.useFakeTimers();
    const scopeKey = crewScopeKey("acct-1", "tenant-1");
    const overviewKey = crewOverviewQueryKey("tenant-1", "acct-1");
    const s1 = makeSuggestion("csug_r10_3_s1", {
      headline: "StrictMode Genuine Post-Failure Recovery",
    });
    const j1Completed = makeJob("cjob_r10_3_j1", {
      stage: "saving_suggestion",
      started_at: "2026-12-16T14:20:00Z",
      status: "completed",
      suggestion_id: s1.id,
      template_ids: ["expert_panel"],
      template_lens: "expert_panel",
      updated_at: "2026-12-16T14:20:03Z",
    });
    const partialOverview = makeOverview({
      active_suggestion: undefined,
      crew_state_version: 4,
      diagnosis_job: j1Completed,
    });
    const fullOverview = makeOverview({
      active_suggestion: s1,
      crew_state_version: 5,
      diagnosis_job: j1Completed,
    });

    const t0 = Date.parse("2026-12-16T14:20:00.000Z");
    vi.setSystemTime(t0);
    const get3Deferred = createDeferred<CrewOverview>();
    let initialPrefetched = false;
    const syncOffsets: number[] = [];
    const adapter = makeAdapter({
      getOverview: vi.fn(() => {
        if (!initialPrefetched) {
          initialPrefetched = true;
          return Promise.resolve(makeOverview());
        }
        syncOffsets.push(Date.now() - t0);
        if (syncOffsets.length <= 2) {
          return Promise.resolve(partialOverview);
        }
        if (syncOffsets.length === 3) {
          return get3Deferred.promise;
        }
        return Promise.resolve(fullOverview);
      }),
      startDiagnosis: vi.fn(
        async (): Promise<CrewStartDiagnosisResult> => ({
          kind: "accepted",
          response: { crew_state_version: 4, diagnosis_job: j1Completed },
        }),
      ),
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { gcTime: Infinity, retry: false } },
    });
    await queryClient.prefetchQuery(
      crewOverviewQueryOptions(adapter, "tenant-1", "acct-1"),
    );

    const renderShell = (mounted: boolean) => (
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={makeRuntimeStub("acct-1")}>
            {mounted ? (
              <CrewShellHost
                accountId="acct-1"
                adapter={adapter}
                intent={null}
                mode="workspace"
                onClose={() => undefined}
                onOpenOrganizer={() => undefined}
                rooms={[]}
                tenantId="tenant-1"
              />
            ) : null}
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>
    );

    const view = render(renderShell(true));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    await act(async () => {
      await startCrewDiagnosis({
        accountId: "acct-1",
        adapter,
        queryClient,
        templateLens: "expert_panel",
        tenantId: "tenant-1",
      });
      await vi.advanceTimersByTimeAsync(SYNC_BACKOFF_BASE_MS);
      await vi.advanceTimersByTimeAsync(SYNC_BACKOFF_BASE_MS * 2);
    });
    expect(syncOffsets).toEqual([0, 1000, 3000]);

    // Mid-GET #3 off/on under StrictMode settles cleanly to failed at 3 sync GETs.
    view.rerender(renderShell(false));
    view.rerender(renderShell(true));
    await act(async () => {
      get3Deferred.resolve(partialOverview);
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(syncOffsets).toEqual([0, 1000, 3000]);
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("failed");
    expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(0);

    // Genuine post-failure unmount -> advance past wall-clock backoff -> remount.
    view.rerender(renderShell(false));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SYNC_BACKOFF_BASE_MS * 3 + 50);
    });
    view.rerender(renderShell(true));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(syncOffsets).toEqual([0, 1000, 3000, 6050]);
    const readySnap = getCrewDiagnosisSnapshot(scopeKey);
    expect(readySnap.phase).toBe("ready");
    expect(readySnap.completedSeq).toBe(1);
    expect(readySnap.completedSuggestionId).toBe(s1.id);
    expect(readySnap.error).toBeNull();
    expect(
      queryClient.getQueryData<CrewOverview>(overviewKey)?.active_suggestion
        ?.id,
    ).toBe(s1.id);
    expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(0);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(25_000);
    });
    expect(syncOffsets).toHaveLength(MAX_SYNC_ATTEMPTS + 1);
    expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    view.unmount();

    // Subcase B: Mid-GET #6 toggle off/on during Round 2 post-failure recovery
    // under <StrictMode> stays strictly capped at 6 sync GETs (never 9).
    resetCrewDiagnosisStoreForTests();
    setCrewDiagnosisPollIntervalForTests(20);
    const t0B = Date.parse("2026-12-16T14:30:00.000Z");
    vi.setSystemTime(t0B);
    const get6DeferredB = createDeferred<CrewOverview>();
    let initialPrefetchedB = false;
    let syncGetsB = 0;
    const adapterB = makeAdapter({
      getOverview: vi.fn(() => {
        if (!initialPrefetchedB) {
          initialPrefetchedB = true;
          return Promise.resolve(makeOverview());
        }
        syncGetsB += 1;
        if (syncGetsB === 6) {
          return get6DeferredB.promise;
        }
        return Promise.resolve(partialOverview);
      }),
      startDiagnosis: vi.fn(
        async (): Promise<CrewStartDiagnosisResult> => ({
          kind: "accepted",
          response: { crew_state_version: 4, diagnosis_job: j1Completed },
        }),
      ),
    });

    const qcB = new QueryClient({
      defaultOptions: { queries: { gcTime: Infinity, retry: false } },
    });
    await qcB.prefetchQuery(
      crewOverviewQueryOptions(adapterB, "tenant-1", "acct-1"),
    );

    const viewB = renderWithRealQueryClient(
      <ToggleShellHarness
        adapter={adapterB}
        mode="workspace"
        testId="toggle-r10-3b"
      />,
      qcB,
      "acct-1",
      { strictMode: true },
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    await act(async () => {
      await startCrewDiagnosis({
        accountId: "acct-1",
        adapter: adapterB,
        queryClient: qcB,
        templateLens: "expert_panel",
        tenantId: "tenant-1",
      });
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(syncGetsB).toBe(3);
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("failed");

    // Genuine post-failure unmount -> remount launches Round 2 (GET #4, #5, #6 pending).
    fireEvent.click(screen.getByTestId("toggle-r10-3b"));
    fireEvent.click(screen.getByTestId("toggle-r10-3b"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SYNC_BACKOFF_BASE_MS);
      await vi.advanceTimersByTimeAsync(SYNC_BACKOFF_BASE_MS * 2);
    });
    expect(syncGetsB).toBe(6);

    // Mid-GET #6 toggle off/on under <StrictMode> MUST NOT launch Round 3!
    fireEvent.click(screen.getByTestId("toggle-r10-3b"));
    fireEvent.click(screen.getByTestId("toggle-r10-3b"));
    await act(async () => {
      get6DeferredB.resolve(partialOverview);
      await vi.advanceTimersByTimeAsync(20_000);
    });

    expect(syncGetsB).toBe(6);
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("failed");
    expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    viewB.unmount();
  });
});
