// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useLogout } from "@/features/auth/use-logout";
import { teamHubIdentityQueryKey } from "@/features/rooms/room-queries";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubScheduledRoutine } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { deleteRoomRoutine } from "./routine-mutations";
import { RoutineProvisioningNoticeBoundary } from "./routine-provisioning-boundary";
import { RoutineProvisioningNoticeHost } from "./routine-provisioning-notice";
import {
  clearRoutineProvisioningNotices,
  getRoutineProvisioningNoticesSnapshot,
  recordRoutineProvisioningNotice,
  setRoutineProvisioningScope,
} from "./routine-provisioning-store";

function makeRoutine(
  overrides: Partial<TeamHubScheduledRoutine> = {},
): TeamHubScheduledRoutine {
  return {
    id: "rt_1",
    room_id: "room_1",
    created_by_actor_id: "actor_human_1",
    mention_actor_id: "actor_agent_1",
    name: "Deploy watcher",
    instruction: "Watch deploys",
    cadence: { kind: "daily", timezone: "UTC", hour: 9, minute: 0 },
    enabled: true,
    revision: 1,
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
    ...overrides,
  };
}

describe("RoutineProvisioningStore [R3-04 & R3-05]", () => {
  beforeEach(() => {
    clearRoutineProvisioningNotices();
  });
  afterEach(() => {
    clearRoutineProvisioningNotices();
    vi.restoreAllMocks();
  });

  it("[R3-04] preserves unresolved targets across absent-provisioning renames, retains >5 routines without eviction, and clears only on explicit resolution, dismissal, or deletion", async () => {
    const scope = { accountId: "acc_1", tenantId: "ten_1" };
    setRoutineProvisioningScope(scope);

    // 1. Save routine 1 with 4 unresolved non-success targets.
    recordRoutineProvisioningNotice(
      makeRoutine({
        id: "rt_multi",
        name: "Multi-target sync",
        webhook_provisioning: [
          {
            provider: "github",
            target: "oldwinter/alpha",
            status: "manual_required",
            hint: "Need repo hook scope",
          },
          {
            provider: "linear",
            target: "OPS",
            status: "air_gapped_blocked",
            hint: "Flight mode active",
          },
          {
            provider: "github",
            target: "oldwinter/gamma",
            status: "manual_required",
            hint: "403 Forbidden",
          },
          {
            provider: "github",
            target: "oldwinter/delta",
            status: "air_gapped_blocked",
            hint: "Offline blocked",
          },
        ],
      }),
      scope,
    );
    expect(getRoutineProvisioningNoticesSnapshot()).toHaveLength(1);
    expect(getRoutineProvisioningNoticesSnapshot()[0]!.items).toHaveLength(4);

    // 2. Rename PATCH response omits `webhook_provisioning` -> MUST NOT drop any unresolved item.
    const renameResult = recordRoutineProvisioningNotice(
      makeRoutine({
        id: "rt_multi",
        name: "Multi-target sync v2",
        revision: 2,
      }),
      scope,
    );
    expect(renameResult).toBeNull();
    expect(getRoutineProvisioningNoticesSnapshot()).toHaveLength(1);
    expect(getRoutineProvisioningNoticesSnapshot()[0]!.routineName).toBe(
      "Multi-target sync v2",
    );
    expect(getRoutineProvisioningNoticesSnapshot()[0]!.items).toHaveLength(4);

    // 3. Five additional routines fail (6 total) -> NO routine overwrites or silently evicts older alerts.
    for (let i = 2; i <= 6; i += 1) {
      recordRoutineProvisioningNotice(
        makeRoutine({
          id: `rt_${i}`,
          name: `Watcher ${i}`,
          webhook_provisioning: [
            {
              provider: "github",
              target: `oldwinter/repo-${i}`,
              status: "manual_required",
              hint: `Manual setup ${i}`,
            },
          ],
        }),
        scope,
      );
    }
    expect(getRoutineProvisioningNoticesSnapshot()).toHaveLength(6);
    expect(
      getRoutineProvisioningNoticesSnapshot().map((n) => n.routineId),
    ).toEqual(["rt_multi", "rt_2", "rt_3", "rt_4", "rt_5", "rt_6"]);

    // 4. Explicit per-target resolution removes ONLY resolved targets on rt_multi.
    recordRoutineProvisioningNotice(
      makeRoutine({
        id: "rt_multi",
        name: "Multi-target sync v2",
        revision: 3,
        webhook_provisioning: [
          {
            provider: "github",
            target: "oldwinter/alpha",
            status: "active",
            hint: "Auto-connected",
          },
          {
            provider: "linear",
            target: "OPS",
            status: "reused",
            hint: "Reused",
          },
        ],
      }),
      scope,
    );
    const rtMultiAfterPartial = getRoutineProvisioningNoticesSnapshot().find(
      (n) => n.routineId === "rt_multi",
    );
    expect(rtMultiAfterPartial?.items.map((item) => item.target)).toEqual([
      "oldwinter/gamma",
      "oldwinter/delta",
    ]);

    // 5. Resolving remaining targets clears rt_multi cleanly while keeping rt_2..rt_6.
    recordRoutineProvisioningNotice(
      makeRoutine({
        id: "rt_multi",
        name: "Multi-target sync v2",
        revision: 4,
        webhook_provisioning: [
          {
            provider: "github",
            target: "oldwinter/gamma",
            status: "active",
            hint: "Connected",
          },
          {
            provider: "github",
            target: "oldwinter/delta",
            status: "reused",
            hint: "Connected",
          },
        ],
      }),
      scope,
    );
    expect(
      getRoutineProvisioningNoticesSnapshot().map((n) => n.routineId),
    ).toEqual(["rt_2", "rt_3", "rt_4", "rt_5", "rt_6"]);

    // 6. Deleting rt_2 removes rt_2's notice while leaving rt_3..rt_6 intact.
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "DELETE",
      "/v0/routines/{routineId}",
      () => new Response(null, { status: 204 }),
    );
    await deleteRoomRoutine(runtime.client, { id: "rt_2", revision: 1 });
    expect(
      getRoutineProvisioningNoticesSnapshot().map((n) => n.routineId),
    ).toEqual(["rt_3", "rt_4", "rt_5", "rt_6"]);
  });

  it("[R3-05] clears open notices immediately on logout, hides host on /login, prevents leakage across subsequent sign-in, and ignores late writes from previous identity", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "POST",
      "/v0/auth/logout",
      () => new Response(null, { status: 204 }),
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const accountA = runtime.seed.identity.account.id;
    const tenantA = "tenant-a";
    const accountB = "account-second-user";
    const tenantB = "tenant-b";
    queryClient.setQueryData(teamHubIdentityQueryKey, runtime.seed.identity);

    function AuthenticatedWorkspace({
      accountId,
      tenantId,
    }: {
      readonly accountId: string;
      readonly tenantId: string;
    }) {
      const logout = useLogout();
      return (
        <div>
          <span>Workspace {accountId}</span>
          <button onClick={() => logout.mutate()} type="button">
            Log out
          </button>
          <RoutineProvisioningNoticeBoundary
            accountId={accountId}
            tenantId={tenantId}
          />
        </div>
      );
    }

    const app = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/tenant-a/rooms/room-1"]}>
            <Routes>
              <Route
                element={
                  <AuthenticatedWorkspace
                    accountId={accountA}
                    tenantId={tenantA}
                  />
                }
                path="/t/tenant-a/*"
              />
              <Route element={<div>Login Screen</div>} path="/login" />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Record an open unresolved notice while Account A is authenticated.
    act(() => {
      recordRoutineProvisioningNotice(
        makeRoutine({
          id: "rt_secret_a",
          name: "Account A Secret Deploy",
          webhook_provisioning: [
            {
              provider: "github",
              target: "org-a/private-repo",
              status: "manual_required",
              hint: "Account A private webhook hint",
            },
          ],
        }),
        { accountId: accountA, tenantId: tenantA },
      );
    });

    expect(
      await screen.findByTestId("routine-provisioning-notice"),
    ).toHaveTextContent("Account A Secret Deploy");
    expect(screen.getByTestId("routine-provisioning-notice")).toHaveTextContent(
      "org-a/private-repo",
    );

    // Trigger logout -> notice MUST clear immediately and NEVER appear on /login.
    fireEvent.click(screen.getByRole("button", { name: "Log out" }));
    expect(await screen.findByText("Login Screen")).toBeInTheDocument();
    await waitFor(() =>
      expect(getRoutineProvisioningNoticesSnapshot()).toHaveLength(0),
    );
    expect(screen.queryByTestId("routine-provisioning-notice")).toBeNull();
    expect(document.body.textContent).not.toContain("Account A Secret Deploy");

    // Late write from Account A while signed out MUST be ignored.
    act(() => {
      recordRoutineProvisioningNotice(
        makeRoutine({
          id: "rt_late_a_signed_out",
          name: "Late Account A Save",
          webhook_provisioning: [
            {
              provider: "github",
              target: "org-a/late-repo",
              status: "air_gapped_blocked",
              hint: "Late hint",
            },
          ],
        }),
        { accountId: accountA, tenantId: tenantA },
      );
    });
    expect(getRoutineProvisioningNoticesSnapshot()).toHaveLength(0);

    // Subsequent sign-in as Account B in the SAME application instance.
    app.rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RoutineProvisioningNoticeHost
            accountId={accountB}
            tenantId={tenantB}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    expect(screen.queryByTestId("routine-provisioning-notice")).toBeNull();

    // Late write from Account A after Account B signed in MUST be ignored.
    act(() => {
      recordRoutineProvisioningNotice(
        makeRoutine({
          id: "rt_late_a_after_b",
          name: "Late Account A After B",
          webhook_provisioning: [
            {
              provider: "github",
              target: "org-a/leaked-repo",
              status: "manual_required",
              hint: "Must not leak to Account B",
            },
          ],
        }),
        { accountId: accountA, tenantId: tenantA },
      );
    });
    expect(getRoutineProvisioningNoticesSnapshot()).toHaveLength(0);
    expect(screen.queryByTestId("routine-provisioning-notice")).toBeNull();

    // Account B's own notice renders cleanly, then clears on tenant switch.
    act(() => {
      recordRoutineProvisioningNotice(
        makeRoutine({
          id: "rt_b_own",
          name: "Account B Watcher",
          webhook_provisioning: [
            {
              provider: "linear",
              target: "ENG",
              status: "manual_required",
              hint: "Account B hint",
            },
          ],
        }),
        { accountId: accountB, tenantId: tenantB },
      );
    });
    expect(
      await screen.findByTestId("routine-provisioning-notice"),
    ).toHaveTextContent("Account B Watcher");

    // Switching tenant for Account B immediately clears tenant-b notices.
    app.rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RoutineProvisioningNoticeHost
            accountId={accountB}
            tenantId="tenant-c"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    expect(screen.queryByTestId("routine-provisioning-notice")).toBeNull();
    expect(getRoutineProvisioningNoticesSnapshot()).toHaveLength(0);

    // Unauthenticated host without account/tenant renders nothing.
    app.rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RoutineProvisioningNoticeHost />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    expect(screen.queryByTestId("routine-provisioning-notice")).toBeNull();
  });
});
