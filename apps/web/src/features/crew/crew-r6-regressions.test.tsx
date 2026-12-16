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
    started_at: "2026-12-16T10:00:00Z",
    status: "running",
    template_lens: "auto",
    updated_at: "2026-12-16T10:00:01Z",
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
    created_at: "2026-12-16T10:00:00Z",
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
      updated_at: "2026-12-16T10:00:00Z",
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

describe("PR #1392 R6 final closure invariants (monotonic latestStartAttemptId elimination, wall-clock remount backoff, monotonic remount attempt counter, failed-to-ready S1 self-healing)", () => {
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

  it("R6-1 [P1 Variants 1 & 2]: eliminates superseded cancelled attempt1 on delayed deduped J3 both after attempt3 202-drop + overview recovery AND after intermediate foreign hydration detaches attempt3", async () => {
    const scopeKey = crewScopeKey("acct-1", "tenant-1");
    const overviewKey = crewOverviewQueryKey("tenant-1", "acct-1");
    const s2 = makeSuggestion("csug_r6_1_s2", {
      template_lens: "life_wheel",
    });
    const j2Completed = makeJob("cjob_r6_1_j2", {
      focus_areas: ["health"],
      stage: "saving_suggestion",
      started_at: "2026-12-16T10:00:02Z",
      status: "completed",
      suggestion_id: s2.id,
      template_ids: ["life_wheel"],
      template_lens: "life_wheel",
      updated_at: "2026-12-16T10:00:04Z",
    });
    const sMid = makeSuggestion("csug_r6_1_mid", {
      template_lens: "life_wheel",
    });
    const jMidCompleted = makeJob("cjob_r6_1_mid", {
      focus_areas: ["career"],
      stage: "saving_suggestion",
      started_at: "2026-12-16T10:00:06Z",
      status: "completed",
      suggestion_id: sMid.id,
      template_ids: ["life_wheel"],
      template_lens: "life_wheel",
      updated_at: "2026-12-16T10:00:07Z",
    });
    const j3Running = makeJob("cjob_r6_1_j3", {
      started_at: "2026-12-16T10:00:09Z",
      template_ids: ["expert_panel"],
      template_lens: "expert_panel",
      updated_at: "2026-12-16T10:00:10Z",
    });
    const s3 = makeSuggestion("csug_r6_1_s3", {
      headline: "J3 Survived Superseded Attempt1",
      template_lens: "expert_panel",
    });
    const j3Completed = makeJob("cjob_r6_1_j3", {
      stage: "saving_suggestion",
      started_at: "2026-12-16T10:00:09Z",
      status: "completed",
      suggestion_id: s3.id,
      template_ids: ["expert_panel"],
      template_lens: "expert_panel",
      updated_at: "2026-12-16T10:00:14Z",
    });

    // Variant 1: attempt3's 202 drops -> overview recovers J3 -> stale attempt1
    // arrives late returning deduped J3 -> 0 cancel(J3), J3 never consumed, polls to ready.
    const attempt1DeferredV1 = createDeferred<CrewStartDiagnosisResult>();
    const attempt3DeferredV1 = createDeferred<CrewStartDiagnosisResult>();
    let startCallV1 = 0;
    let allowJ3FinishV1 = false;
    const cancelCallsV1: Array<{ readonly job_id?: string }> = [];
    const adapterV1 = makeAdapter({
      cancelDiagnosis: vi.fn(async (_tenantId, body) => {
        cancelCallsV1.push(body ?? {});
        return {
          cancelled: true,
          diagnosis_job: { ...j3Running, status: "cancelled" as const },
        };
      }),
      getOverview: vi.fn(async () =>
        allowJ3FinishV1
          ? makeOverview({
              active_suggestion: s3,
              crew_state_version: 5,
              diagnosis_job: j3Completed,
            })
          : makeOverview({ crew_state_version: 4, diagnosis_job: j3Running }),
      ),
      startDiagnosis: vi.fn(() => {
        startCallV1 += 1;
        return startCallV1 === 1
          ? attempt1DeferredV1.promise
          : attempt3DeferredV1.promise;
      }),
    });

    const qcV1 = new QueryClient();
    const start1V1 = startCrewDiagnosis({
      accountId: "acct-1",
      adapter: adapterV1,
      queryClient: qcV1,
      templateLens: "expert_panel",
      tenantId: "tenant-1",
    });
    const cancel1V1 = cancelCrewDiagnosis({
      accountId: "acct-1",
      adapter: adapterV1,
      queryClient: qcV1,
      tenantId: "tenant-1",
    });

    hydrateCrewDiagnosisFromOverview({
      accountId: "acct-1",
      adapter: adapterV1,
      overview: makeOverview({
        active_suggestion: s2,
        diagnosis_job: j2Completed,
      }),
      queryClient: qcV1,
      tenantId: "tenant-1",
    });
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("ready");

    // Local attempt3 starts with same params, its 202 drops, then overview recovers J3.
    const start3V1 = startCrewDiagnosis({
      accountId: "acct-1",
      adapter: adapterV1,
      queryClient: qcV1,
      templateLens: "expert_panel",
      tenantId: "tenant-1",
    });
    attempt3DeferredV1.reject(
      new TeamHubTransportError("attempt3 202 dropped"),
    );
    await start3V1;
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("failed");

    hydrateCrewDiagnosisFromOverview({
      accountId: "acct-1",
      adapter: adapterV1,
      overview: makeOverview({
        crew_state_version: 4,
        diagnosis_job: j3Running,
      }),
      queryClient: qcV1,
      tenantId: "tenant-1",
    });
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("running");
    expect(getCrewDiagnosisSnapshot(scopeKey).job?.job_id).toBe(
      j3Running.job_id,
    );

    // Delayed attempt1 202 returns deduped J3 -> MUST be a 100% silent no-op!
    attempt1DeferredV1.resolve({
      kind: "accepted",
      response: { crew_state_version: 4, diagnosis_job: j3Running },
    });
    await Promise.all([start1V1, cancel1V1]);

    expect(cancelCallsV1).toEqual([]);
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("running");
    expect(getCrewDiagnosisSnapshot(scopeKey).job?.job_id).toBe(
      j3Running.job_id,
    );

    allowJ3FinishV1 = true;
    await waitFor(() => {
      const snap = getCrewDiagnosisSnapshot(scopeKey);
      expect(snap.phase).toBe("ready");
      expect(snap.completedSuggestionId).toBe(s3.id);
    });
    expect(
      qcV1.getQueryData<CrewOverview>(overviewKey)?.active_suggestion?.id,
    ).toBe(s3.id);
    expect(cancelCallsV1).toEqual([]);

    // Variant 2: attempt3 is detached by intermediate different-param foreign
    // hydration J_mid before returning J3 -> stale attempt1 delayed 202 returns
    // deduped J3 (both after and before attempt3's 202) -> 0 cancel(J3), polls to ready.
    for (const order of [
      "attempt1_after_attempt3",
      "attempt1_before_attempt3",
    ] as const) {
      resetCrewDiagnosisStoreForTests();
      setCrewDiagnosisPollIntervalForTests(20);
      const attempt1DeferredV2 = createDeferred<CrewStartDiagnosisResult>();
      const attempt3DeferredV2 = createDeferred<CrewStartDiagnosisResult>();
      let startCallV2 = 0;
      let allowJ3FinishV2 = false;
      const cancelCallsV2: Array<{ readonly job_id?: string }> = [];
      const adapterV2 = makeAdapter({
        cancelDiagnosis: vi.fn(async (_tenantId, body) => {
          cancelCallsV2.push(body ?? {});
          return {
            cancelled: true,
            diagnosis_job: { ...j3Running, status: "cancelled" as const },
          };
        }),
        getOverview: vi.fn(async () =>
          allowJ3FinishV2
            ? makeOverview({
                active_suggestion: s3,
                crew_state_version: 6,
                diagnosis_job: j3Completed,
              })
            : makeOverview({ crew_state_version: 5, diagnosis_job: j3Running }),
        ),
        startDiagnosis: vi.fn(() => {
          startCallV2 += 1;
          return startCallV2 === 1
            ? attempt1DeferredV2.promise
            : attempt3DeferredV2.promise;
        }),
      });

      const qcV2 = new QueryClient();
      const start1V2 = startCrewDiagnosis({
        accountId: "acct-1",
        adapter: adapterV2,
        queryClient: qcV2,
        templateLens: "expert_panel",
        tenantId: "tenant-1",
      });
      const cancel1V2 = cancelCrewDiagnosis({
        accountId: "acct-1",
        adapter: adapterV2,
        queryClient: qcV2,
        tenantId: "tenant-1",
      });

      hydrateCrewDiagnosisFromOverview({
        accountId: "acct-1",
        adapter: adapterV2,
        overview: makeOverview({
          active_suggestion: s2,
          diagnosis_job: j2Completed,
        }),
        queryClient: qcV2,
        tenantId: "tenant-1",
      });

      const start3V2 = startCrewDiagnosis({
        accountId: "acct-1",
        adapter: adapterV2,
        queryClient: qcV2,
        templateLens: "expert_panel",
        tenantId: "tenant-1",
      });

      // Intermediate foreign different-param job J_mid detaches pending attempt3.
      hydrateCrewDiagnosisFromOverview({
        accountId: "acct-1",
        adapter: adapterV2,
        overview: makeOverview({
          active_suggestion: sMid,
          crew_state_version: 4,
          diagnosis_job: jMidCompleted,
        }),
        queryClient: qcV2,
        tenantId: "tenant-1",
      });

      if (order === "attempt1_after_attempt3") {
        attempt3DeferredV2.resolve({
          kind: "accepted",
          response: { crew_state_version: 5, diagnosis_job: j3Running },
        });
        await start3V2;
        attempt1DeferredV2.resolve({
          kind: "accepted",
          response: { crew_state_version: 5, diagnosis_job: j3Running },
        });
        await Promise.all([start1V2, cancel1V2]);
      } else {
        attempt1DeferredV2.resolve({
          kind: "accepted",
          response: { crew_state_version: 5, diagnosis_job: j3Running },
        });
        await Promise.all([start1V2, cancel1V2]);
        attempt3DeferredV2.resolve({
          kind: "accepted",
          response: { crew_state_version: 5, diagnosis_job: j3Running },
        });
        await start3V2;
      }

      expect(cancelCallsV2).toEqual([]);
      expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("running");
      expect(getCrewDiagnosisSnapshot(scopeKey).job?.job_id).toBe(
        j3Running.job_id,
      );

      allowJ3FinishV2 = true;
      await waitFor(() => {
        const snap = getCrewDiagnosisSnapshot(scopeKey);
        expect(snap.phase).toBe("ready");
        expect(snap.completedSuggestionId).toBe(s3.id);
      });
      expect(
        qcV2.getQueryData<CrewOverview>(overviewKey)?.active_suggestion?.id,
      ).toBe(s3.id);
      expect(cancelCallsV2).toEqual([]);
    }
  });

  it("R6-2 [New P2 B]: ignores superseded cancelled attempt1 POST drop after attempt3 pre-cancelled cleanly to idle (0 reconcile GETs, stays idle)", async () => {
    const scopeKey = crewScopeKey("acct-1", "tenant-1");
    const s2 = makeSuggestion("csug_r6_2_s2", {
      template_lens: "life_wheel",
    });
    const j2Completed = makeJob("cjob_r6_2_j2", {
      focus_areas: ["health"],
      stage: "saving_suggestion",
      started_at: "2026-12-16T10:10:02Z",
      status: "completed",
      suggestion_id: s2.id,
      template_ids: ["life_wheel"],
      template_lens: "life_wheel",
      updated_at: "2026-12-16T10:10:04Z",
    });
    const j3Running = makeJob("cjob_r6_2_j3", {
      started_at: "2026-12-16T10:10:08Z",
      template_ids: ["expert_panel"],
      template_lens: "expert_panel",
      updated_at: "2026-12-16T10:10:09Z",
    });

    const attempt1Deferred = createDeferred<CrewStartDiagnosisResult>();
    const attempt3Deferred = createDeferred<CrewStartDiagnosisResult>();
    let startCall = 0;
    let overviewCalls = 0;
    const cancelCalls: Array<{ readonly job_id?: string }> = [];

    const adapter = makeAdapter({
      cancelDiagnosis: vi.fn(async (_tenantId, body) => {
        cancelCalls.push(body ?? {});
        return {
          cancelled: true,
          diagnosis_job: { ...j3Running, status: "cancelled" as const },
        };
      }),
      getOverview: vi.fn(async () => {
        overviewCalls += 1;
        return makeOverview();
      }),
      startDiagnosis: vi.fn(() => {
        startCall += 1;
        return startCall === 1
          ? attempt1Deferred.promise
          : attempt3Deferred.promise;
      }),
    });

    const qc = new QueryClient();
    // 1. attempt1 starts and pre-cancels.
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

    // 3. Local attempt3 starts, pre-cancels, receives J3, and confirms cancel to clean `idle`.
    const start3 = startCrewDiagnosis({
      accountId: "acct-1",
      adapter,
      queryClient: qc,
      templateLens: "expert_panel",
      tenantId: "tenant-1",
    });
    const cancel3 = cancelCrewDiagnosis({
      accountId: "acct-1",
      adapter,
      queryClient: qc,
      tenantId: "tenant-1",
    });
    attempt3Deferred.resolve({
      kind: "accepted",
      response: { crew_state_version: 4, diagnosis_job: j3Running },
    });
    await Promise.all([start3, cancel3]);

    expect(cancelCalls).toEqual([{ job_id: j3Running.job_id }]);
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("idle");
    expect(getCrewDiagnosisSnapshot(scopeKey).error).toBeNull();
    expect(overviewCalls).toBe(0);

    // 4. Superseded attempt1's POST drops late -> MUST NOT run reconcile GET or
    // clobber attempt3's clean `idle` with `failed / CREW_CANCEL_UNCONFIRMED`.
    attempt1Deferred.reject(new TeamHubTransportError("old attempt1 dropped"));
    await Promise.all([start1, cancel1]);

    const finalSnap = getCrewDiagnosisSnapshot(scopeKey);
    expect(overviewCalls).toBe(0);
    expect(cancelCalls).toEqual([{ job_id: j3Running.job_id }]);
    expect(finalSnap.phase).toBe("idle");
    expect(finalSnap.error).toBeNull();
    expect(finalSnap.cancelling).toBe(false);

    // 5. Coverage gap (R7 I1): uncancelled stale attemptA resolving (202) OR
    // rejecting while newer attemptC has an active cancel verify GET in flight
    // MUST NOT settle attemptC's cancel promise or allow empty hydration to
    // flip state to `idle` before attemptC's verify GET completes.
    for (const staleOutcome of ["resolve_202", "reject_drop"] as const) {
      resetCrewDiagnosisStoreForTests();
      setCrewDiagnosisPollIntervalForTests(20);
      const attemptADeferred = createDeferred<CrewStartDiagnosisResult>();
      const attemptCDeferred = createDeferred<CrewStartDiagnosisResult>();
      const verifyGetDeferred = createDeferred<CrewOverview>();
      let startSeq = 0;
      let verifyGets = 0;
      const adapterI1 = makeAdapter({
        getOverview: vi.fn(() => {
          verifyGets += 1;
          return verifyGetDeferred.promise;
        }),
        startDiagnosis: vi.fn(() => {
          startSeq += 1;
          return startSeq === 1
            ? attemptADeferred.promise
            : attemptCDeferred.promise;
        }),
      });
      const qcI1 = new QueryClient();

      // Attempt A starts and is NEVER cancelled (cancelIntent === null).
      const startA = startCrewDiagnosis({
        accountId: "acct-1",
        adapter: adapterI1,
        queryClient: qcI1,
        templateLens: "expert_panel",
        tenantId: "tenant-1",
      });
      // Attempt C starts, user cancels C, and C's POST drops -> enters verify GET.
      const startC = startCrewDiagnosis({
        accountId: "acct-1",
        adapter: adapterI1,
        queryClient: qcI1,
        templateLens: "expert_panel",
        tenantId: "tenant-1",
      });
      let cancelCSettled = false;
      const cancelC = cancelCrewDiagnosis({
        accountId: "acct-1",
        adapter: adapterI1,
        queryClient: qcI1,
        tenantId: "tenant-1",
      }).then(() => {
        cancelCSettled = true;
      });
      attemptCDeferred.reject(
        new TeamHubTransportError("attemptC 202 dropped"),
      );
      await waitFor(() => {
        expect(verifyGets).toBe(1);
      });
      expect(cancelCSettled).toBe(false);

      // Stale uncancelled attempt A settles while C's verify GET is still in flight.
      if (staleOutcome === "resolve_202") {
        attemptADeferred.resolve({
          kind: "accepted",
          response: { crew_state_version: 4, diagnosis_job: j3Running },
        });
      } else {
        attemptADeferred.reject(
          new TeamHubTransportError("stale uncancelled attemptA failed"),
        );
      }
      await startA;
      await Promise.resolve();

      // Attempt C's cancel promise MUST remain pending and empty hydration MUST
      // NOT flip state to `idle` before C's verify GET returns.
      expect(cancelCSettled).toBe(false);
      hydrateCrewDiagnosisFromOverview({
        accountId: "acct-1",
        adapter: adapterI1,
        overview: makeOverview({ diagnosis_job: undefined }),
        queryClient: qcI1,
        tenantId: "tenant-1",
      });
      const duringVerifySnap = getCrewDiagnosisSnapshot(scopeKey);
      expect(duringVerifySnap.phase).toBe("running");
      expect(duringVerifySnap.cancelling).toBe(true);
      expect(cancelCSettled).toBe(false);

      // Only once C's verify GET finishes does C's cancel settle honestly.
      verifyGetDeferred.resolve(makeOverview({ diagnosis_job: undefined }));
      await Promise.all([startC, cancelC]);
      expect(cancelCSettled).toBe(true);
      expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("failed");
      expect(getCrewDiagnosisSnapshot(scopeKey).error?.code).toBe(
        "CREW_CANCEL_UNCONFIRMED",
      );
    }
  });

  it("R6-3 [P2-4]: enforces persisted wall-clock backoff (>= 1000ms) across 3 rapid unmount/remount cycles spaced 6ms apart", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-16T10:20:00.000Z"));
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
        throw new TeamHubTransportError(
          `remount GET #${remountGetTimestamps.length} failed`,
        );
      }),
      startDiagnosis: vi.fn(() => startDeferred.promise),
    });

    function RapidRemountHarness() {
      const [mounted, setMounted] = useState(true);
      return (
        <>
          <button
            data-testid="toggle-r6-3"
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

    const view = renderWithRealQueryClient(<RapidRemountHarness />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(initialDone).toBe(true);

    // Start uncancelled POST -> unmount -> fail POST while unmounted.
    const startP = startCrewDiagnosis({
      accountId: "acct-1",
      adapter,
      queryClient: view.queryClient,
      tenantId: "tenant-1",
    });
    fireEvent.click(screen.getByTestId("toggle-r6-3"));
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("idle");

    await act(async () => {
      startDeferred.reject(
        new TeamHubTransportError("POST failed after unmount"),
      );
      await startP;
    });

    // Remount #1 at t = 0ms -> GET #1 fires immediately and fails.
    fireEvent.click(screen.getByTestId("toggle-r6-3"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(remountGetTimestamps).toHaveLength(1);

    // Rapid unmount -> remount #2 at +6ms: MUST NOT fire a second GET early!
    fireEvent.click(screen.getByTestId("toggle-r6-3"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3);
    });
    fireEvent.click(screen.getByTestId("toggle-r6-3"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3);
    });
    expect(remountGetTimestamps).toHaveLength(1);

    // Rapid unmount -> remount #3 at +12ms: STILL MUST NOT bypass >= 1000ms backoff!
    fireEvent.click(screen.getByTestId("toggle-r6-3"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3);
    });
    fireEvent.click(screen.getByTestId("toggle-r6-3"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3);
    });
    expect(remountGetTimestamps).toHaveLength(1);

    // Advance just short of 1000ms from GET #1 -> STILL only 1 GET.
    const remainingForSecond =
      remountGetTimestamps[0]! + REMOUNT_RECONCILE_BACKOFF_MS - Date.now();
    expect(remainingForSecond).toBeGreaterThan(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(remainingForSecond - 1);
    });
    expect(remountGetTimestamps).toHaveLength(1);

    // Crossing >= 1000ms fires GET #2; crossing >= 2000ms more fires GET #3 and stops.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(remountGetTimestamps).toHaveLength(2);
    expect(
      remountGetTimestamps[1]! - remountGetTimestamps[0]!,
    ).toBeGreaterThanOrEqual(REMOUNT_RECONCILE_BACKOFF_MS);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(REMOUNT_RECONCILE_BACKOFF_MS * 2 - 1);
    });
    expect(remountGetTimestamps).toHaveLength(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(remountGetTimestamps).toHaveLength(MAX_REMOUNT_RECONCILE_ATTEMPTS);
    expect(
      remountGetTimestamps[2]! - remountGetTimestamps[1]!,
    ).toBeGreaterThanOrEqual(REMOUNT_RECONCILE_BACKOFF_MS * 2);
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("failed");
    expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(0);

    // Advancing 25s more (past React Query's 20s staleTime) MUST produce 0
    // additional GETs and 0 residual timers of any kind.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(25_000);
    });
    expect(remountGetTimestamps).toHaveLength(MAX_REMOUNT_RECONCILE_ATTEMPTS);
    expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    view.unmount();
  });

  it("R6-4 [New P2 A]: stops strictly after 3 attempts with 0 residual timers and settles to explicit sync failed (never idle) when unmounted completed(S1) remount GETs return HTTP 200 missing job and S1", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-16T10:30:00.000Z"));
    const scopeKey = crewScopeKey("acct-1", "tenant-1");
    const s1Id = "csug_r6_4_s1";
    const j1Completed = makeJob("cjob_r6_4_j1", {
      stage: "saving_suggestion",
      started_at: "2026-12-16T10:30:00Z",
      status: "completed",
      suggestion_id: s1Id,
      template_ids: ["expert_panel"],
      template_lens: "expert_panel",
      updated_at: "2026-12-16T10:30:02Z",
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
        // HTTP 200 success, but server already pruned diagnosis_job and lacks S1.
        return makeOverview({
          active_suggestion: undefined,
          crew_state_version: 4,
          diagnosis_job: undefined,
          recent_suggestions: [],
        });
      }),
      startDiagnosis: vi.fn(() => startDeferred.promise),
    });

    function PrunedCompletedHarness() {
      const [mounted, setMounted] = useState(true);
      return (
        <>
          <button
            data-testid="toggle-r6-4"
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

    const view = renderWithRealQueryClient(<PrunedCompletedHarness />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(initialDone).toBe(true);

    const startP = startCrewDiagnosis({
      accountId: "acct-1",
      adapter,
      queryClient: view.queryClient,
      templateLens: "expert_panel",
      tenantId: "tenant-1",
    });
    fireEvent.click(screen.getByTestId("toggle-r6-4"));
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("idle");

    await act(async () => {
      startDeferred.resolve({
        kind: "accepted",
        response: { crew_state_version: 4, diagnosis_job: j1Completed },
      });
      await startP;
    });

    // Remount and advance 10 full seconds -> MUST stop strictly at 3 GETs, 0 store timers, `failed`.
    fireEvent.click(screen.getByTestId("toggle-r6-4"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });

    expect(remountGets).toBe(MAX_REMOUNT_RECONCILE_ATTEMPTS);
    expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(0);
    const snap = getCrewDiagnosisSnapshot(scopeKey);
    expect(snap.phase).toBe("failed");
    expect(snap.error?.code).toBe("CREW_OVERVIEW_SYNC_MISMATCH");
    expect(snap.job?.job_id).toBe(j1Completed.job_id);

    // Advancing another 20s (past React Query's 20s staleTime) proves 0 timers globally and 0 extra GETs.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(remountGets).toBe(MAX_REMOUNT_RECONCILE_ATTEMPTS);
    expect(vi.getTimerCount()).toBe(0);
    view.unmount();
  });

  it("R6-5 [P2-5 Variant 1]: recovers immediately from failed to ready when late S1 overview arrives after 3 failed remount GETs, AND allows a fresh bounded remount reconcile round after backoff", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-16T10:40:00.000Z"));
    const scopeKey = crewScopeKey("acct-1", "tenant-1");
    const overviewKey = crewOverviewQueryKey("tenant-1", "acct-1");
    const s1 = makeSuggestion("csug_r6_5_s1", {
      headline: "Recovered S1 After Failed Sync",
    });
    const j1Completed = makeJob("cjob_r6_5_j1", {
      stage: "saving_suggestion",
      started_at: "2026-12-16T10:40:00Z",
      status: "completed",
      suggestion_id: s1.id,
      template_ids: ["expert_panel"],
      template_lens: "expert_panel",
      updated_at: "2026-12-16T10:40:02Z",
    });

    // Subcase A: 3 failed remount GETs -> `failed` -> late overview carrying
    // completed(J1) + S1 hydrates -> immediately recovers `failed -> ready` with S1 cached.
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
        throw new TeamHubTransportError(`GET #${remountGetsA} failed`);
      }),
      startDiagnosis: vi.fn(() => startDeferredA.promise),
    });

    function LateHydrateRecoveryHarness() {
      const [mounted, setMounted] = useState(true);
      return (
        <>
          <button
            data-testid="toggle-r6-5a"
            onClick={() => setMounted((v) => !v)}
            type="button"
          >
            Toggle A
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

    const viewA = renderWithRealQueryClient(<LateHydrateRecoveryHarness />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(initialDoneA).toBe(true);

    const startPA = startCrewDiagnosis({
      accountId: "acct-1",
      adapter: adapterA,
      queryClient: viewA.queryClient,
      templateLens: "expert_panel",
      tenantId: "tenant-1",
    });
    fireEvent.click(screen.getByTestId("toggle-r6-5a"));

    await act(async () => {
      startDeferredA.resolve({
        kind: "accepted",
        response: { crew_state_version: 4, diagnosis_job: j1Completed },
      });
      await startPA;
    });

    fireEvent.click(screen.getByTestId("toggle-r6-5a"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(remountGetsA).toBe(MAX_REMOUNT_RECONCILE_ATTEMPTS);
    expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(0);
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("failed");

    // Late overview carrying completed(J1) + S1 arrives -> MUST recover to `ready`
    // and populate QueryClient cache with S1.
    const recoveredOverview = makeOverview({
      active_suggestion: s1,
      crew_state_version: 5,
      diagnosis_job: j1Completed,
    });
    hydrateCrewDiagnosisFromOverview({
      accountId: "acct-1",
      adapter: adapterA,
      overview: recoveredOverview,
      queryClient: viewA.queryClient,
      tenantId: "tenant-1",
    });

    const recoveredSnapA = getCrewDiagnosisSnapshot(scopeKey);
    expect(recoveredSnapA.phase).toBe("ready");
    expect(recoveredSnapA.completedSeq).toBe(1);
    expect(recoveredSnapA.completedSuggestionId).toBe(s1.id);
    expect(recoveredSnapA.error).toBeNull();
    expect(
      viewA.queryClient.getQueryData<CrewOverview>(overviewKey)
        ?.active_suggestion?.id,
    ).toBe(s1.id);

    // Repeated hydration after delivery MUST NOT double-increment completedSeq.
    hydrateCrewDiagnosisFromOverview({
      accountId: "acct-1",
      adapter: adapterA,
      overview: recoveredOverview,
      queryClient: viewA.queryClient,
      tenantId: "tenant-1",
    });
    expect(getCrewDiagnosisSnapshot(scopeKey).completedSeq).toBe(1);
    viewA.unmount();

    // Subcase B: After 3 failed GETs settle to `failed`, remounting AFTER backoff
    // initiates a fresh bounded reconcile round, fetches S1, and enters `ready`.
    resetCrewDiagnosisStoreForTests();
    setCrewDiagnosisPollIntervalForTests(20);
    vi.setSystemTime(new Date("2026-12-16T10:45:00.000Z"));

    const startDeferredB = createDeferred<CrewStartDiagnosisResult>();
    let initialDoneB = false;
    let remountGetsB = 0;
    const adapterB = makeAdapter({
      getOverview: vi.fn(async () => {
        if (!initialDoneB) {
          initialDoneB = true;
          return makeOverview();
        }
        remountGetsB += 1;
        if (remountGetsB <= MAX_REMOUNT_RECONCILE_ATTEMPTS) {
          throw new TeamHubTransportError(`round1 GET #${remountGetsB} failed`);
        }
        return makeOverview({
          active_suggestion: s1,
          crew_state_version: 5,
          diagnosis_job: j1Completed,
        });
      }),
      startDiagnosis: vi.fn(() => startDeferredB.promise),
    });

    function SecondRemountRecoveryHarness() {
      const [mounted, setMounted] = useState(true);
      return (
        <>
          <button
            data-testid="toggle-r6-5b"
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

    const viewB = renderWithRealQueryClient(<SecondRemountRecoveryHarness />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(initialDoneB).toBe(true);

    const startPB = startCrewDiagnosis({
      accountId: "acct-1",
      adapter: adapterB,
      queryClient: viewB.queryClient,
      templateLens: "expert_panel",
      tenantId: "tenant-1",
    });
    fireEvent.click(screen.getByTestId("toggle-r6-5b"));

    await act(async () => {
      startDeferredB.resolve({
        kind: "accepted",
        response: { crew_state_version: 4, diagnosis_job: j1Completed },
      });
      await startPB;
    });

    // Remount #1 exhausts 3 failed GETs -> settles to `failed` (at t = 3000ms,
    // next allowed wall-clock backoff deadline = t + 3000ms = 6000ms).
    fireEvent.click(screen.getByTestId("toggle-r6-5b"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(REMOUNT_RECONCILE_BACKOFF_MS * 3);
    });
    expect(remountGetsB).toBe(MAX_REMOUNT_RECONCILE_ATTEMPTS);
    expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(0);
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("failed");

    // Staying mounted well past backoff triggers 0 extra GETs.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(REMOUNT_RECONCILE_BACKOFF_MS * 2);
    });
    expect(remountGetsB).toBe(MAX_REMOUNT_RECONCILE_ATTEMPTS);

    // Unmount and remount #2 BEFORE the remaining 1000ms backoff elapses:
    // MUST wait for wall-clock deadline instead of firing immediately.
    fireEvent.click(screen.getByTestId("toggle-r6-5b"));
    fireEvent.click(screen.getByTestId("toggle-r6-5b"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(REMOUNT_RECONCILE_BACKOFF_MS - 1);
    });
    expect(remountGetsB).toBe(MAX_REMOUNT_RECONCILE_ATTEMPTS);

    // Once wall-clock backoff elapses -> starts fresh bounded round (GET #4),
    // delivers S1, updates cache, and transitions `failed -> ready`.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });

    expect(remountGetsB).toBe(MAX_REMOUNT_RECONCILE_ATTEMPTS + 1);
    expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(0);
    const recoveredSnapB = getCrewDiagnosisSnapshot(scopeKey);
    expect(recoveredSnapB.phase).toBe("ready");
    expect(recoveredSnapB.completedSeq).toBe(1);
    expect(recoveredSnapB.completedSuggestionId).toBe(s1.id);
    expect(recoveredSnapB.error).toBeNull();
    expect(
      viewB.queryClient.getQueryData<CrewOverview>(overviewKey)
        ?.active_suggestion?.id,
    ).toBe(s1.id);
    viewB.unmount();
  });

  it("R6-6 [P2-5 Variant 2]: enters explicit sync failed (never silent idle) when GET #1 returns completed(J1) without S1 and GET #2/#3 return pruned job without S1, then self-heals to ready once S1 arrives", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-16T10:50:00.000Z"));
    const scopeKey = crewScopeKey("acct-1", "tenant-1");
    const overviewKey = crewOverviewQueryKey("tenant-1", "acct-1");
    const s1 = makeSuggestion("csug_r6_6_s1", {
      headline: "Recovered After Pruned Completed Job",
    });
    const j1Completed = makeJob("cjob_r6_6_j1", {
      stage: "saving_suggestion",
      started_at: "2026-12-16T10:50:00Z",
      status: "completed",
      suggestion_id: s1.id,
      template_ids: ["expert_panel"],
      template_lens: "expert_panel",
      updated_at: "2026-12-16T10:50:02Z",
    });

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
        if (remountGetTimestamps.length === 1) {
          // GET #1: completed(J1) present, active_suggestion S1 not yet visible.
          return makeOverview({
            active_suggestion: undefined,
            crew_state_version: 4,
            diagnosis_job: j1Completed,
          });
        }
        // GET #2 & GET #3: diagnosis_job pruned and S1 still missing.
        return makeOverview({
          active_suggestion: undefined,
          crew_state_version: 4,
          diagnosis_job: undefined,
          recent_suggestions: [],
        });
      }),
      startDiagnosis: vi.fn(() => startDeferred.promise),
    });

    function PartialThenPrunedHarness() {
      const [mounted, setMounted] = useState(true);
      return (
        <>
          <button
            data-testid="toggle-r6-6"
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

    const view = renderWithRealQueryClient(<PartialThenPrunedHarness />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(initialDone).toBe(true);

    const startP = startCrewDiagnosis({
      accountId: "acct-1",
      adapter,
      queryClient: view.queryClient,
      templateLens: "expert_panel",
      tenantId: "tenant-1",
    });
    fireEvent.click(screen.getByTestId("toggle-r6-6"));

    await act(async () => {
      startDeferred.resolve({
        kind: "accepted",
        response: { crew_state_version: 4, diagnosis_job: j1Completed },
      });
      await startP;
    });

    // Remount -> GET #1 (completed without S1) at t = 0ms -> real wall-clock
    // backoff (>= 1000ms) -> GET #2 (pruned) at t = 1000ms -> backoff (>= 2000ms)
    // -> GET #3 (pruned) at t = 3000ms -> stops with 0 timers in `failed`.
    fireEvent.click(screen.getByTestId("toggle-r6-6"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(REMOUNT_RECONCILE_BACKOFF_MS - 1);
    });
    expect(remountGetTimestamps).toHaveLength(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(remountGetTimestamps).toHaveLength(2);
    expect(
      remountGetTimestamps[1]! - remountGetTimestamps[0]!,
    ).toBeGreaterThanOrEqual(REMOUNT_RECONCILE_BACKOFF_MS);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(REMOUNT_RECONCILE_BACKOFF_MS * 2 - 1);
    });
    expect(remountGetTimestamps).toHaveLength(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(remountGetTimestamps).toHaveLength(MAX_REMOUNT_RECONCILE_ATTEMPTS);
    expect(
      remountGetTimestamps[2]! - remountGetTimestamps[1]!,
    ).toBeGreaterThanOrEqual(REMOUNT_RECONCILE_BACKOFF_MS * 2);
    expect(getCrewDiagnosisActiveTimerCountForTests(scopeKey)).toBe(0);
    const failedSnap = getCrewDiagnosisSnapshot(scopeKey);
    expect(failedSnap.phase).toBe("failed");
    expect(failedSnap.error?.code).toBe("CREW_OVERVIEW_SYNC_MISMATCH");
    expect(failedSnap.job?.job_id).toBe(j1Completed.job_id);

    // Late overview carrying S1 (even with diagnosis_job pruned) MUST self-heal
    // immediately from `failed` to `ready` and populate QueryClient cache with S1.
    hydrateCrewDiagnosisFromOverview({
      accountId: "acct-1",
      adapter,
      overview: makeOverview({
        active_suggestion: s1,
        crew_state_version: 5,
        diagnosis_job: undefined,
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
});
