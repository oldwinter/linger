// @vitest-environment jsdom
import { createHash } from "node:crypto";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { useLayoutEffect, useState } from "react";
import { flushSync } from "react-dom";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearToasts, ToastViewport } from "@/components/ui/toast";
import {
  getToastsSnapshot,
  type ToastRecord,
} from "@/components/ui/toast-store";
import { AirgapProvider } from "@/features/airgap/airgap-context";
import { useLogout } from "@/features/auth/use-logout";
import { teamHubIdentityQueryKey } from "@/features/rooms/room-queries";
import { teamHubAuthenticationSignals } from "@/features/teamhub/teamhub-authentication";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubActorRef,
  TeamHubRoutine,
  TeamHubScheduledRoutine,
} from "@/features/teamhub/teamhub-types";
import { translate } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import {
  installRoutineComputer,
  submitWhenReady,
} from "./routine-preflight-test-runtime";

import RoutineDialogContent from "./routine-dialog-content";
import {
  buildWebhookProvisioningToast,
  collectNonSuccessProvisioningItems,
  sanitizeProvisioningHint,
} from "./routine-dialog-helpers";
import { deleteRoomRoutine } from "./routine-mutations";
import { RoutineProvisioningNoticeBoundary } from "./routine-provisioning-boundary";
import { RoutineProvisioningNoticeHost } from "./routine-provisioning-notice";
import {
  type ActiveRoutineProvisioningScope,
  captureRoutineProvisioningScope,
  clearRoutineProvisioningNotices,
  deriveProvisioningTargetKey,
  getRoutineProvisioningNoticesSnapshot,
  isActiveRoutineProvisioningScope,
  recordRoutineProvisioningNotice,
  setRoutineProvisioningScope,
  showScopedRoutineProvisioningToast,
} from "./routine-provisioning-store";

const TEST_AGENT: TeamHubActorRef = {
  id: "actor_agent_1",
  tenant_id: "tenant-a",
  kind: "agent",
  display_name: "OpsAgent",
};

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

