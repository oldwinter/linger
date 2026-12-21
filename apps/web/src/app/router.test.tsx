import { QueryClient } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import {
  createMemoryRouter,
  matchRoutes,
  Outlet,
  RouterContextProvider,
  RouterProvider,
  useLocation,
  type LoaderFunction,
  type RouteObject,
} from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";
import {
  teamHubIdentityQueryKey,
  teamHubSessionQueryKey,
  teamHubTenantQueryKey,
} from "@/features/rooms/room-queries";
import {
  markDesktopLocalAccountSignedOut,
  resetDesktopLocalSignInStateForTest,
  type DesktopLocalAccount,
} from "@/features/auth/desktop-local-account";

import * as roomChatLoader from "@/features/rooms/room-chat-loader";
import * as roomShellLoader from "@/features/rooms/room-shell-loader";

import {
  createAppRoutes,
  InitialAppLoading,
  waitForPendingRoomPreloads,
} from "./router";

let preloadRoomShellSpy: ReturnType<typeof vi.spyOn>;
let preloadRoomChatSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  // Route contract tests inspect redirects and cache hydration without
  // launching unawaited RoomShell/RoomChat dynamic imports into teardown.
  preloadRoomShellSpy = vi
    .spyOn(roomShellLoader, "preloadRoomShell")
    .mockResolvedValue(undefined);
  preloadRoomChatSpy = vi
    .spyOn(roomChatLoader, "preloadRoomChat")
    .mockResolvedValue(undefined);
});

afterEach(async () => {
  vi.useRealTimers();
  resetDesktopLocalSignInStateForTest();
  delete (window as { lingerDesktop?: { localAccount?: DesktopLocalAccount } })
    .lingerDesktop;
  await waitForPendingRoomPreloads();
});

