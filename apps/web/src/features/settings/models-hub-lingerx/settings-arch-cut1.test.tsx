// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { StrictMode } from "react";
import { createMemoryRouter, RouterProvider, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { loadSettingsRoute } from "@/app/routes/settings-route-loaders";
import { ConnectedAppsPage } from "@/features/apps/connected-apps-page";
import {
  InterfaceContext,
  type useInterfaceMode,
} from "@/features/rooms/interface-mode/workspace-context";
import { SettingsLayout } from "@/features/settings/settings-page";
import { SettingsToolDetailPage } from "@/features/settings/tools-lingerx/settings-tool-detail-page";
import { SettingsToolsLayout } from "@/features/settings/tools-lingerx/settings-tools-layout";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { ModelsHubPage, parseModelsHubTab } from "./models-hub-page";
import {
  GatewayHubRedirect,
  SystemModelsHubRedirect,
  TeamBotsEnterpriseRedirect,
} from "./settings-redirects";

const TENANT = "tenant-northstar";

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

function LocationProbe() {
  const location = useLocation();
  return (
    <output data-testid="location">{`${location.pathname}${location.search}${location.hash}`}</output>
  );
}

function makeInterfaceModeValue(simple: boolean) {
  return {
    ComposerTools: () => null,
    Invitation: () => null,
    busy: false,
    choose: vi.fn(),
    completed: vi.fn(),
    createRoom: vi.fn(),
    direct: true,
    explore: vi.fn(),
    inChat: false,
    invitation: undefined,
    invite: vi.fn(),
    markExplored: vi.fn(),
    openActions: vi.fn(),
    openSearch: vi.fn(),
    openSettings: vi.fn(),
    pending: 0,
    preview: false,
    reason: undefined,
    request: undefined,
    returnToChat: vi.fn(),
    rooms: [],
    setRequest: vi.fn(),
    showExplore: false,
    simple,
  } as unknown as NonNullable<ReturnType<typeof useInterfaceMode>>;
}

function renderArchCut1(
  initialEntries: readonly string[],
  options?: {
    readonly enterpriseMode?: boolean;
    readonly simple?: boolean;
  },
) {
  const runtime = createTestTeamHubRuntime();
  runtime.server.on("GET", "/v0/tenants/{tenantId}/enterprise/status", () => ({
    caller_role: options?.enterpriseMode ? "owner" : "member",
    enterprise_mode: Boolean(options?.enterpriseMode),
    strict_airgap: false,
  }));
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/local-computers/{computerId}/privacy-router",
    () => ({
      online: true,
      policy: { mode: "standard" },
      pricing_models: [],
      savings: {
        local_offload_ratio_pct: 0,
        monthKey: "2026-12",
        month_cloud_spent_usd: 0,
        month_saved_usd: 0,
        per_task: [],
        total_cloud_calls: 0,
        total_escalated_calls: 0,
        total_local_calls: 0,
        total_saved_tokens: 0,
      },
      session_audit: {
        allowed_count: 0,
        blocked_count: 0,
        entity_counts: {},
        pseudonymized_count: 0,
        session_id: "sess_demo",
      },
    }),
  );
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/system-model-routes",
    () => ({
      another_me: {
        computer_display_name: "Demo Mac",
        computer_id: "comp-demo",
        local_runtime_type: "codex",
        runtime_model: "gpt-5.3-codex",
        source: "another_me",
      },
      items: [
        {
          effective: {
            computer_display_name: "Demo Mac",
            computer_id: "comp-demo",
            local_runtime_type: "codex",
            runtime_model: "gpt-5.3-codex",
            source: "another_me",
          },
          mode: "follow_another_me",
          workload_kind: "wiki_refresh",
        },
      ],
    }),
  );

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  const router = createMemoryRouter(
    [
      { element: <div>Previous route</div>, path: "/previous" },
      {
        path: "/t/:tenantId/apps",
        element: (
          <>
            <ConnectedAppsPage />
            <LocationProbe />
          </>
        ),
      },
      {
        path: "/t/:tenantId/settings",
        element: (
          <>
            <SettingsLayout />
            <LocationProbe />
          </>
        ),
        children: [
          { path: "general", element: <main>General body</main> },
          { path: "models", element: <ModelsHubPage /> },
          { path: "system-models", element: <SystemModelsHubRedirect /> },
          { path: "gateway", element: <GatewayHubRedirect /> },
          { path: "team-bots", element: <TeamBotsEnterpriseRedirect /> },
          {
            path: "enterprise",
            element: (
              <div data-testid="enterprise-console-target">
                Enterprise Console
              </div>
            ),
          },
          {
            path: "computers",
            element: <main data-testid="computers-target">Computers body</main>,
          },
          {
            path: "modules",
            element: <main data-testid="modules-target">Modules body</main>,
          },
          {
            path: "tools",
            element: <SettingsToolsLayout />,
            children: [
              {
                index: true,
                element: <div data-testid="legacy-tools-index" />,
              },
              { path: ":toolId", element: <SettingsToolDetailPage /> },
            ],
          },
        ],
      },
    ],
    {
      initialEntries: [...initialEntries],
      initialIndex: initialEntries.length - 1,
    },
  );

  const modeValue = makeInterfaceModeValue(Boolean(options?.simple));

  return {
    router,
    runtime,
    ...render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <InterfaceContext value={modeValue}>
              <RouterProvider router={router} />
            </InterfaceContext>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    ),
  };
}

