// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { TeamHubEventSync } from "../event-sync";
import { RoomSecondaryNavigation } from "../room-secondary-navigation";
import {
  DEFAULT_SIDEBAR_ORGANIZATION,
  readRoomSidebarOrganization,
  writeRoomSidebarOrganization,
  type RoomSidebarOrganization,
} from "./sidebar-organization-storage";
import {
  fromWireSidebarOrganization,
  toWireSidebarOrganization,
  useSyncedRoomSidebarOrganization,
  type SidebarOrganizationSyncClient,
  type WireRoomSidebarOrganization,
  type WireRoomSidebarOrganizationState,
} from "./sidebar-organization-sync";

function SyncHarness({
  accountId,
  client,
  debounceMs = 20,
  tenantId,
}: {
  accountId: string | undefined;
  client?: SidebarOrganizationSyncClient | null;
  debounceMs?: number;
  tenantId: string | undefined;
}) {
  const [org, setOrg] = useSyncedRoomSidebarOrganization({
    accountId,
    client,
    debounceMs,
    tenantId,
  });
  return (
    <div>
      <output data-testid="org-json">{JSON.stringify(org)}</output>
      <button
        onClick={() =>
          setOrg((current) => ({
            ...current,
            sortMode: "running-first",
          }))
        }
        type="button"
      >
        set-running-first
      </button>
      <button
        onClick={() =>
          setOrg((current) => ({
            ...current,
            manualOrder: ["r2", "r1"],
            sortMode: "manual",
          }))
        }
        type="button"
      >
        set-manual
      </button>
      <button
        onClick={() =>
          setOrg((current) => ({
            ...current,
            collapsedSections: { ...current.collapsedSections, agents: true },
          }))
        }
        type="button"
      >
        collapse-agents
      </button>
    </div>
  );
}

function readDisplayedOrg(): RoomSidebarOrganization {
  return JSON.parse(
    screen.getByTestId("org-json").textContent ?? "{}",
  ) as RoomSidebarOrganization;
}