describe("RoutineProvisioningStore [R3-04, R3-05, R4-01..R4-04]", () => {
  beforeEach(() => {
    clearToasts();
    clearRoutineProvisioningNotices();
  });
  afterEach(() => {
    clearToasts();
    clearRoutineProvisioningNotices();
    vi.restoreAllMocks();
  });

  it("ignores malformed provisioning rows and normalizes statuses for both notices and toasts", () => {
    const scope = setRoutineProvisioningScope({
      accountId: "account",
      tenantId: "tenant",
    });
    const malformed = makeRoutine({
      name: undefined,
      webhook_provisioning: [null, false, "bad"] as never,
    });
    expect(recordRoutineProvisioningNotice(malformed, scope)).toBeNull();
    expect(collectNonSuccessProvisioningItems(malformed)).toEqual([]);
    expect(buildWebhookProvisioningToast(malformed, translate)).toBeNull();
    const entry = {
      provider: "github",
      target: "org/repo",
      status: "failed",
      hint: "Authorization: Basic dXNlcjpwYXNz failed",
    };
    const failed = makeRoutine({
      name: undefined,
      webhook_provisioning: [null, entry] as never,
    });
    const notice = recordRoutineProvisioningNotice(
      failed,
      scope,
      sanitizeProvisioningHint,
    );
    expect(notice?.items).toEqual(collectNonSuccessProvisioningItems(failed));
    expect(notice?.items[0]?.hint).toBe("Authorization: [redacted] failed");
    expect(
      buildWebhookProvisioningToast(failed, translate)?.message,
    ).not.toContain("dXNlcjpwYXNz");
    for (const status of [" ACTIVE ", "ReUsEd"]) {
      const success = makeRoutine({
        webhook_provisioning: [null, { ...entry, status }] as never,
      });
      expect(recordRoutineProvisioningNotice(success, scope)).toBeNull();
      expect(getRoutineProvisioningNoticesSnapshot()).toEqual([]);
      expect(collectNonSuccessProvisioningItems(success)).toEqual([]);
      expect(buildWebhookProvisioningToast(success, translate)?.tone).toBe(
        "neutral",
      );
    }
  });

  it("redacts repeated Basic credentials without hiding normal prose", () => {
    expect(
      sanitizeProvisioningHint(
        "Basic dXNlcjpzZWNyZXRwYXNz, BASIC dTpw and basic settings",
      ),
    ).toBe("[redacted], [redacted] and basic settings");
  });

  it("[R3-04] preserves unresolved targets across absent-provisioning renames, retains >5 routines without eviction, and clears only on explicit resolution, dismissal, or deletion", async () => {
    const scope = setRoutineProvisioningScope({
      accountId: "acc_1",
      tenantId: "ten_1",
    })!;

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

  it("[R4-01] derives collision-free opaque SHA-256 keys before redaction so org/wh_frontend and org/wh_backend2 never overwrite or mis-resolve each other", async () => {
    // Verify the production sanitizer actually collapses both distinct repo names to the same display text.
    expect(sanitizeProvisioningHint("org/wh_frontend")).toBe("org/[redacted]");
    expect(sanitizeProvisioningHint("org/wh_backend2")).toBe("org/[redacted]");

    // Verify our pure-TS SHA-256 matches Node crypto SHA-256 verbatim and never embeds raw target text.
    const expectedFrontendKey = createHash("sha256")
      .update("6:github\u000015:org/wh_frontend", "utf8")
      .digest("hex");
    const frontendKey = deriveProvisioningTargetKey(
      "GitHub",
      "ORG/wh_frontend",
    );
    const backendKey = deriveProvisioningTargetKey("github", "org/wh_backend2");
    expect(frontendKey).toBe(expectedFrontendKey);
    expect(frontendKey).toMatch(/^[0-9a-f]{64}$/);
    expect(backendKey).toMatch(/^[0-9a-f]{64}$/);
    expect(frontendKey).not.toBe(backendKey);
    expect(frontendKey).not.toContain("wh_frontend");
    expect(backendKey).not.toContain("wh_backend2");

    const accountId = "acc_r401";
    const tenantId = "ten_r401";
    render(
      <RoutineProvisioningNoticeHost
        accountId={accountId}
        tenantId={tenantId}
      />,
    );
    const scope = captureRoutineProvisioningScope({ accountId, tenantId })!;

    // Both colliding targets fail on the same routine -> BOTH must be retained independently.
    act(() => {
      recordRoutineProvisioningNotice(
        makeRoutine({
          id: "rt_collide",
          name: "Colliding repos watcher",
          webhook_provisioning: [
            {
              provider: "github",
              target: "org/wh_frontend",
              status: "manual_required",
              hint: "Frontend repo needs manual webhook",
            },
            {
              provider: "github",
              target: "org/wh_backend2",
              status: "air_gapped_blocked",
              hint: "Backend2 repo blocked while offline",
            },
          ],
        }),
        scope,
        sanitizeProvisioningHint,
      );
    });

    const snapshotBoth = getRoutineProvisioningNoticesSnapshot();
    expect(snapshotBoth).toHaveLength(1);
    expect(snapshotBoth[0]!.items).toHaveLength(2);
    expect(snapshotBoth[0]!.items.map((item) => item.target)).toEqual([
      "org/[redacted]",
      "org/[redacted]",
    ]);
    expect(snapshotBoth[0]!.items.map((item) => item.targetKey)).toEqual([
      frontendKey,
      backendKey,
    ]);

    // Rendered DOM shows both sanitized alerts and NEVER exposes opaque targetKey or raw names.
    const notice = await screen.findByTestId("routine-provisioning-notice");
    expect(notice).toHaveTextContent("Frontend repo needs manual webhook");
    expect(notice).toHaveTextContent("Backend2 repo blocked while offline");
    expect(notice.innerHTML).not.toContain(frontendKey);
    expect(notice.innerHTML).not.toContain(backendKey);
    expect(notice.innerHTML).not.toContain("wh_frontend");
    expect(notice.innerHTML).not.toContain("wh_backend2");

    // Resolving ONLY org/wh_frontend must keep org/wh_backend2 intact.
    act(() => {
      recordRoutineProvisioningNotice(
        makeRoutine({
          id: "rt_collide",
          name: "Colliding repos watcher",
          revision: 2,
          webhook_provisioning: [
            {
              provider: "github",
              target: "org/wh_frontend",
              status: "active",
              hint: "Auto-connected",
            },
          ],
        }),
        scope,
        sanitizeProvisioningHint,
      );
    });

    const snapshotAfterOneResolved = getRoutineProvisioningNoticesSnapshot();
    expect(snapshotAfterOneResolved).toHaveLength(1);
    expect(snapshotAfterOneResolved[0]!.items).toHaveLength(1);
    expect(snapshotAfterOneResolved[0]!.items[0]).toEqual({
      targetKey: backendKey,
      provider: "github",
      target: "org/[redacted]",
      status: "air_gapped_blocked",
      hint: "Backend2 repo blocked while offline",
    });
    expect(notice).not.toHaveTextContent("Frontend repo needs manual webhook");
    expect(notice).toHaveTextContent("Backend2 repo blocked while offline");

    // Resolving org/wh_backend2 removes the notice completely.
    act(() => {
      recordRoutineProvisioningNotice(
        makeRoutine({
          id: "rt_collide",
          name: "Colliding repos watcher",
          revision: 3,
          webhook_provisioning: [
            {
              provider: "github",
              target: "org/wh_backend2",
              status: "reused",
              hint: "Reused",
            },
          ],
        }),
        scope,
        sanitizeProvisioningHint,
      );
    });
    expect(getRoutineProvisioningNoticesSnapshot()).toHaveLength(0);
    expect(screen.queryByTestId("routine-provisioning-notice")).toBeNull();
  });

  it("[R4-02] immediately dismisses multi-target provisioning success toasts in the real global ToastViewport on tenant switch and logout before the 4s timer fires", async () => {
    const runtime = createTestTeamHubRuntime();
    installRoutineComputer(runtime, TEST_AGENT.id);
    runtime.server.on(
      "POST",
      "/v0/auth/logout",
      () => new Response(null, { status: 204 }),
    );
    runtime.server.on("PATCH", "/v0/routines/{routineId}", ({ body }) => ({
      ...makeRoutine({ id: "rt_toast_multi", name: "Secret multi-target" }),
      ...(body as Partial<TeamHubRoutine>),
      revision: 2,
      webhook_provisioning: [
        {
          provider: "github",
          target: "org-secret/alpha-private",
          status: "active",
          hint: "Auto-connected",
        },
        {
          provider: "linear",
          target: "FINANCE-PRIVATE",
          status: "reused",
          hint: "Reused",
        },
      ],
    }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const accountId = runtime.seed.identity.account.id;
    queryClient.setQueryData(teamHubIdentityQueryKey, runtime.seed.identity);

    const baseline = makeRoutine({
      id: "rt_toast_multi",
      name: "Secret multi-target",
      revision: 1,
    });

    let switchTenant!: (nextTenantId: string) => void;
    let tenantAScope: ActiveRoutineProvisioningScope | null = null;
    const layoutObservations: Array<{
      readonly tenantId: string;
      readonly toasts: readonly ToastRecord[];
      readonly tenantAScopeActive: boolean;
    }> = [];

    function TenantFirstPaintProbe({
      activeTenantId,
    }: {
      readonly activeTenantId: string;
    }) {
      useLayoutEffect(() => {
        layoutObservations.push({
          tenantId: activeTenantId,
          toasts: [...getToastsSnapshot()],
          tenantAScopeActive: isActiveRoutineProvisioningScope(tenantAScope),
        });
      }, [activeTenantId]);
      return null;
    }

    function TenantWorkspace({
      activeTenantId,
    }: {
      readonly activeTenantId: string;
    }) {
      const logout = useLogout();
      return (
        <div>
          <button onClick={() => logout.mutate()} type="button">
            Log out
          </button>
          <RoutineDialogContent
            accountId={accountId}
            client={runtime.client}
            mentionActorId={TEST_AGENT.id}
            mentionOptions={[TEST_AGENT]}
            onClose={vi.fn()}
            onSaved={vi.fn().mockResolvedValue(undefined)}
            roomId="room_1"
            routine={baseline}
            tenantId={activeTenantId}
          />
          <RoutineProvisioningNoticeBoundary
            accountId={accountId}
            key={`${accountId}:${activeTenantId}`}
            tenantId={activeTenantId}
          />
          <TenantFirstPaintProbe activeTenantId={activeTenantId} />
        </div>
      );
    }

    function TenantSwitchHarness() {
      const [activeTenantId, setActiveTenantId] = useState("tenant-a");
      useLayoutEffect(() => {
        switchTenant = setActiveTenantId;
      }, []);
      return <TenantWorkspace activeTenantId={activeTenantId} />;
    }

    const view = render(
      <QueryClientProvider client={queryClient}>
        <AirgapProvider initialState={{ available: true, enabled: false }}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter initialEntries={["/t/tenant-a/rooms/room-1"]}>
              <Routes>
                <Route element={<TenantSwitchHarness />} path="/t/tenant-a/*" />
                <Route element={<div>Login Screen</div>} path="/login" />
              </Routes>
            </MemoryRouter>
            <ToastViewport />
          </TeamHubRuntimeProvider>
        </AirgapProvider>
      </QueryClientProvider>,
    );

    tenantAScope = captureRoutineProvisioningScope({
      accountId,
      tenantId: "tenant-a",
    });
    expect(tenantAScope).not.toBeNull();
    expect(isActiveRoutineProvisioningScope(tenantAScope)).toBe(true);

    // 1. Trigger a save that returns two successful targets with private names.
    const dialog = screen.getByRole("dialog", { name: "Edit automation" });
    fireEvent.change(within(dialog).getByLabelText("Name (optional)"), {
      target: { value: "Secret multi-target v2" },
    });
    await submitWhenReady(within(dialog).getByRole("button", { name: "Save" }));

    const toastEl = await screen.findByRole("status");
    expect(toastEl).toHaveTextContent("org-secret/alpha-private");
    expect(toastEl).toHaveTextContent("FINANCE-PRIVATE");
    expect(getToastsSnapshot()).toHaveLength(1);
    expect(getToastsSnapshot()[0]!.message).toContain(
      "org-secret/alpha-private",
    );
    // Even if hovered/paused so the 4s auto-dismiss timer will not fire, scope change MUST dismiss it.
    fireEvent.mouseEnter(toastEl);

    // 2. Switch tenant synchronously before 4s timer elapses -> tenant-a toast MUST be dismissed
    // and tenant-a scopeToken MUST be invalidated before tenant-b's first paint (first layout effect),
    // and real ToastViewport DOM MUST clear synchronously without waiting for passive effects or 4s timer.
    act(() => {
      flushSync(() => {
        switchTenant("tenant-b");
      });
      const firstTenantBLayout = layoutObservations.find(
        (observation) => observation.tenantId === "tenant-b",
      );
      expect(firstTenantBLayout).toEqual({
        tenantId: "tenant-b",
        toasts: [],
        tenantAScopeActive: false,
      });
      expect(getToastsSnapshot()).toHaveLength(0);
      expect(screen.queryByRole("status")).toBeNull();
      expect(document.body.textContent).not.toContain(
        "org-secret/alpha-private",
      );
      expect(document.body.textContent).not.toContain("FINANCE-PRIVATE");
    });

    expect(isActiveRoutineProvisioningScope(tenantAScope)).toBe(false);
    expect(
      showScopedRoutineProvisioningToast(
        { message: "Stale tenant-a toast", tone: "neutral" },
        tenantAScope,
      ),
    ).toBeNull();
    expect(getToastsSnapshot()).toHaveLength(0);
    expect(screen.queryByRole("status")).toBeNull();

    // 3. Emit another multi-target success toast under tenant-b, then trigger real logout -> MUST vanish immediately.
    const tenantBScope = captureRoutineProvisioningScope({
      accountId,
      tenantId: "tenant-b",
    })!;
    act(() => {
      showScopedRoutineProvisioningToast(
        {
          message:
            "GitHub (org-secret/beta-private): Auto-connected; Linear (LEGAL-PRIVATE): Auto-connected",
          tone: "neutral",
        },
        tenantBScope,
      );
    });
    const logoutToastEl = await screen.findByRole("status");
    expect(logoutToastEl).toHaveTextContent("org-secret/beta-private");
    expect(logoutToastEl).toHaveTextContent("LEGAL-PRIVATE");
    fireEvent.mouseEnter(logoutToastEl);

    const logoutBroadcast = vi.spyOn(teamHubAuthenticationSignals, "broadcast");
    fireEvent.click(screen.getByRole("button", { name: "Log out" }));
    expect(await screen.findByText("Login Screen")).toBeInTheDocument();
    await waitFor(() => expect(getToastsSnapshot()).toHaveLength(0));
    await waitFor(() => expect(logoutBroadcast).toHaveBeenCalledOnce());
    expect(screen.queryByRole("status")).toBeNull();
    expect(document.body.textContent).not.toContain("org-secret/beta-private");
    expect(document.body.textContent).not.toContain("LEGAL-PRIVATE");

    // 4. Stale scopeToken cannot emit any new toast after logout.
    act(() => {
      const id = showScopedRoutineProvisioningToast(
        { message: "Should never appear", tone: "neutral" },
        tenantBScope,
      );
      expect(id).toBeNull();
    });
    expect(getToastsSnapshot()).toHaveLength(0);

    // 5. Standalone RoutineProvisioningNoticeHost (default syncScope=true) enforces
    // the same pre-paint useLayoutEffect toast dismissal and scopeToken invalidation.
    view.unmount();
    let switchStandaloneTenant!: (nextTenantId: string) => void;
    let standaloneTenantAScope: ActiveRoutineProvisioningScope | null = null;
    const standaloneLayoutObservations: Array<{
      readonly tenantId: string;
      readonly toasts: readonly ToastRecord[];
      readonly tenantAScopeActive: boolean;
    }> = [];

    function StandaloneFirstPaintProbe({
      activeTenantId,
    }: {
      readonly activeTenantId: string;
    }) {
      useLayoutEffect(() => {
        standaloneLayoutObservations.push({
          tenantId: activeTenantId,
          toasts: [...getToastsSnapshot()],
          tenantAScopeActive: isActiveRoutineProvisioningScope(
            standaloneTenantAScope,
          ),
        });
      }, [activeTenantId]);
      return null;
    }

    function StandaloneHostHarness() {
      const [activeTenantId, setActiveTenantId] = useState("tenant-x");
      useLayoutEffect(() => {
        switchStandaloneTenant = setActiveTenantId;
      }, []);
      return (
        <>
          <RoutineProvisioningNoticeHost
            accountId={accountId}
            key={`standalone:${accountId}:${activeTenantId}`}
            tenantId={activeTenantId}
          />
          <StandaloneFirstPaintProbe activeTenantId={activeTenantId} />
          <ToastViewport />
        </>
      );
    }

    render(<StandaloneHostHarness />);
    standaloneTenantAScope = captureRoutineProvisioningScope({
      accountId,
      tenantId: "tenant-x",
    });
    expect(standaloneTenantAScope).not.toBeNull();

    act(() => {
      showScopedRoutineProvisioningToast(
        {
          message: "GitHub (org-secret/standalone-private): Auto-connected",
          tone: "neutral",
        },
        standaloneTenantAScope,
      );
    });
    const standaloneToastEl = await screen.findByRole("status");
    expect(standaloneToastEl).toHaveTextContent(
      "org-secret/standalone-private",
    );
    fireEvent.mouseEnter(standaloneToastEl);

    act(() => {
      flushSync(() => {
        switchStandaloneTenant("tenant-y");
      });
      const firstTenantYLayout = standaloneLayoutObservations.find(
        (observation) => observation.tenantId === "tenant-y",
      );
      expect(firstTenantYLayout).toEqual({
        tenantId: "tenant-y",
        toasts: [],
        tenantAScopeActive: false,
      });
      expect(getToastsSnapshot()).toHaveLength(0);
      expect(screen.queryByRole("status")).toBeNull();
      expect(document.body.textContent).not.toContain(
        "org-secret/standalone-private",
      );
    });
  });

  it("[R4-03] monotonic scopeToken rejects delayed save and delete completions after A -> B -> A and logout -> same-account re-login", async () => {
    const runtime = createTestTeamHubRuntime();
    installRoutineComputer(runtime, TEST_AGENT.id);
    let resolveDelayedDelete1!: () => void;
    let resolveDelayedDelete2!: () => void;
    let deleteCount = 0;
    runtime.server.on("DELETE", "/v0/routines/{routineId}", () => {
      deleteCount += 1;
      const callIndex = deleteCount;
      return new Promise<Response>((resolve) => {
        const done = () => resolve(new Response(null, { status: 204 }));
        if (callIndex === 1) resolveDelayedDelete1 = done;
        else resolveDelayedDelete2 = done;
      });
    });

    // --- Path 1: A -> B -> A ---
    const scopeA1 = setRoutineProvisioningScope({
      accountId: "acc_a",
      tenantId: "ten_a",
    })!;
    // Start a delayed delete in A1 before switching away.
    const delayedDeleteA1 = deleteRoomRoutine(runtime.client, {
      id: "rt_shared",
      revision: 1,
    });

    // Switch to B, then return to the SAME (acc_a, ten_a).
    const scopeB = setRoutineProvisioningScope({
      accountId: "acc_b",
      tenantId: "ten_b",
    })!;
    const scopeA2 = setRoutineProvisioningScope({
      accountId: "acc_a",
      tenantId: "ten_a",
    })!;
    expect(scopeB.scopeToken).toBeGreaterThan(scopeA1.scopeToken);
    expect(scopeA2.scopeToken).toBeGreaterThan(scopeB.scopeToken);

    // Delayed failure save from A1 settles after returning to A -> MUST NOT resurrect a notice.
    expect(
      recordRoutineProvisioningNotice(
        makeRoutine({
          id: "rt_stale_resurrect",
          name: "Stale A1 failure",
          webhook_provisioning: [
            {
              provider: "github",
              target: "org/stale-a1",
              status: "manual_required",
              hint: "Stale failure from A1",
            },
          ],
        }),
        scopeA1,
        sanitizeProvisioningHint,
      ),
    ).toBeNull();
    expect(getRoutineProvisioningNoticesSnapshot()).toHaveLength(0);

    // Record a legitimate new alert in A2 for rt_shared.
    recordRoutineProvisioningNotice(
      makeRoutine({
        id: "rt_shared",
        name: "Fresh A2 failure",
        webhook_provisioning: [
          {
            provider: "github",
            target: "org/fresh-a2",
            status: "manual_required",
            hint: "Fresh A2 failure",
          },
        ],
      }),
      scopeA2,
      sanitizeProvisioningHint,
    );
    expect(getRoutineProvisioningNoticesSnapshot()).toHaveLength(1);

    // Delayed success save from A1 for the same target MUST NOT clear A2's failure or emit a toast.
    expect(
      recordRoutineProvisioningNotice(
        makeRoutine({
          id: "rt_shared",
          name: "Old A1 success",
          webhook_provisioning: [
            {
              provider: "github",
              target: "org/fresh-a2",
              status: "active",
              hint: "Old A1 active",
            },
          ],
        }),
        scopeA1,
        sanitizeProvisioningHint,
      ),
    ).toBeNull();
    expect(
      showScopedRoutineProvisioningToast(
        { message: "Stale A1 success toast", tone: "neutral" },
        scopeA1,
      ),
    ).toBeNull();
    expect(getToastsSnapshot()).toHaveLength(0);
    expect(getRoutineProvisioningNoticesSnapshot()).toHaveLength(1);
    expect(getRoutineProvisioningNoticesSnapshot()[0]!.items[0]!.target).toBe(
      "org/fresh-a2",
    );

    // Delayed delete from A1 settles while A2 is active -> MUST NOT remove A2's notice for rt_shared!
    await waitFor(() => expect(resolveDelayedDelete1).toBeTypeOf("function"));
    resolveDelayedDelete1();
    await delayedDeleteA1;
    expect(getRoutineProvisioningNoticesSnapshot()).toHaveLength(1);
    expect(getRoutineProvisioningNoticesSnapshot()[0]!.routineId).toBe(
      "rt_shared",
    );

    // --- Path 2: Logout -> same-account re-login ---
    const delayedDeleteBeforeLogout = deleteRoomRoutine(runtime.client, {
      id: "rt_relogin",
      revision: 1,
    });
    await waitFor(() => expect(resolveDelayedDelete2).toBeTypeOf("function"));
    clearRoutineProvisioningNotices();
    const scopeA3 = setRoutineProvisioningScope({
      accountId: "acc_a",
      tenantId: "ten_a",
    })!;
    expect(scopeA3.scopeToken).toBeGreaterThan(scopeA2.scopeToken);

    // Fresh notice after same-account re-login.
    recordRoutineProvisioningNotice(
      makeRoutine({
        id: "rt_relogin",
        name: "Post-relogin failure",
        webhook_provisioning: [
          {
            provider: "linear",
            target: "OPS",
            status: "air_gapped_blocked",
            hint: "Fresh post-relogin notice",
          },
        ],
      }),
      scopeA3,
      sanitizeProvisioningHint,
    );
    expect(getRoutineProvisioningNoticesSnapshot()).toHaveLength(1);

    // Pre-logout save completion (with scopeA2) and pre-logout delete completion MUST both be ignored.
    expect(
      recordRoutineProvisioningNotice(
        makeRoutine({
          id: "rt_relogin",
          name: "Pre-logout save",
          webhook_provisioning: [
            {
              provider: "linear",
              target: "OPS",
              status: "active",
              hint: "Pre-logout active",
            },
          ],
        }),
        scopeA2,
        sanitizeProvisioningHint,
      ),
    ).toBeNull();
    expect(
      showScopedRoutineProvisioningToast(
        { message: "Pre-logout toast", tone: "neutral" },
        scopeA2,
      ),
    ).toBeNull();
    resolveDelayedDelete2();
    await delayedDeleteBeforeLogout;

    expect(getToastsSnapshot()).toHaveLength(0);
    expect(getRoutineProvisioningNoticesSnapshot()).toHaveLength(1);
    expect(getRoutineProvisioningNoticesSnapshot()[0]!.routineName).toBe(
      "Post-relogin failure",
    );

    // --- Path 3: End-to-end RoutineDialogContent delayed PATCH across tenant-a -> tenant-b -> tenant-a ---
    clearRoutineProvisioningNotices();
    clearToasts();
    let resolveDelayedPatch!: (value: TeamHubRoutine) => void;
    runtime.server.on(
      "PATCH",
      "/v0/routines/{routineId}",
      () =>
        new Promise<TeamHubRoutine>((resolve) => {
          resolveDelayedPatch = resolve;
        }),
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const accountId = runtime.seed.identity.account.id;
    queryClient.setQueryData(teamHubIdentityQueryKey, runtime.seed.identity);
    const dialogBaseline = makeRoutine({
      id: "rt_dialog_delayed",
      name: "Delayed Save Routine",
      revision: 1,
    });
    const onSaved = vi.fn().mockResolvedValue(undefined);
    const renderScopedDialog = (activeTenantId: string) => (
      <QueryClientProvider client={queryClient}>
        <AirgapProvider initialState={{ available: true, enabled: false }}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <RoutineDialogContent
              accountId={accountId}
              client={runtime.client}
              mentionActorId={TEST_AGENT.id}
              mentionOptions={[TEST_AGENT]}
              onClose={vi.fn()}
              onSaved={onSaved}
              roomId="room_1"
              routine={dialogBaseline}
              tenantId={activeTenantId}
            />
            <RoutineProvisioningNoticeBoundary
              accountId={accountId}
              tenantId={activeTenantId}
            />
            <ToastViewport />
          </TeamHubRuntimeProvider>
        </AirgapProvider>
      </QueryClientProvider>
    );

    const dialogView = render(renderScopedDialog("tenant-a"));
    const dialog = screen.getByRole("dialog", { name: "Edit automation" });
    fireEvent.change(within(dialog).getByLabelText("Name (optional)"), {
      target: { value: "Delayed Save Routine v2" },
    });
    await submitWhenReady(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(resolveDelayedPatch).toBeTypeOf("function"));

    // Leave tenant-a for tenant-b, then return to tenant-a before the PATCH responds.
    dialogView.rerender(renderScopedDialog("tenant-b"));
    dialogView.rerender(renderScopedDialog("tenant-a"));

    act(() => {
      resolveDelayedPatch({
        ...dialogBaseline,
        name: "Delayed Save Routine v2",
        revision: 2,
        webhook_provisioning: [
          {
            provider: "github",
            target: "org/stale-dialog-failure",
            status: "manual_required",
            hint: "Must be ignored after A -> B -> A",
          },
        ],
      });
    });
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(getRoutineProvisioningNoticesSnapshot()).toHaveLength(0);
    expect(getToastsSnapshot()).toHaveLength(0);
  });

  it("[R4-04] constrains fixed notice stack height with outer vertical scrolling and shrink-0 cards so oldest and newest alerts remain reachable", async () => {
    const accountId = "acc_scroll";
    const tenantId = "ten_scroll";
    render(
      <RoutineProvisioningNoticeHost
        accountId={accountId}
        tenantId={tenantId}
      />,
    );
    const scope = captureRoutineProvisioningScope({ accountId, tenantId })!;

    act(() => {
      for (let i = 1; i <= 5; i += 1) {
        recordRoutineProvisioningNotice(
          makeRoutine({
            id: `rt_stack_${i}`,
            name: `Stack Watcher ${i}`,
            webhook_provisioning: [
              {
                provider: "github",
                target: `org/service-${i}-a`,
                status: "manual_required",
                hint: `Setup hint ${i}a`,
              },
              {
                provider: "linear",
                target: `TEAM${i}`,
                status: "air_gapped_blocked",
                hint: `Setup hint ${i}b`,
              },
            ],
          }),
          scope,
          sanitizeProvisioningHint,
        );
      }
    });

    const host = await screen.findByTestId("routine-provisioning-notice-host");
    expect(host.className).toContain("max-h-[calc(100vh-2rem)]");
    expect(host.className).toContain("overflow-y-auto");
    expect(host.className).toContain("overscroll-contain");
    expect(host.className).toContain("pointer-events-auto");
    expect(host.className).not.toContain("pointer-events-none");

    const cards = within(host).getAllByTestId("routine-provisioning-notice");
    expect(cards).toHaveLength(5);
    for (const card of cards) {
      expect(card.className).toContain("shrink-0");
      const header = card.querySelector("header");
      expect(header?.className).toContain("shrink-0");
    }

    // Both the oldest (first) and newest (last) cards and their dismiss controls are reachable without dismissing middle cards.
    expect(cards[0]).toHaveTextContent("Stack Watcher 1");
    expect(cards[4]).toHaveTextContent("Stack Watcher 5");
    fireEvent.click(
      within(cards[0]!).getByTestId("routine-provisioning-notice-dismiss"),
    );
    const remainingAfterOldestDismiss = within(host).getAllByTestId(
      "routine-provisioning-notice",
    );
    expect(remainingAfterOldestDismiss).toHaveLength(4);
    expect(remainingAfterOldestDismiss[0]).toHaveTextContent("Stack Watcher 2");
    expect(remainingAfterOldestDismiss[3]).toHaveTextContent("Stack Watcher 5");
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

    const scopeA = captureRoutineProvisioningScope({
      accountId: accountA,
      tenantId: tenantA,
    })!;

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
        scopeA,
      );
    });

    expect(
      await screen.findByTestId("routine-provisioning-notice"),
    ).toHaveTextContent("Account A Secret Deploy");
    expect(screen.getByTestId("routine-provisioning-notice")).toHaveTextContent(
      "org-a/private-repo",
    );

    // Trigger logout -> notice MUST clear immediately and NEVER appear on /login.
    const logoutBroadcast = vi.spyOn(teamHubAuthenticationSignals, "broadcast");
    fireEvent.click(screen.getByRole("button", { name: "Log out" }));
    expect(await screen.findByText("Login Screen")).toBeInTheDocument();
    await waitFor(() =>
      expect(getRoutineProvisioningNoticesSnapshot()).toHaveLength(0),
    );
    await waitFor(() => expect(logoutBroadcast).toHaveBeenCalledOnce());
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
        scopeA,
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
        scopeA,
      );
    });
    expect(getRoutineProvisioningNoticesSnapshot()).toHaveLength(0);
    expect(screen.queryByTestId("routine-provisioning-notice")).toBeNull();

    const scopeB = captureRoutineProvisioningScope({
      accountId: accountB,
      tenantId: tenantB,
    })!;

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
        scopeB,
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