describe("Arch Cut 1: Settings & Tools consolidation, Enterprise Team Bots gate, Models & Routing hub, Everyday Apps", () => {
  it("redirects all 5 retired /settings/tools/* panels preserving query params and hash with single replace history", async () => {
    const cases: readonly [from: string, expected: string][] = [
      [
        `/t/${TENANT}/settings/tools/connectors?source=bookmark#oauth`,
        `/t/${TENANT}/apps?source=bookmark#oauth`,
      ],
      [
        `/t/${TENANT}/settings/tools/web-search?from=legacy#providers`,
        `/t/${TENANT}/apps?from=legacy&tab=web-search#providers`,
      ],
      [
        `/t/${TENANT}/settings/tools/ui-widgets#widgets`,
        `/t/${TENANT}/settings/modules#widgets`,
      ],
      [
        `/t/${TENANT}/settings/tools/browser?computer=comp-1#sites`,
        `/t/${TENANT}/settings/computers?computer=comp-1#sites`,
      ],
      [
        `/t/${TENANT}/settings/tools/computer-use?computer=comp-1#permissions`,
        `/t/${TENANT}/settings/computers?computer=comp-1#permissions`,
      ],
    ];

    for (const [from, expected] of cases) {
      cleanup();
      const { router } = renderArchCut1(["/previous", from]);
      await waitFor(() =>
        expect(screen.getByTestId("location")).toHaveTextContent(expected),
      );
      await router.navigate(-1);
      expect(await screen.findByText("Previous route")).toBeVisible();
    }
  });

  it("renders single-column horizontal tabs on /settings/tools/knowledge-vaults with zero 3rd sidebar and zero macOS permission queries", async () => {
    const { runtime } = renderArchCut1([
      `/t/${TENANT}/settings/tools/knowledge-vaults`,
    ]);

    const subnav = await screen.findByTestId("settings-tools-subnav");
    const layout = screen.getByTestId("settings-tools-layout");
    expect(layout.className).not.toContain("lg:flex-row");
    expect(subnav.className).not.toContain("lg:flex-col");
    expect(subnav.className).not.toContain("lg:w-[200px]");
    expect(subnav.className).not.toContain("xl:w-[212px]");
    expect(
      within(subnav)
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual([
      "Knowledge Vaults",
      "Shared CLI Tools",
      "Credential Vault",
      "DeepSeek Extensions",
    ]);

    await screen.findByTestId("tool-panel-knowledge-vaults");
    const mains = screen.getAllByRole("main");
    expect(mains).toHaveLength(1);
    expect(mains[0]?.querySelector("main")).toBeNull();
    expect(
      runtime.server.requestsTo(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/permissions",
      ),
    ).toHaveLength(0);
  });

  it("gates Team Bots out of personal Settings sidebar and redirects /settings/team-bots to /settings/enterprise?tab=team-bots", async () => {
    const loaded = await loadSettingsRoute("team-bots");
    expect(loaded.Component).toBe(TeamBotsEnterpriseRedirect);

    renderArchCut1([`/t/${TENANT}/settings/general`], {
      enterpriseMode: false,
    });
    const nav = await screen.findByRole("navigation", {
      name: "Settings sections",
    });
    expect(within(nav).queryByRole("link", { name: "Team Bots" })).toBeNull();
    expect(within(nav).queryByRole("link", { name: "Enterprise" })).toBeNull();
    expect(
      within(nav).queryByRole("link", { name: "Background models" }),
    ).toBeNull();
    expect(
      within(nav).queryByRole("link", { name: "Unified Gateway" }),
    ).toBeNull();

    cleanup();
    const { router } = renderArchCut1([
      "/previous",
      `/t/${TENANT}/settings/team-bots?bot=bot-1#members`,
    ]);
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(
        `/t/${TENANT}/settings/enterprise?bot=bot-1&tab=team-bots#members`,
      ),
    );
    expect(
      await screen.findByTestId("enterprise-console-target"),
    ).toBeVisible();
    await router.navigate(-1);
    expect(await screen.findByText("Previous route")).toBeVisible();
  });

  it("renders ModelsHubPage cleanly in Everyday Mode (zero hub tabs) and Engineering Mode (Models / Background models / Unified Gateway) with strictly one main landmark", async () => {
    expect(parseModelsHubTab(null)).toBe("models");
    expect(parseModelsHubTab("models")).toBe("models");
    expect(parseModelsHubTab("local")).toBe("models");
    expect(parseModelsHubTab("byok")).toBe("models");
    expect(parseModelsHubTab("subscription")).toBe("models");
    expect(parseModelsHubTab("routing")).toBe("routing");
    expect(parseModelsHubTab("gateway")).toBe("gateway");

    expect((await loadSettingsRoute("models")).Component).toBe(ModelsHubPage);
    expect((await loadSettingsRoute("system-models")).Component).toBe(
      SystemModelsHubRedirect,
    );
    expect((await loadSettingsRoute("gateway")).Component).toBe(
      GatewayHubRedirect,
    );

    // Everyday Mode: zero engineering Models & Routing tablist clutter, strictly 1 main.
    renderArchCut1([`/t/${TENANT}/settings/models`], { simple: true });
    expect(await screen.findByTestId("models-hub-page")).toHaveAttribute(
      "data-models-hub-mode",
      "everyday",
    );
    expect(screen.queryByTestId("models-hub-tabs")).toBeNull();
    expect(
      screen.queryByRole("tablist", { name: "Models & Routing" }),
    ).toBeNull();
    await waitFor(() => expect(screen.getAllByRole("main")).toHaveLength(1));
    expect(screen.getAllByRole("main")[0]?.querySelector("main")).toBeNull();

    // Engineering Mode: 3 tabs synced to ?tab=models|routing|gateway, strictly 1 main on every tab.
    cleanup();
    renderArchCut1([`/t/${TENANT}/settings/models`], { simple: false });
    const tablist = await screen.findByRole("tablist", {
      name: "Models & Routing",
    });
    expect(
      within(tablist)
        .getAllByRole("tab")
        .map((tab) => tab.textContent),
    ).toEqual(["Models", "Background models", "Unified Gateway"]);
    expect(
      within(tablist).getByRole("tab", { name: "Models" }),
    ).toHaveAttribute("aria-selected", "true");
    await waitFor(() => expect(screen.getAllByRole("main")).toHaveLength(1));
    expect(screen.getAllByRole("main")[0]?.querySelector("main")).toBeNull();

    // Switch to Background models tab (?tab=routing)
    fireEvent.click(
      within(tablist).getByRole("tab", { name: "Background models" }),
    );
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(
        `/t/${TENANT}/settings/models?tab=routing`,
      ),
    );
    expect(
      await screen.findByRole("heading", { name: "Background models" }),
    ).toBeVisible();
    await waitFor(() => expect(screen.getAllByRole("main")).toHaveLength(1));
    expect(screen.getAllByRole("main")[0]?.querySelector("main")).toBeNull();

    // Switch to Unified Gateway tab (?tab=gateway)
    fireEvent.click(
      within(tablist).getByRole("tab", { name: "Unified Gateway" }),
    );
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(
        `/t/${TENANT}/settings/models?tab=gateway`,
      ),
    );
    expect(
      await screen.findByRole("heading", { name: "Unified Gateway" }),
    ).toBeVisible();
    await waitFor(() => expect(screen.getAllByRole("main")).toHaveLength(1));
    expect(screen.getAllByRole("main")[0]?.querySelector("main")).toBeNull();

    // Legacy /settings/system-models and /settings/gateway redirect cleanly preserving hash.
    cleanup();
    renderArchCut1([`/t/${TENANT}/settings/system-models#token-saving-preset`]);
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(
        `/t/${TENANT}/settings/models?tab=routing#token-saving-preset`,
      ),
    );

    cleanup();
    renderArchCut1([`/t/${TENANT}/settings/gateway#lan`]);
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(
        `/t/${TENANT}/settings/models?tab=gateway#lan`,
      ),
    );
  });

  it("simplifies /t/:tenantId/apps in Everyday Mode by hiding Webhooks and API Keys while keeping consumer connectors and Web search usable", async () => {
    renderArchCut1([`/t/${TENANT}/apps`], { simple: true });

    const searchBox = await screen.findByRole("searchbox", {
      name: "Search connectors",
    });
    const categories = screen.getByRole("group", {
      name: "Connector categories",
    });
    expect(
      within(categories).getByRole("button", { name: "All" }),
    ).toBeVisible();
    expect(
      within(categories).getByRole("button", { name: "Web search" }),
    ).toBeVisible();
    expect(
      within(categories).queryByRole("button", { name: "Webhooks" }),
    ).toBeNull();
    expect(
      screen.queryByRole("region", { name: "Connector provider" }),
    ).toBeNull();
    expect(screen.getByRole("button", { name: "Gmail" })).toBeVisible();

    // Searching developer terms does not surface Webhooks shortcut or API Keys in Everyday Mode.
    fireEvent.change(searchBox, { target: { value: "webhook" } });
    expect(screen.queryByRole("button", { name: "Open webhooks" })).toBeNull();

    fireEvent.change(searchBox, { target: { value: "composio" } });
    expect(
      screen.queryByRole("region", { name: "Connector provider" }),
    ).toBeNull();

    // Direct ?tab=webhooks bookmark in Everyday Mode falls back cleanly to consumer connectors.
    cleanup();
    renderArchCut1([`/t/${TENANT}/apps?tab=webhooks`], { simple: true });
    expect(
      await screen.findByRole("searchbox", { name: "Search connectors" }),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Gmail" })).toBeVisible();
    expect(screen.queryByTestId("webhooks-management-section")).toBeNull();

    // Engineering Mode preserves Webhooks tab and Connector provider / API Keys section.
    cleanup();
    renderArchCut1([`/t/${TENANT}/apps`], { simple: false });
    const engCategories = await screen.findByRole("group", {
      name: "Connector categories",
    });
    expect(
      within(engCategories).getByRole("button", { name: "Webhooks" }),
    ).toBeVisible();
    expect(
      screen.getByRole("region", { name: "Connector provider" }),
    ).toBeVisible();
  });
});