describe("Web app route contract", () => {
  it("bounds an unresponsive landing loader without letting its late failure clear a new Session", async () => {
    vi.useFakeTimers();
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/session", () => ({ id: "current" }));
    let respondLate!: (response: Response) => void;
    runtime.server.on(
      "GET",
      "/v0/tenants",
      () =>
        new Promise((resolve) => {
          respondLate = resolve;
        }),
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const loader = createAppRoutes(queryClient, runtime).find(
      (route) => route.path === "/",
    )!.loader as LoaderFunction;
    const result = Promise.resolve(
      loader({
        request: new Request("http://localhost/"),
        url: new URL("http://localhost/"),
        pattern: "/",
        params: {},
        context: new RouterContextProvider(),
      }),
    );
    const assertion = expect(result).rejects.toMatchObject({
      code: "AUTHENTICATION_TIMEOUT",
      status: 408,
    });
    await vi.advanceTimersByTimeAsync(10_000);
    await assertion;
    queryClient.setQueryData(teamHubSessionQueryKey, { id: "new-session" });
    respondLate(teamHubErrorResponse(401, "UNAUTHENTICATED", "old request"));
    await vi.advanceTimersByTimeAsync(0);
    expect(queryClient.getQueryData(teamHubSessionQueryKey)).toEqual({
      id: "new-session",
    });
    queryClient.clear();
  });

  it("mounts the Room-first Product Client surfaces", () => {
    const paths = routePaths();

    expect(paths).toEqual(
      expect.arrayContaining([
        "/",
        "/login",
        "/oauth/composio-complete",
        "/t/:tenantId",
        "rooms",
        "rooms/:roomId",
        "chat",
        "profile",
        "dashboard",
        "dashboard/:workItemId",
        "automations",
        "routines",
        "routines/*",
        "briefing",
        "studio",
        "documents/:documentId",
        "settings",
        "account",
        "security",
        "wiki/:collection?",
        "meetings",
      ]),
    );
  });

  it("keeps Work Item links and Room chat reachable", () => {
    const routes = createAppRoutes(
      new QueryClient(),
      createTestTeamHubRuntime(),
    );
    expect(
      matchRoutes(routes, "/t/tenant-a/dashboard")?.at(-1)?.route.path,
    ).toBe("dashboard");
    expect(
      matchRoutes(routes, "/t/tenant-a/dashboard/work-item-a")?.at(-1)?.route
        .path,
    ).toBe("dashboard/:workItemId");
    expect(
      matchRoutes(
        routes,
        "/t/tenant-a/library/meetings/keep?entry=meeting-a",
      )?.at(-1)?.route.path,
    ).toBe("meetings/keep");
    expect(
      matchRoutes(routes, "/t/tenant-a/dashboard")?.at(-1)?.route.path,
    ).toBe("dashboard");
    expect(
      matchRoutes(routes, "/t/tenant-a/rooms/room-a/chat")?.at(-1)?.route.path,
    ).toBe("chat");
    expect(
      matchRoutes(routes, "/t/tenant-a/rooms/room-a/hand-off")?.at(-1)?.route
        .path,
    ).toBe("hand-off");
    expect(
      matchRoutes(
        routes,
        "/t/tenant-a/library/meetings/ask?entry=meeting-a",
      )?.at(-1)?.route.path,
    ).toBe("meetings/ask");
  });

  it("mounts My Documents, Shared with me, and Wiki below Library", () => {
    const tenantRoute = createAppRoutes(
      new QueryClient({ defaultOptions: { queries: { retry: false } } }),
      createTestTeamHubRuntime(),
    ).find((route) => route.path === "/t/:tenantId");

    // Library sits in the pathless Workspace layout beside opened Documents.
    const workspace = tenantRoute?.children?.find((route) =>
      route.children?.some((child) => child.path === "documents/:documentId"),
    );
    const library = workspace?.children?.find(
      (route) => route.path === "library",
    );
    expect(library?.children?.map((route) => route.path)).toEqual(
      expect.arrayContaining([
        "my-documents",
        "shared-with-me",
        "wiki/:collection?",
        "meetings",
      ]),
    );
    expect(routePaths().some((path) => path.includes("artifact"))).toBe(false);
  });

  it("opens every unified Document through one stable identity route", () => {
    expect(routePaths()).toContain("documents/:documentId");
  });

  it("redirects legacy settings/local-models URLs to settings/models with query params", async () => {
    const routes = createAppRoutes(
      new QueryClient({ defaultOptions: { queries: { retry: false } } }),
      createTestTeamHubRuntime(),
    );
    const matched = matchRoutes(routes, "/t/tenant-a/settings/local-models");
    const route = matched?.at(-1)?.route;
    expect(route?.path).toBe("local-models");
    const loader = route?.loader as LoaderFunction;
    let thrown: unknown;
    try {
      await loader({
        context: new RouterContextProvider(),
        params: { tenantId: "tenant-a" },
        pattern: "/t/:tenantId/settings/local-models",
        request: new Request(
          "http://localhost/t/tenant-a/settings/local-models?computer=comp-1",
        ),
        url: new URL(
          "http://localhost/t/tenant-a/settings/local-models?computer=comp-1",
        ),
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).headers.get("Location")).toBe(
      "/t/tenant-a/settings/models?computer=comp-1",
    );
  });

  it("redirects retired settings/local-arena and settings/model-arena URLs to settings/models with query params", async () => {
    const routes = createAppRoutes(
      new QueryClient({ defaultOptions: { queries: { retry: false } } }),
      createTestTeamHubRuntime(),
    );
    for (const retiredPath of ["local-arena", "model-arena"] as const) {
      const matched = matchRoutes(
        routes,
        `/t/tenant-a/settings/${retiredPath}`,
      );
      const route = matched?.at(-1)?.route;
      expect(route?.path).toBe(retiredPath);
      const loader = route?.loader as LoaderFunction;
      let thrown: unknown;
      try {
        await loader({
          context: new RouterContextProvider(),
          params: { tenantId: "tenant-a" },
          pattern: `/t/:tenantId/settings/${retiredPath}`,
          request: new Request(
            `http://localhost/t/tenant-a/settings/${retiredPath}?computer=comp-1`,
          ),
          url: new URL(
            `http://localhost/t/tenant-a/settings/${retiredPath}?computer=comp-1`,
          ),
        });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(Response);
      expect((thrown as Response).headers.get("Location")).toBe(
        "/t/tenant-a/settings/models?computer=comp-1",
      );
    }
  });

  it("redirects legacy settings/voice-companion URLs to top-level /briefing with query params", async () => {
    const routes = createAppRoutes(
      new QueryClient({ defaultOptions: { queries: { retry: false } } }),
      createTestTeamHubRuntime(),
    );
    const matched = matchRoutes(routes, "/t/tenant-a/settings/voice-companion");
    const route = matched?.at(-1)?.route;
    expect(route?.path).toBe("voice-companion");
    const loader = route?.loader as LoaderFunction;
    let thrown: unknown;
    try {
      await loader({
        context: new RouterContextProvider(),
        params: { tenantId: "tenant-a" },
        pattern: "/t/:tenantId/settings/voice-companion",
        request: new Request(
          "http://localhost/t/tenant-a/settings/voice-companion?tab=bot-fm",
        ),
        url: new URL(
          "http://localhost/t/tenant-a/settings/voice-companion?tab=bot-fm",
        ),
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).headers.get("Location")).toBe(
      "/t/tenant-a/briefing?tab=bot-fm",
    );
  });

  it("redirects settings/tools index and legacy settings/knowledge-vaults with replace while preserving query and hash (P2-7)", async () => {
    const routes = createAppRoutes(
      new QueryClient({ defaultOptions: { queries: { retry: false } } }),
      createTestTeamHubRuntime(),
    );

    const toolsIndex = matchRoutes(routes, "/t/tenant-a/settings/tools")?.at(
      -1,
    )?.route;
    expect(toolsIndex?.index).toBe(true);
    expect(toolsIndex?.Component).toBeTypeOf("function");

    const vaultsRoute = matchRoutes(
      routes,
      "/t/tenant-a/settings/knowledge-vaults",
    )?.at(-1)?.route;
    expect(vaultsRoute?.path).toBe("knowledge-vaults");
    expect(vaultsRoute?.Component).toBeTypeOf("function");

    const mcpRoute = matchRoutes(routes, "/t/tenant-a/settings/mcp")?.at(
      -1,
    )?.route;
    expect(mcpRoute?.path).toBe("mcp");

    const ToolsRedirect = toolsIndex!.Component!;
    const VaultsRedirect = vaultsRoute!.Component!;

    for (const [legacyPath, expectedPath, RedirectComponent] of [
      [
        "/t/tenant-a/settings/tools?computer=comp-1#permissions",
        "/t/tenant-a/settings/tools/computer-use?computer=comp-1#permissions",
        ToolsRedirect,
      ],
      [
        "/t/tenant-a/settings/knowledge-vaults?vault=lvlt_abc12345#health",
        "/t/tenant-a/settings/tools/knowledge-vaults?vault=lvlt_abc12345#health",
        VaultsRedirect,
      ],
    ] as const) {
      const router = createMemoryRouter(
        [
          { element: <div>Previous view</div>, path: "/previous" },
          {
            element: <RedirectComponent />,
            path: "/t/:tenantId/settings/tools",
          },
          {
            element: <RedirectComponent />,
            path: "/t/:tenantId/settings/knowledge-vaults",
          },
          {
            element: <div>Tools target</div>,
            path: "/t/:tenantId/settings/tools/:toolId",
          },
        ],
        { initialEntries: ["/previous", legacyPath], initialIndex: 1 },
      );

      const { unmount } = render(<RouterProvider router={router} />);
      expect(await screen.findByText("Tools target")).toBeVisible();
      expect(
        `${router.state.location.pathname}${router.state.location.search}${router.state.location.hash}`,
      ).toBe(expectedPath);

      // Single replace: navigating back returns directly to /previous, not the legacy URL.
      await router.navigate(-1);
      expect(await screen.findByText("Previous view")).toBeVisible();
      unmount();
    }
  });

  it("attaches full-page error boundaries to public standalone routes and labels initial loading for Linger", () => {
    const routes = createAppRoutes(
      new QueryClient({ defaultOptions: { queries: { retry: false } } }),
      createTestTeamHubRuntime(),
    );
    for (const path of [
      "/shared-room-history",
      "/s/garden/:token",
      "/oauth/composio-complete",
    ]) {
      const route = routes.find((entry) => entry.path === path);
      expect(route?.ErrorBoundary).toBeTypeOf("function");
    }

    render(<InitialAppLoading />);
    const main = screen.getByRole("main", { name: "Loading LingerX" });
    expect(main).toHaveTextContent("Loading LingerX…");
  });

  it("redirects settings/services and settings/models?tab=keys to Connectors and loads settings/models without a tab", async () => {
    const routes = createAppRoutes(
      new QueryClient({ defaultOptions: { queries: { retry: false } } }),
      createTestTeamHubRuntime(),
    );
    const servicesRoute = matchRoutes(
      routes,
      "/t/tenant-a/settings/services",
    )?.at(-1)?.route;
    expect(servicesRoute?.path).toBe("services");
    let servicesThrown: unknown;
    try {
      await (servicesRoute?.loader as LoaderFunction)({
        context: new RouterContextProvider(),
        params: { tenantId: "tenant-a" },
        pattern: "/t/:tenantId/settings/services",
        request: new Request("http://localhost/t/tenant-a/settings/services"),
        url: new URL("http://localhost/t/tenant-a/settings/services"),
      });
    } catch (error) {
      servicesThrown = error;
    }
    expect(servicesThrown).toBeInstanceOf(Response);
    expect((servicesThrown as Response).headers.get("Location")).toBe(
      "/t/tenant-a/apps",
    );

    const route = matchRoutes(routes, "/t/tenant-a/settings/models")?.at(
      -1,
    )?.route;
    expect(route?.path).toBe("models");
    const loader = route?.loader as LoaderFunction;
    function load(search: string) {
      const url = `http://localhost/t/tenant-a/settings/models${search}`;
      return loader({
        context: new RouterContextProvider(),
        params: { tenantId: "tenant-a" },
        pattern: "/t/:tenantId/settings/models",
        request: new Request(url),
        url: new URL(url),
      });
    }

    let thrown: unknown;
    try {
      await load("?tab=keys");
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).headers.get("Location")).toBe(
      "/t/tenant-a/apps",
    );

    expect(await load("")).toBeNull();
    expect(await load("?computer=comp-1")).toBeNull();
  });

  it.each([
    ["settings/security", "security"],
    ["settings/account", "account"],
    ["settings/language", "language"],
    ["profile", "profile"],
  ] as const)(
    "redirects legacy %s URLs to settings/general with query params",
    async (legacyPath, routePath) => {
      const routes = createAppRoutes(
        new QueryClient({ defaultOptions: { queries: { retry: false } } }),
        createTestTeamHubRuntime(),
      );
      const matched = matchRoutes(routes, `/t/tenant-a/${legacyPath}`);
      const route = matched?.at(-1)?.route;
      expect(route?.path).toBe(routePath);
      const loader = route?.loader as LoaderFunction;
      let thrown: unknown;
      try {
        await loader({
          context: new RouterContextProvider(),
          params: { tenantId: "tenant-a" },
          pattern: `/t/:tenantId/${legacyPath}`,
          request: new Request(
            `http://localhost/t/tenant-a/${legacyPath}?from=link`,
          ),
          url: new URL(`http://localhost/t/tenant-a/${legacyPath}?from=link`),
        });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(Response);
      expect((thrown as Response).headers.get("Location")).toBe(
        "/t/tenant-a/settings/general?from=link",
      );
    },
  );

  it("starts /v0/session and /v0/tenants concurrently and backfills identity + tenant caches", async () => {
    const runtime = createTestTeamHubRuntime();
    let sessionInFlight = false;
    let tenantsInFlight = false;
    let bothInFlight = false;
    let releaseSession!: () => void;
    let releaseTenants!: () => void;
    const sessionGate = new Promise<void>((resolve) => {
      releaseSession = resolve;
    });
    const tenantsGate = new Promise<void>((resolve) => {
      releaseTenants = resolve;
    });
    runtime.server.on("GET", "/v0/session", async () => {
      sessionInFlight = true;
      if (tenantsInFlight) bothInFlight = true;
      await sessionGate;
      return {
        account_id: runtime.seed.identity.account.id,
        created_at: "2026-10-15T00:00:00Z",
        expires_at: "2026-10-16T00:00:00Z",
        id: "session-test",
        identity: runtime.seed.identity,
      };
    });
    runtime.server.on("GET", "/v0/tenants", async () => {
      tenantsInFlight = true;
      if (sessionInFlight) bothInFlight = true;
      await tenantsGate;
      return { items: [runtime.seed.tenant] };
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const routes = createAppRoutes(queryClient, runtime);
    const indexLoader = routes.find((route) => route.path === "/")!
      .loader as LoaderFunction;
    const pendingRedirect = Promise.resolve(
      indexLoader({
        request: new Request("http://localhost/"),
        url: new URL("http://localhost/"),
        pattern: "/",
        params: {},
        context: new RouterContextProvider(),
      }),
    ).catch((thrown) => thrown);

    await vi.waitFor(() => expect(bothInFlight).toBe(true));
    releaseSession();
    releaseTenants();

    const thrown = await pendingRedirect;
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).headers.get("Location")).toBe(
      `/t/${runtime.seed.tenant.id}/rooms/room-another-me/chat`,
    );
    expect(preloadRoomShellSpy).toHaveBeenCalledOnce();
    expect(preloadRoomChatSpy).toHaveBeenCalledOnce();
    expect(queryClient.getQueryData(teamHubIdentityQueryKey)).toEqual(
      runtime.seed.identity,
    );
    expect(
      queryClient.getQueryData(teamHubTenantQueryKey(runtime.seed.tenant.id)),
    ).toEqual(runtime.seed.tenant);

    // Entering /t/:tenantId uses the backfilled caches with 0 /v0/me or /v0/tenants/:id calls.
    const tenantLoader = routes.find((route) => route.path === "/t/:tenantId")!
      .loader as LoaderFunction;
    await tenantLoader({
      request: new Request(`http://localhost/t/${runtime.seed.tenant.id}`),
      url: new URL(`http://localhost/t/${runtime.seed.tenant.id}`),
      pattern: "/t/:tenantId",
      params: { tenantId: runtime.seed.tenant.id },
      context: new RouterContextProvider(),
    });
    expect(runtime.server.requestsTo("GET", "/v0/me")).toHaveLength(0);
    expect(
      runtime.server.requestsTo("GET", "/v0/tenants/{tenantId}"),
    ).toHaveLength(0);
    queryClient.clear();
  });

  it("redirects to /login when session returns 401 even if tenants rejected first with 500", async () => {
    const runtime = createTestTeamHubRuntime();
    let releaseSession!: () => void;
    const sessionGate = new Promise<void>((resolve) => {
      releaseSession = resolve;
    });
    runtime.server.on("GET", "/v0/tenants", () =>
      teamHubErrorResponse(500, "INTERNAL_ERROR", "Tenants failed"),
    );
    runtime.server.on("GET", "/v0/session", async () => {
      await sessionGate;
      return teamHubErrorResponse(401, "UNAUTHENTICATED", "Sign in required");
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const indexLoader = createAppRoutes(queryClient, runtime).find(
      (route) => route.path === "/",
    )!.loader as LoaderFunction;
    const resultPromise = Promise.resolve(
      indexLoader({
        request: new Request("http://localhost/"),
        url: new URL("http://localhost/"),
        pattern: "/",
        params: {},
        context: new RouterContextProvider(),
      }),
    ).catch((thrown) => thrown);

    await vi.waitFor(() =>
      expect(runtime.server.requestsTo("GET", "/v0/tenants")).toHaveLength(1),
    );
    releaseSession();

    const thrown = await resultPromise;
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).headers.get("Location")).toBe("/login");
    queryClient.clear();
  });

  it("preserves 0-Space error and 1-Space + 0-Room redirect branches", async () => {
    const emptySpaceRuntime = createTestTeamHubRuntime();
    emptySpaceRuntime.server.on("GET", "/v0/tenants", () => ({ items: [] }));
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const emptySpaceLoader = createAppRoutes(
      queryClient,
      emptySpaceRuntime,
    ).find((route) => route.path === "/")!.loader as LoaderFunction;

    await expect(
      emptySpaceLoader({
        request: new Request("http://localhost/"),
        url: new URL("http://localhost/"),
        pattern: "/",
        params: {},
        context: new RouterContextProvider(),
      }),
    ).rejects.toThrow("This Account has no Space.");

    const emptyRoomRuntime = createTestTeamHubRuntime();
    emptyRoomRuntime.server.on("GET", "/v0/tenants/{tenantId}/rooms", () => ({
      items: [],
      page: { has_more: false },
    }));
    const emptyRoomQueryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const emptyRoomLoader = createAppRoutes(
      emptyRoomQueryClient,
      emptyRoomRuntime,
    ).find((route) => route.path === "/")!.loader as LoaderFunction;
    let thrown: unknown;
    try {
      await emptyRoomLoader({
        request: new Request("http://localhost/"),
        url: new URL("http://localhost/"),
        pattern: "/",
        params: {},
        context: new RouterContextProvider(),
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).headers.get("Location")).toBe(
      `/t/${emptyRoomRuntime.seed.tenant.id}/rooms`,
    );
    emptyRoomQueryClient.clear();
    queryClient.clear();
  });

  it("silently recovers a desktop local session on 401 in protected route loaders", async () => {
    const runtime = createTestTeamHubRuntime();
    let recovered = false;
    runtime.server.on("GET", "/v0/session", () =>
      recovered
        ? {
            id: "session-recovered",
            created_at: "2026-01-01T00:00:00Z",
            expires_at: "2036-01-01T00:00:00Z",
            identity: runtime.seed.identity,
          }
        : teamHubErrorResponse(401, "UNAUTHENTICATED", "expired"),
    );
    const localAccount: DesktopLocalAccount = {
      available: vi.fn(async () => true),
      signIn: vi.fn(async () => {
        recovered = true;
        return { ok: true as const };
      }),
    };
    (
      window as { lingerDesktop?: { localAccount?: DesktopLocalAccount } }
    ).lingerDesktop = { localAccount };

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const shellLoader = createAppRoutes(queryClient, runtime).find(
      (route) => route.path === "/t/:tenantId",
    )!.loader as LoaderFunction;

    const result = await shellLoader({
      request: new Request(
        `http://localhost/t/${runtime.seed.tenant.id}/rooms`,
      ),
      url: new URL(`http://localhost/t/${runtime.seed.tenant.id}/rooms`),
      pattern: "/t/:tenantId",
      params: { tenantId: runtime.seed.tenant.id },
      context: new RouterContextProvider(),
    });
    expect(result).toBeNull();
    expect(localAccount.signIn).toHaveBeenCalledOnce();
    queryClient.clear();
  });

  it("redirects to /login on 401 when desktop local account was explicitly signed out", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/session", () =>
      teamHubErrorResponse(401, "UNAUTHENTICATED", "signed out"),
    );
    const localAccount: DesktopLocalAccount = {
      available: vi.fn(async () => true),
      signIn: vi.fn(async () => ({ ok: true as const })),
    };
    (
      window as { lingerDesktop?: { localAccount?: DesktopLocalAccount } }
    ).lingerDesktop = { localAccount };
    markDesktopLocalAccountSignedOut();

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const rootLoader = createAppRoutes(queryClient, runtime).find(
      (route) => route.path === "/",
    )!.loader as LoaderFunction;

    let thrown: unknown;
    try {
      await rootLoader({
        request: new Request("http://localhost/"),
        url: new URL("http://localhost/"),
        pattern: "/",
        params: {},
        context: new RouterContextProvider(),
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).headers.get("Location")).toBe("/login");
    expect(localAccount.signIn).not.toHaveBeenCalled();
    queryClient.clear();
  });

  it("provides HydrateFallback on /shared-room-history, /s/garden/:token, and /connect-computer", () => {
    const routes = createAppRoutes(
      new QueryClient({ defaultOptions: { queries: { retry: false } } }),
      createTestTeamHubRuntime(),
    );

    for (const path of [
      "/shared-room-history",
      "/s/garden/:token",
      "/connect-computer",
    ]) {
      const route = routes.find((candidate) => candidate.path === path);
      expect(route).toBeDefined();
      expect(route?.HydrateFallback).toBe(InitialAppLoading);
    }
  });

  it("settles real Room shell and chat chunk preloads via waitForPendingRoomPreloads", async () => {
    preloadRoomShellSpy.mockRestore();
    preloadRoomChatSpy.mockRestore();

    void roomShellLoader.preloadRoomShell();
    void roomChatLoader.preloadRoomChat();
    await waitForPendingRoomPreloads();

    const shellRoute = await roomShellLoader.loadRoomShellRoute();
    expect(shellRoute.Component).toBeTypeOf("function");
  });

  it("redirects retired /settings/voice-companion to /briefing while preserving query parameters", async () => {
    const routes = createAppRoutes(
      new QueryClient({ defaultOptions: { queries: { retry: false } } }),
      createTestTeamHubRuntime(),
    );
    const matches = matchRoutes(
      routes,
      "/t/tenant-a/settings/voice-companion?tab=studio",
    );
    const leaf = matches?.at(-1)?.route;
    expect(leaf?.path).toBe("voice-companion");
    expect(leaf?.loader).toBeTypeOf("function");

    let thrown: unknown;
    try {
      await (leaf!.loader as LoaderFunction)({
        context: new RouterContextProvider(),
        params: { tenantId: "tenant-a" },
        pattern: "voice-companion",
        request: new Request(
          "http://localhost/t/tenant-a/settings/voice-companion?tab=studio",
        ),
        url: new URL(
          "http://localhost/t/tenant-a/settings/voice-companion?tab=studio",
        ),
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).headers.get("Location")).toBe(
      "/t/tenant-a/briefing?tab=studio",
    );
  });

  it("renders 404 recovery actions and navigates back when Go back is clicked", async () => {
    const routes = createAppRoutes(
      new QueryClient({ defaultOptions: { queries: { retry: false } } }),
      createTestTeamHubRuntime(),
    );
    const catchAll = routes.find((route) => route.path === "*");
    expect(catchAll?.element).toBeDefined();

    const router = createMemoryRouter(
      [
        { element: <div>Previous view</div>, path: "/previous" },
        { element: catchAll!.element, path: "*" },
      ],
      { initialEntries: ["/previous", "/does-not-exist"], initialIndex: 1 },
    );
    render(<RouterProvider router={router} />);

    expect(
      screen.getByRole("heading", { level: 1, name: "Page not found" }),
    ).toBeVisible();
    expect(
      screen.getByText(
        "This link may be outdated, moved, or no longer available.",
      ),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Open Messages" })).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Go back" }));
    expect(await screen.findByText("Previous view")).toBeVisible();
  });

  it("matches and redirects legacy /t/:tenantId/routines and /routines/* subpaths to /automations with a single replace preserving query and hash", async () => {
    const routes = createAppRoutes(
      new QueryClient({ defaultOptions: { queries: { retry: false } } }),
      createTestTeamHubRuntime(),
    );

    expect(
      matchRoutes(routes, "/t/demo/routines?foo=1#bar")?.at(-1)?.route.path,
    ).toBe("routines");
    expect(
      matchRoutes(routes, "/t/demo/routines/?foo=1#bar")?.at(-1)?.route.path,
    ).toBe("routines");
    expect(
      matchRoutes(routes, "/t/demo/routines/42?foo=1#bar")?.at(-1)?.route.path,
    ).toBe("routines/*");
    expect(
      matchRoutes(routes, "/t/demo/routines/42/edit?foo=1#bar")?.at(-1)?.route
        .path,
    ).toBe("routines/*");
    expect(
      matchRoutes(routes, "/t/demo/routines-other")?.at(-1)?.route.path,
    ).toBe("*");

    const tenantRoute = routes.find((route) => route.path === "/t/:tenantId");
    expect(tenantRoute?.children).toBeDefined();

    let destinationRenders = 0;
    function DestinationProbe() {
      destinationRenders += 1;
      const location = useLocation();
      return (
        <output data-testid="automations-destination">
          {`${location.pathname}${location.search}${location.hash}`}
        </output>
      );
    }

    const realTenantChildren = (tenantRoute?.children ?? []).map((child) =>
      child.path === "automations"
        ? { element: <DestinationProbe />, path: "automations" }
        : child,
    );

    for (const legacyUrl of [
      "/t/tenant-northstar/routines?foo=1#bar",
      "/t/tenant-northstar/routines/?foo=1#bar",
      "/t/tenant-northstar/routines/42?foo=1#bar",
    ]) {
      destinationRenders = 0;
      const router = createMemoryRouter(
        [
          { element: <div>Previous view</div>, path: "/previous" },
          {
            children: realTenantChildren,
            element: <Outlet />,
            path: "/t/:tenantId",
          },
        ],
        {
          initialEntries: ["/previous", legacyUrl],
          initialIndex: 1,
        },
      );
      const { unmount } = render(<RouterProvider router={router} />);

      expect(
        await screen.findByTestId("automations-destination"),
      ).toHaveTextContent("/t/tenant-northstar/automations?foo=1#bar");
      expect(router.state.historyAction).toBe("REPLACE");
      expect(destinationRenders).toBe(1);

      await router.navigate(-1);
      expect(await screen.findByText("Previous view")).toBeVisible();
      unmount();
    }
  });

  it("skips redundant /t/:tenantId loader revalidation on same-tenant sibling navigation when auth caches are warm, and revalidates when session clears or tenant changes", () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const routes = createAppRoutes(queryClient, runtime);
    const tenantRoute = routes.find((route) => route.path === "/t/:tenantId");
    const shouldRevalidate = tenantRoute?.shouldRevalidate;
    expect(typeof shouldRevalidate).toBe("function");

    const invoke = (
      currentTenantId: string,
      nextTenantId: string,
      formMethod?: "GET" | "POST",
    ) =>
      shouldRevalidate!({
        actionResult: undefined,
        actionStatus: undefined,
        currentParams: { tenantId: currentTenantId },
        currentUrl: new URL(`http://localhost/t/${currentTenantId}/library`),
        defaultShouldRevalidate: true,
        formAction: undefined,
        formData: undefined,
        formEncType: undefined,
        formMethod,
        json: undefined,
        nextParams: { tenantId: nextTenantId },
        nextUrl: new URL(
          `http://localhost/t/${nextTenantId}/rooms/room-all/chat`,
        ),
        text: undefined,
      });

    // Cold caches must revalidate so auth redirects and bootstrap run.
    expect(invoke(tenantId, tenantId)).toBe(true);

    queryClient.setQueryData(teamHubSessionQueryKey, {
      authenticated: true,
      identity: runtime.seed.identity,
    });
    queryClient.setQueryData(teamHubIdentityQueryKey, runtime.seed.identity);
    queryClient.setQueryData(
      teamHubTenantQueryKey(tenantId),
      runtime.seed.tenant,
    );

    // Same tenant with warm auth/identity/tenant caches avoids an extra async loading tick.
    expect(invoke(tenantId, tenantId)).toBe(false);

    // Cross-tenant navigation, form submission, or cleared session must still revalidate.
    expect(invoke(tenantId, "tenant-other")).toBe(true);
    expect(invoke(tenantId, tenantId, "POST")).toBe(true);

    queryClient.removeQueries({ queryKey: teamHubSessionQueryKey });
    expect(invoke(tenantId, tenantId)).toBe(true);
  });
});

function routePaths() {
  const routes = createAppRoutes(
    new QueryClient({ defaultOptions: { queries: { retry: false } } }),
    createTestTeamHubRuntime(),
  );

  return flattenRoutes(routes)
    .map((route) => route.path)
    .filter((path): path is string => typeof path === "string");
}

function flattenRoutes(routes: RouteObject[]): RouteObject[] {
  return routes.flatMap((route) => [
    route,
    ...(route.children ? flattenRoutes(route.children) : []),
  ]);
}