describe("sidebar-organization-sync", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("converts between wire snake_case and client camelCase losslessly", () => {
    const clientOrg: RoomSidebarOrganization = {
      collapsedSections: { agents: true, "custom:sec_1": true },
      customSections: [
        { id: "sec_1", name: "Core Projects", roomIds: ["room_a", "room_b"] },
      ],
      manualOrder: ["room_c", "room_d"],
      pinnedOrder: ["room_p1"],
      sortMode: "manual",
    };

    const wire = toWireSidebarOrganization(clientOrg);
    expect(wire).toEqual({
      collapsed_sections: { agents: true, "custom:sec_1": true },
      custom_sections: [
        { id: "sec_1", name: "Core Projects", room_ids: ["room_a", "room_b"] },
      ],
      manual_order: ["room_c", "room_d"],
      pinned_order: ["room_p1"],
      sort_mode: "manual",
    });
    expect(fromWireSidebarOrganization(wire)).toEqual(clientOrg);
  });

  it("hydrates from cloud state on mount and writes back to localStorage without firing PUT", async () => {
    const runtime = createTestTeamHubRuntime();
    const putCalls: unknown[] = [];
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/sidebar-organization", () => ({
        organization: {
          collapsed_sections: { "custom:sec_cloud": true },
          custom_sections: [
            {
              id: "sec_cloud",
              name: "Cloud Group",
              room_ids: ["room-1"],
            },
          ],
          manual_order: ["room-2", "room-1"],
          pinned_order: ["room-pin"],
          sort_mode: "manual",
        },
        updated_at: "2026-12-05T08:00:00Z",
      }))
      .on("PUT", "/v0/tenants/{tenantId}/sidebar-organization", ({ body }) => {
        putCalls.push(body);
        return {
          ...(body as { organization: unknown }),
          updated_at: "2026-12-05T08:01:00Z",
        };
      });

    render(
      <SyncHarness
        accountId="acc-hydrate"
        client={runtime.client}
        tenantId="tenant-a"
      />,
    );

    // Synchronous initial paint starts from localStorage default with zero flicker.
    expect(readDisplayedOrg()).toEqual(DEFAULT_SIDEBAR_ORGANIZATION);

    await waitFor(() => {
      expect(readDisplayedOrg().sortMode).toBe("manual");
    });

    expect(readDisplayedOrg()).toEqual({
      collapsedSections: { "custom:sec_cloud": true },
      customSections: [
        { id: "sec_cloud", name: "Cloud Group", roomIds: ["room-1"] },
      ],
      manualOrder: ["room-2", "room-1"],
      pinnedOrder: ["room-pin"],
      sortMode: "manual",
    });
    expect(readRoomSidebarOrganization("acc-hydrate")).toEqual(
      readDisplayedOrg(),
    );
    expect(putCalls).toHaveLength(0);
  });

  it("losslessly migrates existing localStorage preferences when server is uninitialized", async () => {
    writeRoomSidebarOrganization("acc-legacy", {
      collapsedSections: { pinned: true },
      customSections: [
        { id: "sec_legacy", name: "Legacy Projects", roomIds: ["room-x"] },
      ],
      manualOrder: [],
      pinnedOrder: ["room-p1"],
      sortMode: "running-first",
    });

    const runtime = createTestTeamHubRuntime();
    const putBodies: unknown[] = [];
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/sidebar-organization", () => ({
        organization: {
          collapsed_sections: {},
          custom_sections: [],
          manual_order: [],
          pinned_order: [],
          sort_mode: "default",
        },
      }))
      .on("PUT", "/v0/tenants/{tenantId}/sidebar-organization", ({ body }) => {
        putBodies.push(body);
        return {
          ...(body as { organization: unknown }),
          updated_at: "2026-12-05T08:02:00Z",
        };
      });

    render(
      <SyncHarness
        accountId="acc-legacy"
        client={runtime.client}
        tenantId="tenant-a"
      />,
    );

    // Local preferences render synchronously on first paint.
    expect(readDisplayedOrg().sortMode).toBe("running-first");

    await waitFor(() => {
      expect(putBodies).toHaveLength(1);
    });
    expect(putBodies[0]).toEqual({
      organization: {
        collapsed_sections: { pinned: true },
        custom_sections: [
          { id: "sec_legacy", name: "Legacy Projects", room_ids: ["room-x"] },
        ],
        manual_order: [],
        pinned_order: ["room-p1"],
        sort_mode: "running-first",
      },
    });
  });

  it("does not fire PUT when both localStorage and server are uninitialized defaults", async () => {
    const runtime = createTestTeamHubRuntime();
    let getCount = 0;
    let putCount = 0;
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/sidebar-organization", () => {
        getCount += 1;
        return {
          organization: {
            collapsed_sections: {},
            custom_sections: [],
            manual_order: [],
            pinned_order: [],
            sort_mode: "default",
          },
        };
      })
      .on("PUT", "/v0/tenants/{tenantId}/sidebar-organization", ({ body }) => {
        putCount += 1;
        return {
          ...(body as { organization: unknown }),
          updated_at: "2026-12-05T08:02:00Z",
        };
      });

    render(
      <SyncHarness
        accountId="acc-fresh"
        client={runtime.client}
        tenantId="tenant-a"
      />,
    );

    await waitFor(() => {
      expect(getCount).toBe(1);
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(putCount).toBe(0);
  });

  it("does not overwrite a local edit made before initial GET resolves", async () => {
    let resolveGet:
      | ((value: WireRoomSidebarOrganizationState) => void)
      | undefined;
    const runtime = createTestTeamHubRuntime();
    const putBodies: unknown[] = [];
    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/sidebar-organization",
        () =>
          new Promise<WireRoomSidebarOrganizationState>((resolve) => {
            resolveGet = resolve;
          }),
      )
      .on("PUT", "/v0/tenants/{tenantId}/sidebar-organization", ({ body }) => {
        putBodies.push(body);
        return {
          ...(body as { organization: unknown }),
          updated_at: "2026-12-05T08:03:00Z",
        };
      });

    render(
      <SyncHarness
        accountId="acc-race-get"
        client={runtime.client}
        debounceMs={20}
        tenantId="tenant-a"
      />,
    );

    // Wait until the initial GET is actively in flight before mutating locally.
    await waitFor(() => {
      expect(resolveGet).toBeTypeOf("function");
    });

    // User makes a local edit before the initial GET resolves.
    fireEvent.click(screen.getByRole("button", { name: "set-manual" }));
    expect(readDisplayedOrg().sortMode).toBe("manual");

    // Stale GET arrives with an older server state and must be ignored.
    await act(async () => {
      resolveGet!({
        organization: {
          collapsed_sections: {},
          custom_sections: [],
          manual_order: [],
          pinned_order: [],
          sort_mode: "running-first",
        },
        updated_at: "2026-12-05T07:00:00Z",
      });
    });

    expect(readDisplayedOrg().sortMode).toBe("manual");
    expect(readDisplayedOrg().manualOrder).toEqual(["r2", "r1"]);

    // Debounced PUT pushes the user's newer manual edit.
    await waitFor(() => {
      expect(putBodies).toHaveLength(1);
    });
    expect(putBodies[0]).toMatchObject({
      organization: { manual_order: ["r2", "r1"], sort_mode: "manual" },
    });
  });

  it("coalesces rapid edits into one debounced PUT and ignores out-of-order PUT responses", async () => {
    const putResolvers: Array<
      (value: WireRoomSidebarOrganizationState) => void
    > = [];
    const putBodies: Array<{ organization: { sort_mode: string } }> = [];
    const customClient: SidebarOrganizationSyncClient = {
      api: {
        GET: vi.fn(async () => ({
          data: {
            organization: {
              collapsed_sections: {},
              custom_sections: [],
              manual_order: [],
              pinned_order: [],
              sort_mode: "default" as const,
            },
          },
        })) as unknown as NonNullable<
          SidebarOrganizationSyncClient["api"]
        >["GET"],
        PUT: vi.fn((_path, init) => {
          putBodies.push(
            (init as { body: { organization: { sort_mode: string } } }).body,
          );
          return new Promise((resolve) => {
            putResolvers.push((data) => resolve({ data }));
          });
        }) as unknown as NonNullable<
          SidebarOrganizationSyncClient["api"]
        >["PUT"],
      },
    };

    render(
      <SyncHarness
        accountId="acc-debounce"
        client={customClient}
        debounceMs={25}
        tenantId="tenant-a"
      />,
    );

    // Wait for mount GET to settle.
    await waitFor(() => {
      expect(customClient.api?.GET).toHaveBeenCalledTimes(1);
    });

    // Two rapid edits within 25ms coalesce into a single PUT.
    fireEvent.click(screen.getByRole("button", { name: "set-running-first" }));
    fireEvent.click(screen.getByRole("button", { name: "collapse-agents" }));

    await waitFor(() => {
      expect(putBodies).toHaveLength(1);
    });
    expect(putBodies[0]!.organization.sort_mode).toBe("running-first");

    // While PUT #1 is still in flight, user edits to manual mode -> triggers PUT #2.
    fireEvent.click(screen.getByRole("button", { name: "set-manual" }));
    await waitFor(() => {
      expect(putBodies).toHaveLength(2);
    });
    expect(putBodies[1]!.organization.sort_mode).toBe("manual");

    // Resolve PUT #2 first, then resolve stale PUT #1 out of order.
    await act(async () => {
      putResolvers[1]!({
        organization: {
          collapsed_sections: { agents: true },
          custom_sections: [],
          manual_order: ["r2", "r1"],
          pinned_order: [],
          sort_mode: "manual",
        },
        updated_at: "2026-12-05T08:05:00Z",
      });
      putResolvers[0]!({
        organization: {
          collapsed_sections: { agents: true },
          custom_sections: [],
          manual_order: [],
          pinned_order: [],
          sort_mode: "running-first",
        },
        updated_at: "2026-12-05T08:04:00Z",
      });
    });

    // Final state must stay on the newer manual edit, never overwritten by stale PUT #1.
    expect(readDisplayedOrg().sortMode).toBe("manual");
    expect(readDisplayedOrg().manualOrder).toEqual(["r2", "r1"]);
  });

  it("silently degrades to local-only mode on 404/501 legacy server or offline network errors", async () => {
    for (const status of [404, 501] as const) {
      window.localStorage.clear();
      const runtime = createTestTeamHubRuntime();
      let getCalls = 0;
      let putCalls = 0;
      runtime.server
        .on("GET", "/v0/tenants/{tenantId}/sidebar-organization", () => {
          getCalls += 1;
          return teamHubErrorResponse(status, "NOT_FOUND");
        })
        .on("PUT", "/v0/tenants/{tenantId}/sidebar-organization", () => {
          putCalls += 1;
          return teamHubErrorResponse(status, "NOT_FOUND");
        });

      const view = render(
        <SyncHarness
          accountId={`acc-legacy-${status}`}
          client={runtime.client}
          debounceMs={15}
          tenantId="tenant-a"
        />,
      );

      await waitFor(() => {
        expect(getCalls).toBe(1);
      });

      fireEvent.click(screen.getByRole("button", { name: "set-manual" }));
      await new Promise((resolve) => setTimeout(resolve, 40));

      expect(readDisplayedOrg().sortMode).toBe("manual");
      expect(readRoomSidebarOrganization(`acc-legacy-${status}`).sortMode).toBe(
        "manual",
      );
      expect(putCalls).toBe(0);
      view.unmount();
    }

    // Transient network error keeps local interaction intact and retries on next edit.
    window.localStorage.clear();
    let failNetwork = true;
    const putMock = vi.fn(async (_path, init) => {
      if (failNetwork) throw new TypeError("Failed to fetch");
      return {
        data: {
          ...(init as { body: { organization: unknown } }).body,
          updated_at: "2026-12-05T08:10:00Z",
        },
      };
    });
    const offlineClient: SidebarOrganizationSyncClient = {
      api: {
        GET: vi.fn(async () => {
          throw new TypeError("Failed to fetch");
        }) as unknown as NonNullable<
          SidebarOrganizationSyncClient["api"]
        >["GET"],
        PUT: putMock as unknown as NonNullable<
          SidebarOrganizationSyncClient["api"]
        >["PUT"],
      },
    };

    render(
      <SyncHarness
        accountId="acc-offline"
        client={offlineClient}
        debounceMs={15}
        tenantId="tenant-a"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "set-running-first" }));
    await waitFor(() => {
      expect(putMock).toHaveBeenCalledTimes(1);
    });
    expect(readDisplayedOrg().sortMode).toBe("running-first");

    // Once network recovers, subsequent local edits sync normally.
    failNetwork = false;
    fireEvent.click(screen.getByRole("button", { name: "set-manual" }));
    await waitFor(() => {
      expect(putMock).toHaveBeenCalledTimes(2);
    });
    expect(readDisplayedOrg().sortMode).toBe("manual");
  });

  it("integrates with RoomSecondaryNavigation to hydrate cloud sections and persist sort changes", async () => {
    const runtime = createTestTeamHubRuntime();
    const putPayloads: unknown[] = [];
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/sidebar-organization", () => ({
        organization: {
          collapsed_sections: {},
          custom_sections: [
            {
              id: "sec_remote",
              name: "Synced Workspaces",
              room_ids: [runtime.seed.rooms[0]!.id],
            },
          ],
          manual_order: [],
          pinned_order: [],
          sort_mode: "default",
        },
        updated_at: "2026-12-05T08:00:00Z",
      }))
      .on("PUT", "/v0/tenants/{tenantId}/sidebar-organization", ({ body }) => {
        putPayloads.push(body);
        return {
          ...(body as { organization: unknown }),
          updated_at: "2026-12-05T08:05:00Z",
        };
      });

    const queryClient = new QueryClient();
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <TeamHubEventSync />
          <MemoryRouter>
            <RoomSecondaryNavigation
              accountId={runtime.seed.identity.account.id}
              onCloseMobile={() => undefined}
              onCreateRoom={() => undefined}
              rooms={runtime.seed.rooms}
              tenant={runtime.seed.tenant}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByRole("button", { name: "Synced Workspaces" }),
    ).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", {
        name: "Filter & sort: All, Smart default",
      }),
    );
    fireEvent.click(
      await screen.findByRole("menuitemradio", { name: "Running first" }),
    );

    await waitFor(
      () => {
        expect(putPayloads.length).toBeGreaterThanOrEqual(1);
      },
      { timeout: 2000 },
    );
    expect(putPayloads.at(-1)).toMatchObject({
      organization: {
        custom_sections: [{ id: "sec_remote", name: "Synced Workspaces" }],
        sort_mode: "running-first",
      },
    });
  });

  it("refetches and applies updated sidebar groups immediately on sidebar-organization SSE invalidation", async () => {
    const runtime = createTestTeamHubRuntime();
    let getCount = 0;
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/sidebar-organization",
      () => {
        getCount += 1;
        if (getCount === 1) {
          return {
            organization: {
              collapsed_sections: {},
              custom_sections: [],
              manual_order: [],
              pinned_order: [],
              sort_mode: "default",
            },
            updated_at: "2026-12-13T08:00:00Z",
          };
        }
        return {
          organization: {
            collapsed_sections: {},
            custom_sections: [
              {
                id: "sec_agent_created",
                name: "Daily Life",
                room_ids: [runtime.seed.rooms[0]!.id],
              },
            ],
            manual_order: [],
            pinned_order: [],
            sort_mode: "running-first",
          },
          updated_at: "2026-12-13T08:01:00Z",
        };
      },
    );

    const queryClient = new QueryClient();
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <TeamHubEventSync />
          <MemoryRouter>
            <RoomSecondaryNavigation
              accountId={runtime.seed.identity.account.id}
              onCloseMobile={() => undefined}
              onCreateRoom={() => undefined}
              rooms={runtime.seed.rooms}
              tenant={runtime.seed.tenant}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(getCount).toBe(1);
    });
    expect(
      screen.queryByRole("button", { name: "Daily Life" }),
    ).not.toBeInTheDocument();

    act(() => {
      runtime.events.emitSignal({
        hint: {
          id: runtime.seed.tenant.id,
          resource: "sidebar-organization",
          tenant_id: runtime.seed.tenant.id,
        },
        type: "resource.invalidated",
      });
    });

    expect(
      await screen.findByRole("button", { name: "Daily Life" }),
    ).toBeVisible();
    expect(getCount).toBeGreaterThanOrEqual(2);
  });

  it("drops null and malformed custom_sections entries in fromWireSidebarOrganization", () => {
    const raw = {
      collapsed_sections: null,
      custom_sections: [
        null,
        undefined,
        "broken",
        42,
        [],
        { id: "missing-name" },
        { name: "missing-id" },
        { id: "s1", name: "Group A", room_ids: ["room-all", null, 123] },
        { id: "s2", name: "Group B", room_ids: null },
      ],
      manual_order: null,
      pinned_order: null,
      sort_mode: "future_sort_v9",
    } as unknown as Parameters<typeof fromWireSidebarOrganization>[0];

    expect(fromWireSidebarOrganization(raw)).toEqual({
      collapsedSections: {},
      customSections: [
        { id: "s1", name: "Group A", roomIds: ["room-all"] },
        { id: "s2", name: "Group B", roomIds: [] },
      ],
      manualOrder: [],
      pinnedOrder: [],
      sortMode: "default",
    });
  });

  it("hydrates valid custom sections without throwing when cloud payload contains null section entries", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/sidebar-organization",
      () => ({
        organization: {
          collapsed_sections: null,
          custom_sections: [
            null,
            {
              id: "s1",
              name: "Group A",
              room_ids: ["room-all"],
            },
          ],
          manual_order: null,
          pinned_order: null,
          sort_mode: "future_sort_v9",
        },
        updated_at: "2026-12-26T00:00:00Z",
      }),
    );

    render(
      <SyncHarness
        accountId="acc-null-section"
        client={runtime.client}
        tenantId="tenant-a"
      />,
    );

    await waitFor(() => {
      expect(readDisplayedOrg().customSections).toEqual([
        { id: "s1", name: "Group A", roomIds: ["room-all"] },
      ]);
    });

    expect(readDisplayedOrg()).toEqual({
      collapsedSections: {},
      customSections: [{ id: "s1", name: "Group A", roomIds: ["room-all"] }],
      manualOrder: [],
      pinnedOrder: [],
      sortMode: "default",
    });
    expect(readRoomSidebarOrganization("acc-null-section")).toEqual(
      readDisplayedOrg(),
    );
  });

  it("persists reordered custom_sections to TeamHub and hydrates the new order after reload", async () => {
    const runtime = createTestTeamHubRuntime();
    let storedOrg: WireRoomSidebarOrganization = {
      collapsed_sections: { "custom:sec-a": true },
      custom_sections: [
        { id: "sec-a", name: "Daily Life", room_ids: ["r1"] },
        { id: "sec-b", name: "Team Groups", room_ids: ["r2"] },
        { id: "sec-c", name: "Focus Agents", room_ids: ["r3"] },
      ],
      manual_order: [],
      pinned_order: [],
      sort_mode: "default",
    };
    const putOrders: string[][] = [];
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/sidebar-organization", () => ({
        organization: storedOrg,
        updated_at: "2026-12-20T08:00:00Z",
      }))
      .on("PUT", "/v0/tenants/{tenantId}/sidebar-organization", ({ body }) => {
        const next = (body as { organization: WireRoomSidebarOrganization })
          .organization;
        storedOrg = next;
        putOrders.push(next.custom_sections.map((section) => section.id));
        return {
          organization: storedOrg,
          updated_at: "2026-12-20T08:05:00Z",
        };
      });

    function ReorderHarness() {
      const [org, updateOrg] = useSyncedRoomSidebarOrganization({
        accountId: "acc-reorder-sync",
        client: runtime.client,
        debounceMs: 15,
        tenantId: runtime.seed.tenant.id,
      });
      return (
        <div>
          <output data-testid="synced-section-order">
            {org.customSections.map((section) => section.id).join(",")}
          </output>
          <button
            onClick={() =>
              updateOrg((current) => ({
                ...current,
                customSections: [
                  current.customSections[2]!,
                  current.customSections[0]!,
                  current.customSections[1]!,
                ],
              }))
            }
            type="button"
          >
            reorder-custom-sections
          </button>
        </div>
      );
    }

    const firstMount = render(<ReorderHarness />);
    await waitFor(() => {
      expect(screen.getByTestId("synced-section-order")).toHaveTextContent(
        "sec-a,sec-b,sec-c",
      );
    });

    fireEvent.click(
      screen.getByRole("button", { name: "reorder-custom-sections" }),
    );
    expect(screen.getByTestId("synced-section-order")).toHaveTextContent(
      "sec-c,sec-a,sec-b",
    );

    await waitFor(() => {
      expect(putOrders).toEqual([["sec-c", "sec-a", "sec-b"]]);
    });

    // Full unmount + clear local cache + remount simulates reload on another tab/device.
    firstMount.unmount();
    window.localStorage.clear();

    render(<ReorderHarness />);
    await waitFor(() => {
      expect(screen.getByTestId("synced-section-order")).toHaveTextContent(
        "sec-c,sec-a,sec-b",
      );
    });
  });
});
