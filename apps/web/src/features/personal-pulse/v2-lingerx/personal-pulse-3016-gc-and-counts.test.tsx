import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { StrictMode } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { clearToasts } from "@/components/ui/toast-store";
import {
  teamHubIdentityQueryKey,
  teamHubSessionQueryKey,
} from "@/features/rooms/bootstrap-queries";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { IdeasPage } from "../ideas-page";
import type {
  PersonalGoalListResponse,
  PersonalIdeaListResponse,
} from "../queries";
import {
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

describe("Personal Pulse PR #3016 post-merge R5 polish regressions (P3-1, P3-2)", () => {
  it("R6 P3-1: removed and cleared profile query objects are garbage-collected with 0 strong coordinator retention", async () => {
    setFlagsFromString("--expose_gc");
    const runGc = runInNewContext("gc") as () => void;

    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/ideas",
      (): PersonalIdeaListResponse => ({
        counts: { dismissed: 0, fresh: 1, incubating: 0, promoted: 0 },
        items: [makeIdea(tenantId, { id: "idea_weak", title: "WeakRef Idea" })],
      }),
    );

    const queryClient = new QueryClient({
      defaultOptions: {
        mutations: { retry: false },
        queries: { retry: false },
      },
    });
    seedTestAuth(queryClient, runtime, "acc-a", "sess-a");

    const view = render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter initialEntries={[`/t/${tenantId}/ideas`]}>
              <Routes>
                <Route element={<IdeasPage />} path="/t/:tenantId/ideas" />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    expect(await screen.findByText("WeakRef Idea")).toBeVisible();

    const captureAuthQueryWeakRefs = () => {
      const cache = queryClient.getQueryCache();
      const sessionQ = cache.find({
        exact: true,
        queryKey: teamHubSessionQueryKey,
      });
      const identityQ = cache.find({
        exact: true,
        queryKey: teamHubIdentityQueryKey,
      });
      if (!sessionQ || !identityQ) {
        throw new Error("Expected auth queries in cache");
      }
      return {
        identityRef: new WeakRef(identityQ),
        sessionRef: new WeakRef(sessionQ),
      };
    };

    const { identityRef, sessionRef } = captureAuthQueryWeakRefs();

    act(() => {
      queryClient.removeQueries({ queryKey: teamHubSessionQueryKey });
      queryClient.removeQueries({ queryKey: teamHubIdentityQueryKey });
    });

    act(() => {
      seedTestAuth(queryClient, runtime, "acc-b", "sess-b");
    });
    expect(await screen.findByText("WeakRef Idea")).toBeVisible();
    const secondRefs = captureAuthQueryWeakRefs();
    act(() => {
      queryClient.clear();
    });
    view.unmount();

    const flushGcPasses = async (remaining: number): Promise<void> => {
      if (remaining <= 0) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
      runGc();
      await flushGcPasses(remaining - 1);
    };
    await flushGcPasses(6);

    expect(sessionRef.deref()).toBeUndefined();
    expect(identityRef.deref()).toBeUndefined();
    expect(secondRefs.sessionRef.deref()).toBeUndefined();
    expect(secondRefs.identityRef.deref()).toBeUndefined();
    expect(queryClient.getQueryCache()).toBeDefined();
  });

  it("R6 P3-2: fresher Paused summary (active 1, achieved 0) wins over older Active summary (achieved 2) when Completed and All caches are absent", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    let resolveArchived!: (res: PersonalGoalListResponse) => void;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-pulse/goals",
      async (req): Promise<PersonalGoalListResponse> => {
        const status = req.query.get("status") ?? "all";
        if (status === "active") {
          return {
            items: [
              makeGoal(tenantId, {
                id: "goal_active_stale",
                status: "active",
                title: "Active Goal Stale Summary",
              }),
            ],
            recommendations: [],
            summary: {
              achieved: 2,
              active: 1,
              locked_contracts: 0,
              total_checkpoints: 3,
              verified_checkpoints: 2,
            },
          };
        }
        if (status === "paused") {
          return {
            items: [],
            recommendations: [],
            summary: {
              achieved: 0,
              active: 1,
              locked_contracts: 0,
              total_checkpoints: 1,
              verified_checkpoints: 0,
            },
          };
        }
        if (status === "archived") {
          return await new Promise<PersonalGoalListResponse>((resolve) => {
            resolveArchived = resolve;
          });
        }
        return {
          items: [],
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

    const view = renderStrictRoute(runtime, `/t/${tenantId}/goals`);
    expect(
      await screen.findByRole("tab", { name: /^In progress \(1\)$/i }),
    ).toBeVisible();
    expect(
      screen.getByRole("tab", { name: /^Completed \(2\)$/i }),
    ).toBeVisible();

    await new Promise((resolve) => setTimeout(resolve, 15));

    fireEvent.click(screen.getByRole("tab", { name: /^Paused$/i }));
    await waitFor(() => {
      expect(
        screen.queryByRole("tab", { name: /^Completed \(2\)$/i }),
      ).toBeNull();
      expect(screen.getByRole("tab", { name: /^Completed$/i })).toBeVisible();
      expect(
        screen.getByRole("tab", { name: /^In progress \(1\)$/i }),
      ).toBeVisible();
    });

    fireEvent.click(screen.getByRole("tab", { name: /^Archived$/i }));
    await waitFor(() => expect(resolveArchived).toBeDefined());
    expect(
      screen.queryByRole("tab", { name: /^Completed \(2\)$/i }),
    ).toBeNull();
    expect(screen.getByRole("tab", { name: /^Completed$/i })).toBeVisible();
    expect(
      screen.getByRole("tab", { name: /^In progress \(1\)$/i }),
    ).toBeVisible();

    await act(async () => {
      resolveArchived({
        items: [],
        recommendations: [],
        summary: {
          achieved: 0,
          active: 1,
          locked_contracts: 0,
          total_checkpoints: 1,
          verified_checkpoints: 0,
        },
      });
      await Promise.resolve();
    });
    expect(
      screen.queryByRole("tab", { name: /^Completed \(2\)$/i }),
    ).toBeNull();
    expect(screen.getByRole("tab", { name: /^Completed$/i })).toBeVisible();
    view.unmount();
  });
});
