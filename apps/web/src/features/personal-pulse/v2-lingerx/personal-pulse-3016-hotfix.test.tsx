import {
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { StrictMode } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { clearToasts } from "@/components/ui/toast-store";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { GoalsPage } from "../goals-page";
import { IdeasPage } from "../ideas-page";
import {
  getPulseAuthEpoch,
  isPersonalGoalDeletedInScope,
  useCreatePersonalIdea,
  useDeletePersonalGoal,
  useSpawnGoalWorkItem,
  useUpdatePersonalGoal,
  type PersonalGoal,
  type PersonalGoalListResponse,
  type PersonalIdea,
  type PersonalIdeaListResponse,
  type PersonalMomentFeedbackResponse,
} from "../queries";
import {
  makeCuration,
  makeEdition,
  makeGoal,
  makeIdea,
  renderStrictRoute,
  seedTestAuth,
} from "./personal-pulse-3016.test-helpers";

afterEach(() => {
  cleanup();
  clearToasts();
  resetLanguageForTest();
  vi.restoreAllMocks();
});

describe("Personal Pulse PR #3016 post-merge R5 hotfix regressions (P1-2, P2-1, P2-2, P2-3)", () => {
  it("R6 P1-2: advances authEpoch on first unresolved-to-resolved hydration without unowned reads and blocks same-turn Ideas draft submission to Account B", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let ideaGets = 0;
    const postedTitles: string[] = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/ideas",
      (): PersonalIdeaListResponse => {
        ideaGets += 1;
        return {
          counts: { dismissed: 0, fresh: 1, incubating: 0, promoted: 0 },
          items: [
            makeIdea(tenantId, {
              id: "idea_acc_b",
              title: "Account B Existing Spark",
            }),
          ],
        };
      },
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-pulse/ideas",
      (req) => {
        const body = req.body as { title?: string };
        const title = body?.title ?? "";
        postedTitles.push(title);
        return makeIdea(tenantId, { id: `idea_${postedTitles.length}`, title });
      },
    );

    const coldQc = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { retry: false },
      },
    });
    let capturedUnownedCreate:
      | ReturnType<typeof useCreatePersonalIdea>
      | undefined;

    function CaptureHookProbe() {
      const mutation = useCreatePersonalIdea(tenantId);
      if (!capturedUnownedCreate) {
        capturedUnownedCreate = mutation;
      }
      return null;
    }

    const view = render(
      <StrictMode>
        <QueryClientProvider client={coldQc}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <CaptureHookProbe />
            <MemoryRouter initialEntries={[`/t/${tenantId}/ideas`]}>
              <Routes>
                <Route element={<IdeasPage />} path="/t/:tenantId/ideas" />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(ideaGets).toBe(0);
    expect(getPulseAuthEpoch(coldQc, runtime)).toBe(1);

    const input = screen.getByTestId("ideas-capture-input");
    fireEvent.change(input, {
      target: { value: "Pre-hydration secret draft" },
    });
    expect(screen.getByTestId("ideas-capture-submit")).toBeDisabled();

    const preHydrationForm = input.closest("form")!;
    let epochImmediatelyAfterHydration = 0;
    let directHookRejected: unknown = null;

    await act(async () => {
      seedTestAuth(coldQc, runtime, "acc-b", "sess-b");
      epochImmediatelyAfterHydration = getPulseAuthEpoch(coldQc, runtime);
      preHydrationForm.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
      try {
        await capturedUnownedCreate?.mutateAsync({
          origin_kind: "manual",
          title: "Direct unowned mutation attempt",
        });
      } catch (err) {
        directHookRejected = err;
      }
      await Promise.resolve();
    });

    expect(epochImmediatelyAfterHydration).toBe(2);
    expect(directHookRejected).toMatchObject({
      name: "PulseAuthOwnershipError",
    });
    expect(postedTitles).toEqual([]);

    expect(await screen.findByText("Account B Existing Spark")).toBeVisible();
    const postHydrationInput = screen.getByTestId("ideas-capture-input");
    expect(postHydrationInput).toHaveValue("");
    fireEvent.change(postHydrationInput, {
      target: { value: "Legit Account B Spark" },
    });
    const submitBtn = screen.getByTestId("ideas-capture-submit");
    expect(submitBtn).toBeEnabled();
    fireEvent.click(submitBtn);
    await waitFor(() =>
      expect(postedTitles).toEqual(["Legit Account B Spark"]),
    );
    view.unmount();
  });

  it("R6 P2-1: post-settlement auth invalidation rejects useAuthOwnedMutation and suppresses per-call onSuccess, onError, and onSettled callbacks while preserving offline-resume guard", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const pendingPosts: Array<{
      readonly reject: (err: unknown) => void;
      readonly resolve: (res: PersonalIdea | Response) => void;
      readonly title: string;
    }> = [];

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-pulse/ideas",
      async (req) => {
        const body = req.body as { title?: string };
        return await new Promise<PersonalIdea | Response>((resolve, reject) => {
          pendingPosts.push({ reject, resolve, title: body?.title ?? "" });
        });
      },
    );

    const queryClient = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { retry: false },
      },
    });
    seedTestAuth(queryClient, runtime, "acc-a", "sess-a");

    let latestMutation!: ReturnType<typeof useCreatePersonalIdea>;
    function MutationHarness() {
      latestMutation = useCreatePersonalIdea(tenantId);
      return null;
    }

    const view = render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MutationHarness />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    try {
      const onSuccessA = vi.fn();
      const onErrorA = vi.fn();
      const onSettledA = vi.fn();
      const onSuccessMutateA = vi.fn();
      const onErrorMutateA = vi.fn();
      const onSettledMutateA = vi.fn();

      let asyncPromiseA!: Promise<PersonalIdea>;
      act(() => {
        asyncPromiseA = latestMutation.mutateAsync(
          { origin_kind: "manual", title: "Account A Async" },
          {
            onError: onErrorA,
            onSettled: onSettledA,
            onSuccess: onSuccessA,
          },
        );
        latestMutation.mutate(
          { origin_kind: "manual", title: "Account A FireForget" },
          {
            onError: onErrorMutateA,
            onSettled: onSettledMutateA,
            onSuccess: onSuccessMutateA,
          },
        );
      });
      await waitFor(() => expect(pendingPosts).toHaveLength(2));

      act(() => {
        seedTestAuth(queryClient, runtime, "acc-b", "sess-b");
      });

      const settledErrorA = asyncPromiseA.then(
        () => null,
        (err: unknown) => err,
      );
      await act(async () => {
        pendingPosts[0]!.resolve(
          makeIdea(tenantId, { id: "idea_a_1", title: "Account A Async" }),
        );
        pendingPosts[1]!.resolve(
          makeIdea(tenantId, { id: "idea_a_2", title: "Account A FireForget" }),
        );
        await Promise.resolve();
      });

      expect(await settledErrorA).toMatchObject({
        name: "PulseAuthOwnershipError",
      });
      expect(onSuccessA).not.toHaveBeenCalled();
      expect(onErrorA).not.toHaveBeenCalled();
      expect(onSettledA).not.toHaveBeenCalled();
      expect(onSuccessMutateA).not.toHaveBeenCalled();
      expect(onErrorMutateA).not.toHaveBeenCalled();
      expect(onSettledMutateA).not.toHaveBeenCalled();

      const onSuccessB = vi.fn();
      const onErrorB = vi.fn();
      const onSettledB = vi.fn();
      let asyncPromiseB!: Promise<PersonalIdea>;
      act(() => {
        asyncPromiseB = latestMutation.mutateAsync(
          { origin_kind: "manual", title: "Account B Error" },
          {
            onError: onErrorB,
            onSettled: onSettledB,
            onSuccess: onSuccessB,
          },
        );
      });
      await waitFor(() => expect(pendingPosts).toHaveLength(3));

      act(() => {
        seedTestAuth(queryClient, runtime, "acc-c", "sess-c");
      });
      const settledErrorB = asyncPromiseB.then(
        () => null,
        (err: unknown) => err,
      );
      await act(async () => {
        pendingPosts[2]!.resolve(
          teamHubErrorResponse(500, "INTERNAL", "Account B error"),
        );
        await Promise.resolve();
      });
      expect(await settledErrorB).toMatchObject({
        name: "PulseAuthOwnershipError",
      });
      expect(onSuccessB).not.toHaveBeenCalled();
      expect(onErrorB).not.toHaveBeenCalled();
      expect(onSettledB).not.toHaveBeenCalled();

      const onSuccessOffline = vi.fn();
      const onErrorOffline = vi.fn();
      const onSettledOffline = vi.fn();
      onlineManager.setOnline(false);
      let offlinePromise!: Promise<PersonalIdea>;
      act(() => {
        offlinePromise = latestMutation.mutateAsync(
          { origin_kind: "manual", title: "Offline Account C" },
          {
            onError: onErrorOffline,
            onSettled: onSettledOffline,
            onSuccess: onSuccessOffline,
          },
        );
      });
      const offlineError = offlinePromise.then(
        () => null,
        (err: unknown) => err,
      );
      act(() => {
        seedTestAuth(queryClient, runtime, "acc-d", "sess-d");
        onlineManager.setOnline(true);
      });
      await act(async () => {
        await queryClient.resumePausedMutations();
      });
      expect(await offlineError).toMatchObject({
        name: "PulseAuthOwnershipError",
      });
      expect(pendingPosts).toHaveLength(3);
      expect(onSuccessOffline).not.toHaveBeenCalled();
      expect(onErrorOffline).not.toHaveBeenCalled();
      expect(onSettledOffline).not.toHaveBeenCalled();

      const onSuccessD = vi.fn();
      const onErrorD = vi.fn();
      const onSettledD = vi.fn();
      let promiseD!: Promise<PersonalIdea>;
      act(() => {
        promiseD = latestMutation.mutateAsync(
          { origin_kind: "manual", title: "Valid Account D" },
          {
            onError: onErrorD,
            onSettled: onSettledD,
            onSuccess: onSuccessD,
          },
        );
      });
      await waitFor(() => expect(pendingPosts).toHaveLength(4));
      await act(async () => {
        pendingPosts[3]!.resolve(
          makeIdea(tenantId, { id: "idea_d_1", title: "Valid Account D" }),
        );
        await Promise.resolve();
      });
      const resolvedD = await promiseD;
      expect(resolvedD.id).toBe("idea_d_1");
      expect(onSuccessD).toHaveBeenCalledTimes(1);
      expect(onErrorD).not.toHaveBeenCalled();
      expect(onSettledD).toHaveBeenCalledTimes(1);
    } finally {
      onlineManager.setOnline(true);
      view.unmount();
    }
  });

  it("R6 P2-2: concurrent Spawn and Delete or Update entering cancelQueries together suppresses deleted goal banner, prevents resurrection, and blocks stale snapshot overwrite", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let resolveSpawnA!: (res: {
      goal: PersonalGoal;
      work_item: { id: string; number: number; status: string; title: string };
    }) => void;
    let resolveDeleteA!: (res: Response) => void;
    let resolveSpawnB!: (res: {
      goal: PersonalGoal;
      work_item: { id: string; number: number; status: string; title: string };
    }) => void;
    let resolveUpdateB!: (res: PersonalGoal) => void;
    let goalADeletedOnServer = false;
    let goalBTitle = "Goal B Original";

    const goalA = makeGoal(tenantId, {
      contract_locked: false,
      id: "goal_race_a",
      linked_work_items: [],
      title: "Goal Race A",
    });
    const goalB = makeGoal(tenantId, {
      contract_locked: false,
      id: "goal_race_b",
      linked_work_items: [],
      title: "Goal B Original",
    });

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/goals",
      (): PersonalGoalListResponse => {
        const items: PersonalGoal[] = [];
        if (!goalADeletedOnServer) items.push(goalA);
        items.push({ ...goalB, title: goalBTitle });
        return {
          items,
          recommendations: [],
          summary: {
            achieved: 0,
            active: items.length,
            locked_contracts: 0,
            total_checkpoints: items.length,
            verified_checkpoints: 0,
          },
        };
      },
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-pulse/goals/{goalId}/spawn-work-item",
      async (req) =>
        await new Promise((resolve) => {
          if (req.params.goalId === "goal_race_a") {
            resolveSpawnA = resolve;
          } else {
            resolveSpawnB = resolve;
          }
        }),
    );
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/personal-pulse/goals/{goalId}",
      async () =>
        await new Promise<Response>((resolve) => {
          resolveDeleteA = (res) => {
            goalADeletedOnServer = true;
            resolve(res);
          };
        }),
    );
    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/personal-pulse/goals/{goalId}",
      async () =>
        await new Promise<PersonalGoal>((resolve) => {
          resolveUpdateB = (res) => {
            goalBTitle = res.title;
            resolve(res);
          };
        }),
    );

    const queryClient = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { retry: false },
      },
    });
    seedTestAuth(queryClient, runtime, "acc-a", "sess-a");

    const originalCancelQueries = queryClient.cancelQueries.bind(queryClient);
    let gateGoalCancels = false;
    const cancelGates: Array<() => void> = [];
    vi.spyOn(queryClient, "cancelQueries").mockImplementation(
      async (filters, options) => {
        const key = filters?.queryKey;
        if (
          gateGoalCancels &&
          Array.isArray(key) &&
          key[0] === "personal-pulse" &&
          key[1] === "goals"
        ) {
          await new Promise<void>((resolve) => {
            cancelGates.push(resolve);
          });
        }
        return await originalCancelQueries(filters, options);
      },
    );

    let spawnMutationHook!: ReturnType<typeof useSpawnGoalWorkItem>;
    let deleteMutationHook!: ReturnType<typeof useDeletePersonalGoal>;
    let updateMutationHook!: ReturnType<typeof useUpdatePersonalGoal>;

    function GoalsMutationProbe() {
      spawnMutationHook = useSpawnGoalWorkItem(tenantId);
      deleteMutationHook = useDeletePersonalGoal(tenantId);
      updateMutationHook = useUpdatePersonalGoal(tenantId);
      return null;
    }

    const view = render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <GoalsMutationProbe />
            <MemoryRouter initialEntries={[`/t/${tenantId}/goals`]}>
              <Routes>
                <Route element={<GoalsPage />} path="/t/:tenantId/goals" />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    expect(
      (await screen.findAllByRole("heading", { name: "Goal Race A" })).length,
    ).toBeGreaterThan(0);

    gateGoalCancels = true;
    fireEvent.click(
      within(screen.getByTestId("goal-coach-inspector")).getByRole("button", {
        name: /Let assistant move it forward/i,
      }),
    );
    await waitFor(() => expect(resolveSpawnA).toBeDefined());

    let deletePromiseA!: Promise<void>;
    act(() => {
      deletePromiseA = deleteMutationHook.mutateAsync({
        goalId: "goal_race_a",
        previousStatus: "active",
      });
    });
    await waitFor(() => expect(resolveDeleteA).toBeDefined());

    await act(async () => {
      resolveDeleteA(new Response(null, { status: 204 }));
      resolveSpawnA({
        goal: {
          ...goalA,
          linked_work_items: [
            {
              id: "wi_deleted_a",
              kind: "task",
              number: 77,
              priority: "medium",
              state: "open",
              title: "Orphaned Task",
              updated_at: "2026-12-27T09:00:00Z",
            },
          ],
        },
        work_item: {
          id: "wi_deleted_a",
          number: 77,
          status: "open",
          title: "Orphaned Task",
        },
      });
      await Promise.resolve();
    });

    await waitFor(() => expect(cancelGates.length).toBeGreaterThanOrEqual(2));

    await act(async () => {
      gateGoalCancels = false;
      for (const release of cancelGates.splice(0)) {
        release();
      }
      await deletePromiseA;
      await Promise.resolve();
    });

    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "Goal Race A" })).toBeNull(),
    );
    expect(screen.queryByText(/Spawned and linked Work Item/i)).toBeNull();
    expect(
      isPersonalGoalDeletedInScope(
        queryClient,
        getPulseAuthEpoch(queryClient, runtime),
        tenantId,
        "goal_race_a",
      ),
    ).toBe(true);

    gateGoalCancels = true;
    let spawnPromiseB!: ReturnType<typeof spawnMutationHook.mutateAsync>;
    let updatePromiseB!: ReturnType<typeof updateMutationHook.mutateAsync>;
    act(() => {
      spawnPromiseB = spawnMutationHook.mutateAsync({
        goalId: "goal_race_b",
        title: "Task on Goal B",
      });
      updatePromiseB = updateMutationHook.mutateAsync({
        body: { title: "Goal B Freshly Updated" },
        goalId: "goal_race_b",
      });
    });
    await waitFor(() => {
      expect(resolveSpawnB).toBeDefined();
      expect(resolveUpdateB).toBeDefined();
    });

    let deferGoalRefetch = true;
    const deferredRefetches: Array<() => void> = [];
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/goals",
      async () => {
        if (deferGoalRefetch) {
          await new Promise<void>((resolve) => {
            deferredRefetches.push(resolve);
          });
        }
        return {
          items: [{ ...goalB, title: goalBTitle }],
          recommendations: [],
          summary: {
            achieved: 0,
            active: 1,
            locked_contracts: 0,
            total_checkpoints: 1,
            verified_checkpoints: 0,
          },
        };
      },
    );

    await act(async () => {
      resolveUpdateB({
        ...goalB,
        contract_revision: 2,
        title: "Goal B Freshly Updated",
      });
      resolveSpawnB({
        goal: {
          ...goalB,
          contract_revision: 1,
          title: "Goal B Original",
        },
        work_item: {
          id: "wi_b_88",
          number: 88,
          status: "open",
          title: "Task on Goal B",
        },
      });
      await Promise.resolve();
    });

    await waitFor(() => expect(cancelGates.length).toBeGreaterThanOrEqual(2));

    await act(async () => {
      gateGoalCancels = false;
      for (const release of cancelGates.splice(0)) {
        release();
      }
      const spawnRes = await spawnPromiseB;
      await updatePromiseB;
      expect(spawnRes.goalDeleted).toBe(false);
    });

    const cachedEntries = queryClient.getQueriesData<PersonalGoalListResponse>({
      queryKey: ["personal-pulse", "goals", tenantId],
    });
    const patchedGoalB = cachedEntries
      .flatMap(([, data]) => data?.items ?? [])
      .find((item) => item.id === "goal_race_b");
    expect(patchedGoalB?.title).toBe("Goal B Freshly Updated");

    await act(async () => {
      deferGoalRefetch = false;
      for (const release of deferredRefetches.splice(0)) {
        release();
      }
      await Promise.resolve();
    });
    view.unmount();
  });

  it("R6 P2-3: standing-rule promotion failure retains draft, action, and canPromoteRule with inline error, working Retry, and reopen control", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let promoteAttempts = 0;
    const submittedRules: string[] = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/moments",
      () => makeEdition(tenantId),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/curation",
      () => makeCuration(),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/personal-pulse/moments/feedback",
      (req) => {
        const body = req.body as {
          promote_to_rule?: boolean;
          rule_text?: string;
        };
        if (body.promote_to_rule) {
          promoteAttempts += 1;
          submittedRules.push(body.rule_text ?? "");
          if (promoteAttempts <= 2) {
            return teamHubErrorResponse(500, "INTERNAL", "rule save failed");
          }
          return {
            action: "stay_silent",
            applied_rule_text: body.rule_text ?? "",
            moment_key: "moment:alex_reply",
            saved_to_pocket_note: false,
            updated_at: "2026-12-27T09:00:00Z",
          } satisfies PersonalMomentFeedbackResponse;
        }
        return {
          action: "stay_silent",
          moment_key: "moment:alex_reply",
          saved_to_pocket_note: false,
          updated_at: "2026-12-27T09:00:00Z",
        } satisfies PersonalMomentFeedbackResponse;
      },
    );

    const view = renderStrictRoute(runtime, `/t/${tenantId}/moments`);
    expect(
      await screen.findByText("Reply to Alex on migration window"),
    ).toBeVisible();

    fireEvent.click(screen.getByTestId("moment-less-like-this"));
    fireEvent.click(
      await screen.findByRole("button", { name: /Keep as standing rule/i }),
    );

    const ruleInput = await screen.findByPlaceholderText(/Standing rule/i);
    fireEvent.change(ruleInput, {
      target: { value: "Quiet deploy pings after 9pm" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Save rule/i }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      /Could not save feedback/i,
    );
    const retainedInput = screen.getByPlaceholderText(/Standing rule/i);
    expect(retainedInput).toBeVisible();
    expect(retainedInput).toBeEnabled();
    expect(retainedInput).toHaveValue("Quiet deploy pings after 9pm");
    const retryBtn = screen.getByRole("button", { name: /^Retry$/i });
    expect(retryBtn).toBeEnabled();

    fireEvent.click(retryBtn);
    await waitFor(() => expect(promoteAttempts).toBe(2));
    expect(screen.getByPlaceholderText(/Standing rule/i)).toHaveValue(
      "Quiet deploy pings after 9pm",
    );

    fireEvent.click(screen.getByRole("button", { name: /^Cancel$/i }));
    const reopenBtn = await screen.findByRole("button", {
      name: /Keep as standing rule/i,
    });
    expect(reopenBtn).toBeVisible();

    fireEvent.click(reopenBtn);
    const reopenedInput = await screen.findByPlaceholderText(/Standing rule/i);
    fireEvent.change(reopenedInput, {
      target: { value: "Quiet deploy pings after 9pm (retried)" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^Retry$/i }));

    expect(
      await screen.findByText(/Quiet deploy pings after 9pm \(retried\)/i),
    ).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByPlaceholderText(/Standing rule/i)).toBeNull();
    expect(submittedRules).toEqual([
      "Quiet deploy pings after 9pm",
      "Quiet deploy pings after 9pm",
      "Quiet deploy pings after 9pm (retried)",
    ]);
    view.unmount();
  });
});
