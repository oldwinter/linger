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
  getCrewDiagnosisActiveTimerCountForTests,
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
    started_at: "2026-12-16T12:00:00Z",
    status: "running",
    template_lens: "auto",
    updated_at: "2026-12-16T12:00:01Z",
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
    created_at: "2026-12-16T12:00:00Z",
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
      updated_at: "2026-12-16T12:00:00Z",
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

describe("PR #1392 R8 retry-scheduling & single-charge closure regressions", () => {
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

  it("R8-1 [P2-1]: remount before direct completed(J1, S1) 202 GET unwinds reschedules cleanly to ready or bounded failed (never stuck running with 0 timers)", async () => {
    vi.useFakeTimers();
    const scopeKey = crewScopeKey("acct-1", "tenant-1");
    const overviewKey = crewOverviewQueryKey("tenant-1", "acct-1");
    const s1 = makeSuggestion("csug_r8_1_s1", {
      headline: "Delivered After Mid-Flight Remount",
    });
    const j1Completed = makeJob("cjob_r8_1_j1", {
      stage: "saving_suggestion",
      started_at: "2026-12-16T12:10:00Z",
      status: "completed",
      suggestion_id: s1.id,
      template_ids: ["expert_panel"],
      template_lens: "expert_panel",
      updated_at: "2026-12-16T12:10:03Z",
    });

    // Subcase A: direct 202 GET #1 unwinds (both reject & resolve) AFTER
    // unmount+remount -> retry GET #2 delivers S1 and reaches `ready`.
    for (const unwindMode of ["reject", "resolve"] as const) {
      resetCrewDiagnosisStoreForTests();
      setCrewDiagnosisPollIntervalForTests(20);
      vi.setSystemTime(new Date("2026-12-16T12:10:00.000Z"));

      const directGet1 = createDeferred<CrewOverview>();
      let initialDone = false;
      let syncGets = 0;
      const adapter = makeAdapter({
        getOverview: vi.fn(() => {
          if (!initialDone) {
            initialDone = true;
            return Promise.resolve(makeOverview());
          }
          syncGets += 1;
          if (syncGets === 1) {
            return directGet1.promise;
          }
          return Promise.resolve(
            makeOverview({
              active_suggestion: s1,
              crew_state_version: 5,
              diagnosis_job: j1Completed,
            }),
          );
        }),
        startDiagnosis: vi.fn(
          async (): Promise<CrewStartDiagnosisResult> => ({
            kind: "accepted",
            response: { crew_state_version: 4, diagnosis_job: j1Completed },
          }),
        ),
      });

      const view = renderWithRealQueryClient(
        <ToggleShellHarness adapter={adapter} testId="toggle-r8-1a" />,
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(initialDone).toBe(true);

      // Start diagnosis -> 202 completed(J1, S1) launches direct GET #1.
      const startP = startCrewDiagnosis({
        accountId: "acct-1",
        adapter,
        queryClient: view.queryClient,
        templateLens: "expert_panel",
        tenantId: "tenant-1",
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(syncGets).toBe(1);
      expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("running");

      // Unmount & remount BEFORE direct GET #1 unwinds.
      fireEvent.click(screen.getByTestId("toggle-r8-1a"));
      fireEvent.click(screen.getByTestId("toggle-r8-1a"));
      expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(1);

      // Direct GET #1 finally unwinds after remount.
      await act(async () => {
        if (unwindMode === "reject") {
          directGet1.reject(new TeamHubTransportError("aborted direct GET #1"));
        } else {
          directGet1.resolve(
            makeOverview({
              active_suggestion: undefined,
              crew_state_version: 4,
              diagnosis_job: j1Completed,
            }),
          );
        }
        await startP;
        await vi.advanceTimersByTimeAsync(0);
      });

      // Retry timer MUST still be scheduled (never stuck running with 0 timers).
      expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(1);

      // Advancing past backoff fires GET #2 and delivers `ready`.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(SYNC_BACKOFF_BASE_MS + 50);
      });

      expect(syncGets).toBe(2);
      const readySnap = getCrewDiagnosisSnapshot(scopeKey);
      expect(readySnap.phase).toBe("ready");
      expect(readySnap.completedSeq).toBe(1);
      expect(readySnap.completedSuggestionId).toBe(s1.id);
      expect(readySnap.job?.job_id).toBe(j1Completed.job_id);
      expect(
        view.queryClient.getQueryData<CrewOverview>(overviewKey)
          ?.active_suggestion?.id,
      ).toBe(s1.id);
      expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(0);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(25_000);
      });
      expect(syncGets).toBe(2);
      expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      view.unmount();
    }

    // Subcase B: direct GET #1 aborted mid-flight by unmount+remount and all
    // retries keep returning partial completed(J1) -> reaches explicit `failed`
    // after MAX_SYNC_ATTEMPTS (3 total GETs) with 0 live timers over 16s.
    resetCrewDiagnosisStoreForTests();
    setCrewDiagnosisPollIntervalForTests(20);
    vi.setSystemTime(new Date("2026-12-16T12:12:00.000Z"));
    const directGet1B = createDeferred<CrewOverview>();
    let initialDoneB = false;
    let syncGetsB = 0;
    const adapterB = makeAdapter({
      getOverview: vi.fn(() => {
        if (!initialDoneB) {
          initialDoneB = true;
          return Promise.resolve(makeOverview());
        }
        syncGetsB += 1;
        if (syncGetsB === 1) {
          return directGet1B.promise;
        }
        return Promise.resolve(
          makeOverview({
            active_suggestion: undefined,
            crew_state_version: 4,
            diagnosis_job: j1Completed,
          }),
        );
      }),
      startDiagnosis: vi.fn(
        async (): Promise<CrewStartDiagnosisResult> => ({
          kind: "accepted",
          response: { crew_state_version: 4, diagnosis_job: j1Completed },
        }),
      ),
    });

    const viewB = renderWithRealQueryClient(
      <ToggleShellHarness adapter={adapterB} testId="toggle-r8-1b" />,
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
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(syncGetsB).toBe(1);

    fireEvent.click(screen.getByTestId("toggle-r8-1b"));
    fireEvent.click(screen.getByTestId("toggle-r8-1b"));
    await act(async () => {
      directGet1B.reject(new TeamHubTransportError("aborted direct GET #1"));
      await startPB;
      await vi.advanceTimersByTimeAsync(25_000);
    });

    expect(syncGetsB).toBe(MAX_SYNC_ATTEMPTS);
    const failedSnap = getCrewDiagnosisSnapshot(scopeKey);
    expect(failedSnap.phase).toBe("failed");
    expect(failedSnap.error?.code).toBe("CREW_OVERVIEW_SYNC_MISMATCH");
    expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    viewB.unmount();
  });

  it("R8-2 [P2-2]: direct completed(J1, S1) 202 + cache hydration whose GET #1 omits suggestion_id schedules retry to ready, or fails boundedly keeping J1 unconsumed for late S1 self-heal", async () => {
    vi.useFakeTimers();
    const scopeKey = crewScopeKey("acct-1", "tenant-1");
    const overviewKey = crewOverviewQueryKey("tenant-1", "acct-1");
    const s1 = makeSuggestion("csug_r8_2_s1", {
      headline: "Recovered After Omitted Suggestion ID",
    });
    const j1Completed = makeJob("cjob_r8_2_j1", {
      stage: "saving_suggestion",
      started_at: "2026-12-16T12:20:00Z",
      status: "completed",
      suggestion_id: s1.id,
      template_ids: ["expert_panel"],
      template_lens: "expert_panel",
      updated_at: "2026-12-16T12:20:03Z",
    });
    const j1WithoutSugId = makeJob("cjob_r8_2_j1", {
      stage: "saving_suggestion",
      started_at: "2026-12-16T12:20:00Z",
      status: "completed",
      suggestion_id: undefined,
      template_ids: ["expert_panel"],
      template_lens: "expert_panel",
      updated_at: "2026-12-16T12:20:03Z",
    });

    // Subcase A: GET #1 omits suggestion_id -> schedules retry -> GET #2
    // returns J1 + S1 -> reaches `ready` with exact 2 physical GETs.
    vi.setSystemTime(new Date("2026-12-16T12:20:00.000Z"));
    const directGet1A = createDeferred<CrewOverview>();
    let initialDoneA = false;
    let syncGetsA = 0;
    const adapterA = makeAdapter({
      getOverview: vi.fn(() => {
        if (!initialDoneA) {
          initialDoneA = true;
          return Promise.resolve(makeOverview());
        }
        syncGetsA += 1;
        if (syncGetsA === 1) {
          return directGet1A.promise;
        }
        return Promise.resolve(
          makeOverview({
            active_suggestion: s1,
            crew_state_version: 5,
            diagnosis_job: j1Completed,
          }),
        );
      }),
      startDiagnosis: vi.fn(
        async (): Promise<CrewStartDiagnosisResult> => ({
          kind: "accepted",
          response: { crew_state_version: 4, diagnosis_job: j1Completed },
        }),
      ),
    });

    const viewA = renderWithRealQueryClient(
      <ToggleShellHarness adapter={adapterA} testId="toggle-r8-2a" />,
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
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(syncGetsA).toBe(1);

    // Explicitly exercise cache hydration while direct GET #1 is pending.
    hydrateCrewDiagnosisFromOverview({
      accountId: "acct-1",
      adapter: adapterA,
      overview: makeOverview({
        active_suggestion: undefined,
        crew_state_version: 4,
        diagnosis_job: j1Completed,
      }),
      queryClient: viewA.queryClient,
      tenantId: "tenant-1",
    });

    // GET #1 resolves with completed(J1) omitting suggestion_id.
    await act(async () => {
      directGet1A.resolve(
        makeOverview({
          active_suggestion: undefined,
          crew_state_version: 4,
          diagnosis_job: j1WithoutSugId,
        }),
      );
      await startPA;
      await vi.advanceTimersByTimeAsync(0);
    });

    // Must schedule retry timer rather than getting stuck running with 0 timers.
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("running");
    expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(1);

    // Advance past backoff -> GET #2 returns J1 + S1 -> `ready`.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SYNC_BACKOFF_BASE_MS + 50);
    });

    expect(syncGetsA).toBe(2);
    const readySnapA = getCrewDiagnosisSnapshot(scopeKey);
    expect(readySnapA.phase).toBe("ready");
    expect(readySnapA.completedSeq).toBe(1);
    expect(readySnapA.completedSuggestionId).toBe(s1.id);
    expect(
      viewA.queryClient.getQueryData<CrewOverview>(overviewKey)
        ?.active_suggestion?.id,
    ).toBe(s1.id);
    expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(25_000);
    });
    expect(syncGetsA).toBe(2);
    expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    viewA.unmount();

    // Subcase B: all 3 GETs omit suggestion_id -> reaches explicit `failed`
    // with 3 GETs and 0 timers, keeping J1 unconsumed so late J1+S1 self-heals.
    resetCrewDiagnosisStoreForTests();
    setCrewDiagnosisPollIntervalForTests(20);
    vi.setSystemTime(new Date("2026-12-16T12:25:00.000Z"));
    let initialDoneB = false;
    let syncGetsB = 0;
    const adapterB = makeAdapter({
      getOverview: vi.fn(async () => {
        if (!initialDoneB) {
          initialDoneB = true;
          return makeOverview();
        }
        syncGetsB += 1;
        return makeOverview({
          active_suggestion: undefined,
          crew_state_version: 4,
          diagnosis_job: j1WithoutSugId,
        });
      }),
      startDiagnosis: vi.fn(
        async (): Promise<CrewStartDiagnosisResult> => ({
          kind: "accepted",
          response: { crew_state_version: 4, diagnosis_job: j1Completed },
        }),
      ),
    });

    const viewB = renderWithRealQueryClient(
      <ToggleShellHarness adapter={adapterB} testId="toggle-r8-2b" />,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    await act(async () => {
      await startCrewDiagnosis({
        accountId: "acct-1",
        adapter: adapterB,
        queryClient: viewB.queryClient,
        templateLens: "expert_panel",
        tenantId: "tenant-1",
      });
      await vi.advanceTimersByTimeAsync(25_000);
    });

    expect(syncGetsB).toBe(MAX_SYNC_ATTEMPTS);
    const failedSnapB = getCrewDiagnosisSnapshot(scopeKey);
    expect(failedSnapB.phase).toBe("failed");
    expect(failedSnapB.error?.code).toBe("CREW_OVERVIEW_SYNC_MISMATCH");
    expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    // Late J1 + S1 overview MUST immediately self-heal failed -> ready once.
    hydrateCrewDiagnosisFromOverview({
      accountId: "acct-1",
      adapter: adapterB,
      overview: makeOverview({
        active_suggestion: s1,
        crew_state_version: 5,
        diagnosis_job: j1Completed,
      }),
      queryClient: viewB.queryClient,
      tenantId: "tenant-1",
    });

    const healedSnapB = getCrewDiagnosisSnapshot(scopeKey);
    expect(healedSnapB.phase).toBe("ready");
    expect(healedSnapB.completedSeq).toBe(1);
    expect(healedSnapB.completedSuggestionId).toBe(s1.id);
    expect(healedSnapB.error).toBeNull();
    expect(
      viewB.queryClient.getQueryData<CrewOverview>(overviewKey)
        ?.active_suggestion?.id,
    ).toBe(s1.id);
    expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(0);
    viewB.unmount();
  });

  it("R8-3 [P2-3]: hydrating newer partial completed(J2) during partial completed(J1) backoff cancels J1's old timer and schedules J2 cleanly to ready", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-16T12:30:00.000Z"));
    const scopeKey = crewScopeKey("acct-1", "tenant-1");
    const overviewKey = crewOverviewQueryKey("tenant-1", "acct-1");
    const s1 = makeSuggestion("csug_r8_3_s1");
    const s2 = makeSuggestion("csug_r8_3_s2", {
      headline: "J2 Delivered Without J1 Timer Block",
    });
    const j1Completed = makeJob("cjob_r8_3_j1", {
      stage: "saving_suggestion",
      started_at: "2026-12-16T12:30:00Z",
      status: "completed",
      suggestion_id: s1.id,
      template_ids: ["expert_panel"],
      template_lens: "expert_panel",
      updated_at: "2026-12-16T12:30:02Z",
    });
    const j2Completed = makeJob("cjob_r8_3_j2", {
      stage: "saving_suggestion",
      started_at: "2026-12-16T12:30:05Z",
      status: "completed",
      suggestion_id: s2.id,
      template_ids: ["expert_panel"],
      template_lens: "expert_panel",
      updated_at: "2026-12-16T12:30:08Z",
    });

    let initialDone = false;
    let syncGets = 0;
    const adapter = makeAdapter({
      getOverview: vi.fn(async () => {
        if (!initialDone) {
          initialDone = true;
          return makeOverview();
        }
        syncGets += 1;
        // GET #1 (J1 direct sync): partial completed(J1) -> enters J1 backoff.
        if (syncGets === 1) {
          return makeOverview({
            active_suggestion: undefined,
            crew_state_version: 4,
            diagnosis_job: j1Completed,
          });
        }
        // GET #2 (J2 attempt 1): partial completed(J2) -> arms J2 backoff timer.
        if (syncGets === 2) {
          return makeOverview({
            active_suggestion: undefined,
            crew_state_version: 5,
            diagnosis_job: j2Completed,
          });
        }
        // GET #3 (J2 attempt 2): full J2 + S2 -> delivers ready!
        return makeOverview({
          active_suggestion: s2,
          crew_state_version: 6,
          diagnosis_job: j2Completed,
        });
      }),
      startDiagnosis: vi.fn(
        async (): Promise<CrewStartDiagnosisResult> => ({
          kind: "accepted",
          response: { crew_state_version: 4, diagnosis_job: j1Completed },
        }),
      ),
    });

    const view = renderWithRealQueryClient(
      <ToggleShellHarness adapter={adapter} testId="toggle-r8-3" />,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    // 1. Start J1 -> direct GET #1 returns partial completed(J1), arming J1's
    // 1000ms backoff timer.
    await act(async () => {
      await startCrewDiagnosis({
        accountId: "acct-1",
        adapter,
        queryClient: view.queryClient,
        templateLens: "expert_panel",
        tenantId: "tenant-1",
      });
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(syncGets).toBe(1);
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("running");
    expect(getCrewDiagnosisSnapshot(scopeKey).job?.job_id).toBe(
      j1Completed.job_id,
    );
    expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(1);

    // 2. While J1's backoff timer is still armed, hydrate newer partial
    // completed(J2) -> J1's timer MUST be cancelled immediately and J2 MUST
    // launch its own sync attempt (GET #2) and arm its own backoff timer.
    await act(async () => {
      hydrateCrewDiagnosisFromOverview({
        accountId: "acct-1",
        adapter,
        overview: makeOverview({
          active_suggestion: undefined,
          crew_state_version: 5,
          diagnosis_job: j2Completed,
        }),
        queryClient: view.queryClient,
        tenantId: "tenant-1",
      });
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(syncGets).toBe(2);
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("running");
    expect(getCrewDiagnosisSnapshot(scopeKey).job?.job_id).toBe(
      j2Completed.job_id,
    );
    expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(1);

    // 3. Advancing past 16s (and React Query's 20s staleTime) MUST execute
    // J2's retry GET #3 and deliver `ready` with 0 live timers!
    await act(async () => {
      await vi.advanceTimersByTimeAsync(25_000);
    });

    expect(syncGets).toBe(3);
    const readySnap = getCrewDiagnosisSnapshot(scopeKey);
    expect(readySnap.phase).toBe("ready");
    expect(readySnap.completedSeq).toBe(1);
    expect(readySnap.completedSuggestionId).toBe(s2.id);
    expect(readySnap.job?.job_id).toBe(j2Completed.job_id);
    expect(
      view.queryClient.getQueryData<CrewOverview>(overviewKey)
        ?.active_suggestion?.id,
    ).toBe(s2.id);
    expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(25_000);
    });
    expect(syncGets).toBe(3);
    expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    view.unmount();
  });

  it("R8-4 [P2-4]: hydrating partial completed(J1) while its poll GET #1 is in flight charges physical GET #1 only once so GET #3 delivers ready", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-16T12:40:00.000Z"));
    const scopeKey = crewScopeKey("acct-1", "tenant-1");
    const overviewKey = crewOverviewQueryKey("tenant-1", "acct-1");
    const s1 = makeSuggestion("csug_r8_4_s1", {
      headline: "Delivered On Physical GET #3",
    });
    const j1Running = makeJob("cjob_r8_4_j1", {
      stage: "analyzing_model",
      started_at: "2026-12-16T12:40:00Z",
      status: "running",
      template_ids: ["expert_panel"],
      template_lens: "expert_panel",
      updated_at: "2026-12-16T12:40:01Z",
    });
    const j1Completed = makeJob("cjob_r8_4_j1", {
      stage: "saving_suggestion",
      started_at: "2026-12-16T12:40:00Z",
      status: "completed",
      suggestion_id: s1.id,
      template_ids: ["expert_panel"],
      template_lens: "expert_panel",
      updated_at: "2026-12-16T12:40:03Z",
    });

    const pollGet1 = createDeferred<CrewOverview>();
    let initialDone = false;
    let physicalSyncGets = 0;
    const adapter = makeAdapter({
      getOverview: vi.fn(() => {
        if (!initialDone) {
          initialDone = true;
          return Promise.resolve(makeOverview());
        }
        physicalSyncGets += 1;
        if (physicalSyncGets === 1) {
          return pollGet1.promise;
        }
        if (physicalSyncGets === 2) {
          // Physical GET #2: still partial completed(J1) missing S1.
          return Promise.resolve(
            makeOverview({
              active_suggestion: undefined,
              crew_state_version: 5,
              diagnosis_job: j1Completed,
            }),
          );
        }
        // Physical GET #3: full J1 + S1!
        return Promise.resolve(
          makeOverview({
            active_suggestion: s1,
            crew_state_version: 6,
            diagnosis_job: j1Completed,
          }),
        );
      }),
      startDiagnosis: vi.fn(
        async (): Promise<CrewStartDiagnosisResult> => ({
          kind: "accepted",
          response: { crew_state_version: 4, diagnosis_job: j1Running },
        }),
      ),
    });

    const view = renderWithRealQueryClient(
      <ToggleShellHarness adapter={adapter} testId="toggle-r8-4" />,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(initialDone).toBe(true);

    // 1. Start running(J1) and advance poll interval so physical poll GET #1
    // is in flight.
    await act(async () => {
      await startCrewDiagnosis({
        accountId: "acct-1",
        adapter,
        queryClient: view.queryClient,
        templateLens: "expert_panel",
        tenantId: "tenant-1",
      });
      await vi.advanceTimersByTimeAsync(25);
    });
    expect(physicalSyncGets).toBe(1);
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("running");

    // 2. WHILE physical poll GET #1 is in flight, cache hydration arrives with
    // partial completed(J1) -> joins the same physical GET #1 (no extra GET!).
    await act(async () => {
      hydrateCrewDiagnosisFromOverview({
        accountId: "acct-1",
        adapter,
        overview: makeOverview({
          active_suggestion: undefined,
          crew_state_version: 5,
          diagnosis_job: j1Completed,
        }),
        queryClient: view.queryClient,
        tenantId: "tenant-1",
      });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(physicalSyncGets).toBe(1);

    // 3. Physical GET #1 resolves with partial completed(J1) -> MUST charge
    // attempt count ONLY ONCE (not twice!).
    await act(async () => {
      pollGet1.resolve(
        makeOverview({
          active_suggestion: undefined,
          crew_state_version: 5,
          diagnosis_job: j1Completed,
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(physicalSyncGets).toBe(1);
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("running");
    expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(1);

    // 4. Advance past 1000ms backoff -> physical GET #2 returns partial
    // completed(J1) -> MUST STILL stay running (attempt 2 of 3, NOT prematurely
    // failed!) and arm the 2000ms backoff timer for GET #3.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SYNC_BACKOFF_BASE_MS + 10);
    });
    expect(physicalSyncGets).toBe(2);
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("running");
    expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(1);

    // 5. Advance past 2000ms backoff -> physical GET #3 executes and returns
    // full J1 + S1 -> reaches `ready` with exact physical GET count === 3 and
    // 0 live timers!
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SYNC_BACKOFF_BASE_MS * 2 + 10);
    });

    expect(physicalSyncGets).toBe(3);
    const readySnap = getCrewDiagnosisSnapshot(scopeKey);
    expect(readySnap.phase).toBe("ready");
    expect(readySnap.completedSeq).toBe(1);
    expect(readySnap.completedSuggestionId).toBe(s1.id);
    expect(readySnap.job?.job_id).toBe(j1Completed.job_id);
    expect(
      view.queryClient.getQueryData<CrewOverview>(overviewKey)
        ?.active_suggestion?.id,
    ).toBe(s1.id);
    expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(25_000);
    });
    expect(physicalSyncGets).toBe(3);
    expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    view.unmount();
  });
});
