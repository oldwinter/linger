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
import { StrictMode, Suspense, useState } from "react";
import { createMemoryRouter, RouterProvider, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { loadSettingsRoute } from "@/app/routes/settings-route-loaders";
import { ConnectedAppsPage } from "@/features/apps/connected-apps-page";
import { CoreModuleRouteGate } from "@/features/core-modules/core-module-route-gate";
import {
  CORE_MODULE_IDS,
  type CoreModuleAvailability,
  type CoreModuleId,
  type CoreModuleRuntimeStatus,
} from "@/features/core-modules/core-modules";
import {
  CoreModulesProvider,
  type CoreModulesControl,
} from "@/features/core-modules/core-modules-context";
import { CoreModulesSettingsPage } from "@/features/core-modules/core-modules-settings-page";
import { EnterpriseSettingsPage } from "@/features/enterprise/enterprise-settings-page";
import { ComputersPage } from "@/features/local-computer/computers-page";
import { writeLastModelsComputer } from "@/features/local-models/last-models-computer";
import {
  InterfaceContext,
  type useInterfaceMode,
} from "@/features/rooms/interface-mode/workspace-context";
import { SettingsLayout } from "@/features/settings/settings-page";
import { ExtensionsHubPage } from "@/features/settings/tools-lingerx/extensions-hub-page";
import { SettingsToolDetailPage } from "@/features/settings/tools-lingerx/settings-tool-detail-page";
import { SettingsToolsLayout } from "@/features/settings/tools-lingerx/settings-tools-layout";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { ModelsHubPage, parseModelsHubTab } from "./models-hub-page";
import {
  ConnectedAppsExtensionsRedirect,
  GatewayHubRedirect,
  SystemModelsHubRedirect,
  TeamBotsEnterpriseRedirect,
} from "./settings-redirects";

const TENANT = "tenant-northstar";

afterEach(() => {
  cleanup();
  localStorage.clear();
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
  vi.restoreAllMocks();
});

function LocationProbe() {
  const location = useLocation();
  return (
    <output data-testid="location">{`${location.pathname}${location.search}${location.hash}`}</output>
  );
}

function StatefulInterfaceProvider({
  children,
  initialSimple,
  onChoose,
}: {
  readonly children: React.ReactNode;
  readonly initialSimple: boolean;
  readonly onChoose?: (next: "simple" | "expert") => void;
}) {
  const [simple, setSimple] = useState(initialSimple);
  const value = {
    ComposerTools: () => null,
    Invitation: () => null,
    busy: false,
    choose: (next: "simple" | "expert") => {
      onChoose?.(next);
      setSimple(next === "simple");
    },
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

  return <InterfaceContext value={value}>{children}</InterfaceContext>;
}

function renderArchCut1(
  initialEntries: readonly string[],
  options?: {
    readonly disabledCoreModules?: readonly CoreModuleId[];
    readonly enterpriseMode?: boolean;
    readonly failConnectorQueries?: boolean;
    readonly failDevicesQueries?: boolean;
    readonly simple?: boolean;
    readonly unconfiguredComposio?: { readonly canSave: boolean };
    readonly useRealCoreModulesProvider?: boolean;
    readonly wrapAppsWithRouteGate?: boolean;
  },
) {
  const runtime = createTestTeamHubRuntime();
  let siteGrants = [
    {
      agent_actor_id: "agent-research",
      agent_display_name: "Researcher",
      created_at: "2026-12-20T09:00:00Z",
      id: "grant-docs-1",
      scope: "always" as const,
      site_domain: "docs.example.com",
    },
  ];
  const revokeSiteSpy = vi.fn(({ params }: { params: { grantId: string } }) => {
    siteGrants = siteGrants.filter((item) => item.id !== params.grantId);
    return new Response(null, { status: 204 });
  });

  runtime.server.on("GET", "/v0/tenants/{tenantId}/enterprise/status", () => ({
    caller_role: options?.enterpriseMode ? "owner" : "member",
    enterprise_mode: Boolean(options?.enterpriseMode),
    strict_airgap: false,
  }));
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/enterprise/security-policy",
    () => ({
      airgap_zero_egress: false,
      allow_web_search: true,
    }),
  );
  runtime.server.on("GET", "/v0/web-search/site-authorizations", () => ({
    items: siteGrants,
  }));
  runtime.server.on(
    "DELETE",
    "/v0/web-search/site-authorizations/{grantId}",
    revokeSiteSpy as never,
  );
  let allowProviderOpen = false;
  let localSearchConfig = {
    available_engines: [
      "google",
      "bing",
      "baidu",
      "brave_web",
      "sogou",
      "yahoo",
      "yandex",
    ] as const,
    available_free_sources: ["duckduckgo", "you"] as const,
    enabled: true,
    free_sources: ["duckduckgo"] as const,
    limit: 10,
    max_engines: 7,
    sources: ["google", "bing"] as const,
  };
  const localSearchPutSpy = vi.fn(
    ({ body }: { body: Record<string, unknown> }) => {
      localSearchConfig = {
        ...localSearchConfig,
        ...(body as Partial<typeof localSearchConfig>),
      };
      return localSearchConfig;
    },
  );
  const webSearchSettingsPutSpy = vi.fn(
    ({ body }: { body: { allow_provider_open?: boolean } }) => {
      allowProviderOpen = Boolean(body.allow_provider_open);
      return { allow_provider_open: allowProviderOpen };
    },
  );
  runtime.server.on("GET", "/v0/web-search/backends", () => ({
    ...runtime.seed.webSearch,
    allow_provider_open: allowProviderOpen,
    local_search: localSearchConfig,
  }));
  runtime.server.on(
    "PUT",
    "/v0/web-search/local-search",
    localSearchPutSpy as never,
  );
  runtime.server.on(
    "PUT",
    "/v0/web-search/settings",
    webSearchSettingsPutSpy as never,
  );
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/local-computers/{computerId}/model-source",
    ({ params }) => ({
      computer_id: params.computerId,
      online: true,
      status: {
        byok: { configured: false, key_saved: false },
        mode: "local",
        runtime: "pi",
        runtime_model: "qwen-local",
      },
      viewer_is_owner: true,
    }),
  );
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

  if (options?.failDevicesQueries) {
    runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () =>
      teamHubErrorResponse(500, "INTERNAL_ERROR", "computers down"),
    );
    runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () =>
      teamHubErrorResponse(500, "INTERNAL_ERROR", "agents down"),
    );
  }
  runtime.server.on("GET", "/v0/tenants/{tenantId}/mcp-servers", () => ({
    servers: [],
  }));

  if (options?.failConnectorQueries) {
    vi.spyOn(runtime.client, "listExternalApps").mockRejectedValue(
      new Error("Connectors catalog temporarily unavailable"),
    );
    vi.spyOn(runtime.client, "listExternalConnections").mockRejectedValue(
      new Error("External connections temporarily unavailable"),
    );
  } else if (options?.unconfiguredComposio) {
    const canSave = options.unconfiguredComposio.canSave;
    const origListApps = runtime.client.listExternalApps.bind(runtime.client);
    vi.spyOn(runtime.client, "listExternalApps").mockImplementation(
      async () => {
        const base = await origListApps();
        return {
          ...base,
          provider_configured: false,
          provider_key: { can_save: canSave, source: "none" as const },
        };
      },
    );
  }

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  const appsElement = options?.wrapAppsWithRouteGate ? (
    <CoreModuleRouteGate moduleId="external-connectors">
      <ConnectedAppsPage />
    </CoreModuleRouteGate>
  ) : (
    <ConnectedAppsPage />
  );

  const router = createMemoryRouter(
    [
      { element: <div>Previous route</div>, path: "/previous" },
      {
        path: "/t/:tenantId/apps",
        element: (
          <>
            {appsElement}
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
          { path: "extensions", element: <ExtensionsHubPage /> },
          {
            path: "connected-apps",
            element: <ConnectedAppsExtensionsRedirect />,
          },
          { path: "models", element: <ModelsHubPage /> },
          { path: "system-models", element: <SystemModelsHubRedirect /> },
          { path: "gateway", element: <GatewayHubRedirect /> },
          { path: "team-bots", element: <TeamBotsEnterpriseRedirect /> },
          {
            path: "enterprise",
            element: (
              <Suspense fallback={<div>Loading enterprise</div>}>
                <EnterpriseSettingsPage />
              </Suspense>
            ),
          },
          {
            path: "computers",
            element: (
              <Suspense fallback={<div>Loading computers</div>}>
                <ComputersPage />
              </Suspense>
            ),
          },
          {
            path: "modules",
            element: (
              <Suspense fallback={<div>Loading modules</div>}>
                <CoreModulesSettingsPage />
              </Suspense>
            ),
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

  const disabledSet = new Set<CoreModuleId>(options?.disabledCoreModules ?? []);
  const coreModulesOverride: Partial<CoreModulesControl> | undefined =
    options?.disabledCoreModules
      ? {
          disabledIds: [...disabledSet],
          disabledSet,
          isEnabled: (id: CoreModuleId) => !disabledSet.has(id),
          isJumpPlaceVisible: (placeId: string) =>
            !(
              disabledSet.has("external-connectors") &&
              (placeId === "connectors" ||
                placeId === "services" ||
                placeId === "tools-connectors")
            ),
        }
      : undefined;

  const chooseSpy = vi.fn();
  let inner = (
    <StatefulInterfaceProvider
      initialSimple={Boolean(options?.simple)}
      onChoose={chooseSpy}
    >
      <RouterProvider router={router} />
    </StatefulInterfaceProvider>
  );
  if (options?.useRealCoreModulesProvider) {
    inner = (
      <CoreModulesProvider accountId="acct-cold-desktop">
        {inner}
      </CoreModulesProvider>
    );
  } else if (coreModulesOverride) {
    inner = (
      <CoreModulesProvider initialOverride={coreModulesOverride}>
        {inner}
      </CoreModulesProvider>
    );
  }

  return {
    chooseSpy,
    localSearchPutSpy,
    revokeSiteSpy,
    router,
    runtime,
    webSearchSettingsPutSpy,
    ...render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            {inner}
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    ),
  };
}

describe("Arch Cut 1: Settings & Tools consolidation, Enterprise Team Bots gate, Models & Routing hub, Everyday Apps", () => {
  it("redirects all 5 retired /settings/tools/* panels to real destination routes preserving query params, hash, and single replace history (P1-1, P3-2)", async () => {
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
        `/t/${TENANT}/settings/tools/browser?computer=computer-jenny-mac#sites`,
        `/t/${TENANT}/settings/computers?computer=computer-jenny-mac&tab=browser#sites`,
      ],
      [
        `/t/${TENANT}/settings/tools/computer-use?computer=computer-jenny-mac#permissions`,
        `/t/${TENANT}/settings/computers?computer=computer-jenny-mac&tab=computer-use#permissions`,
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

  it("preserves Browser site authorizations and Computer Use safety controls on /settings/computers tabs in both Everyday and Engineering modes with history Back support (P1-1)", async () => {
    // 1. /settings/tools/browser -> /settings/computers?tab=browser renders real website authorizations & revoke flow.
    const browserView = renderArchCut1(
      ["/previous", `/t/${TENANT}/settings/tools/browser`],
      { simple: true },
    );
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(
        `/t/${TENANT}/settings/computers?tab=browser`,
      ),
    );
    expect(await screen.findByTestId("tool-panel-browser")).toBeVisible();
    const grantRow = await screen.findByTestId(
      "browser-site-auth-row-grant-docs-1",
    );
    expect(grantRow).toHaveTextContent("docs.example.com");
    expect(screen.getAllByRole("main")).toHaveLength(1);
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);

    // Revoke website authorization end-to-end inside Computers -> Browser tab.
    fireEvent.click(
      screen.getByTestId("browser-site-auth-revoke-grant-docs-1"),
    );
    const confirmDialog = await screen.findByRole("dialog", {
      name: "Revoke access to docs.example.com?",
    });
    fireEvent.click(
      within(confirmDialog).getByRole("button", { name: "Revoke" }),
    );
    await waitFor(() =>
      expect(browserView.revokeSiteSpy).toHaveBeenCalledTimes(1),
    );

    // 2. Switch to Computer use tab via tablist (pushes history), verify real takeover, blocked-apps, and Point & Chat controls.
    const tabs = screen.getByRole("tablist", { name: "Computers sections" });
    expect(
      within(tabs)
        .getAllByRole("tab")
        .map((tab) => tab.textContent),
    ).toEqual(["Devices", "Browser", "Computer use"]);
    fireEvent.click(within(tabs).getByRole("tab", { name: "Computer use" }));
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(
        `/t/${TENANT}/settings/computers?tab=computer-use`,
      ),
    );
    expect(await screen.findByTestId("tool-panel-computer-use")).toBeVisible();
    expect(
      await screen.findByTestId("cua-human-takeover-settings"),
    ).toBeVisible();
    expect(await screen.findByTestId("cua-blocked-apps-section")).toBeVisible();
    expect(
      await screen.findByTestId("tool-computer-use-point-chat-web-note"),
    ).toBeVisible();
    expect(screen.getAllByRole("main")).toHaveLength(1);
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);

    // 3. Switch to Devices tab, then step Back through computer-use -> browser cleanly.
    fireEvent.click(within(tabs).getByRole("tab", { name: "Devices" }));
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(
        `/t/${TENANT}/settings/computers`,
      ),
    );
    await browserView.router.navigate(-1);
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(
        `/t/${TENANT}/settings/computers?tab=computer-use`,
      ),
    );
    await browserView.router.navigate(-1);
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(
        `/t/${TENANT}/settings/computers?tab=browser`,
      ),
    );

    // 4. Invalid ?tab=bogus canonicalizes cleanly via replace without breaking Back.
    cleanup();
    const invalidView = renderArchCut1([
      "/previous",
      `/t/${TENANT}/settings/computers?tab=bogus`,
    ]);
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(
        `/t/${TENANT}/settings/computers`,
      ),
    );
    await invalidView.router.navigate(-1);
    expect(await screen.findByText("Previous route")).toBeVisible();
  });

  it("exposes Local Search & Provider-Reading controls on /apps?tab=web-search and keeps Web Search reachable inside Tools when external-connectors is disabled (P2-1)", async () => {
    // (i) external-connectors enabled: /settings/tools/web-search -> /apps?tab=web-search with full Local Search + Provider-Reading controls.
    const appsSearch = renderArchCut1([
      `/t/${TENANT}/settings/tools/web-search`,
    ]);
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(
        `/t/${TENANT}/apps?tab=web-search`,
      ),
    );
    expect(
      await screen.findByTestId("web-search-preferences-sections"),
    ).toBeVisible();
    expect(
      await screen.findByTestId("web-search-local-enabled-toggle"),
    ).toBeVisible();
    const saveBtn = screen.getByTestId("web-search-local-save-btn");
    fireEvent.click(screen.getByTestId("web-search-engine-baidu"));
    await waitFor(() => expect(saveBtn).toBeEnabled());
    fireEvent.click(saveBtn);
    await waitFor(() =>
      expect(appsSearch.localSearchPutSpy).toHaveBeenCalledTimes(1),
    );

    const readingToggle = screen.getByTestId(
      "web-search-allow-provider-open-toggle",
    );
    expect(readingToggle).toBeVisible();
    fireEvent.click(readingToggle);
    const confirmReading = await screen.findByRole("dialog", {
      name: "Allow third-party webpage reading fallback?",
    });
    fireEvent.click(
      within(confirmReading).getByRole("button", { name: "Enable fallback" }),
    );
    await waitFor(() =>
      expect(appsSearch.webSearchSettingsPutSpy).toHaveBeenCalledTimes(1),
    );

    // (ii) external-connectors disabled: /settings/tools/web-search stays in Tools and renders ToolWebSearchPanel inline.
    cleanup();
    renderArchCut1([`/t/${TENANT}/settings/tools/web-search`], {
      disabledCoreModules: ["external-connectors"],
    });
    expect(await screen.findByTestId("tool-panel-web-search")).toBeVisible();
    expect(screen.getByTestId("location")).toHaveTextContent(
      `/t/${TENANT}/settings/tools/web-search`,
    );
    const subnav = screen.getByTestId("settings-tools-subnav");
    expect(
      within(subnav).getByRole("link", { name: "Web search" }),
    ).toHaveAttribute("aria-current", "page");
    expect(
      await screen.findByTestId("web-search-local-enabled-toggle"),
    ).toBeVisible();
    expect(
      await screen.findByTestId("web-search-allow-provider-open-toggle"),
    ).toBeVisible();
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

  it("gates Team Bots out of personal Settings sidebar and redirects /settings/team-bots to real Enterprise Console (P3-2)", async () => {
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
    const { router } = renderArchCut1(
      ["/previous", `/t/${TENANT}/settings/team-bots?bot=bot-1#members`],
      { enterpriseMode: false },
    );
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(
        `/t/${TENANT}/settings/enterprise?bot=bot-1&tab=team-bots#members`,
      ),
    );
    await router.navigate(-1);
    expect(await screen.findByText("Previous route")).toBeVisible();
  });

  it("pushes browser Back history on ModelsHubPage tab clicks, blocks unsaved BYOK drafts across tab switches, and shows Everyday notice banner for routing/gateway deep links (P2-3, P2-4, P2-5)", async () => {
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

    // 1. Everyday Mode on base /settings/models: zero hub tabs and zero banner.
    renderArchCut1([`/t/${TENANT}/settings/models`], { simple: true });
    expect(await screen.findByTestId("models-hub-page")).toHaveAttribute(
      "data-models-hub-mode",
      "everyday",
    );
    expect(screen.queryByTestId("models-hub-tabs")).toBeNull();
    expect(
      screen.queryByTestId("models-hub-everyday-engineering-banner"),
    ).toBeNull();
    await waitFor(() => expect(screen.getAllByRole("main")).toHaveLength(1));

    // 2. Everyday Mode deep link to /settings/system-models (?tab=routing): shows restrained banner + one-click switch reveals routing tab (P2-5).
    cleanup();
    const everydayRouting = renderArchCut1(
      [`/t/${TENANT}/settings/system-models`],
      { simple: true },
    );
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(
        `/t/${TENANT}/settings/models?tab=routing`,
      ),
    );
    const routingBanner = await screen.findByTestId(
      "models-hub-everyday-engineering-banner",
    );
    expect(routingBanner).toHaveTextContent(
      "Background models routing is an Engineering Mode view.",
    );
    fireEvent.click(
      screen.getByTestId("models-hub-everyday-switch-engineering"),
    );
    expect(everydayRouting.chooseSpy).toHaveBeenCalledWith("expert");
    expect(await screen.findByTestId("models-hub-page")).toHaveAttribute(
      "data-models-hub-mode",
      "engineering",
    );
    expect(
      await screen.findByRole("heading", { name: "Background models" }),
    ).toBeVisible();

    // 3. Everyday Mode deep link to /settings/gateway (?tab=gateway): shows restrained banner + one-click switch reveals gateway tab (P2-5).
    cleanup();
    renderArchCut1([`/t/${TENANT}/settings/gateway`], { simple: true });
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(
        `/t/${TENANT}/settings/models?tab=gateway`,
      ),
    );
    expect(
      await screen.findByTestId("models-hub-everyday-engineering-banner"),
    ).toHaveTextContent("Unified Gateway is an Engineering Mode view.");
    fireEvent.click(
      screen.getByTestId("models-hub-everyday-switch-engineering"),
    );
    expect(
      await screen.findByRole("heading", { name: "Unified Gateway" }),
    ).toBeVisible();

    // 4. Engineering Mode tab clicks push history entries so browser Back walks back cleanly (P2-4).
    cleanup();
    const historyView = renderArchCut1([`/t/${TENANT}/settings/models`], {
      simple: false,
    });
    const tablist = await screen.findByRole("tablist", {
      name: "Models & Routing",
    });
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

    await historyView.router.navigate(-1);
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(
        `/t/${TENANT}/settings/models?tab=routing`,
      ),
    );
    await historyView.router.navigate(-1);
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(
        `/t/${TENANT}/settings/models`,
      ),
    );

    // 5. Unsaved BYOK draft triggers blocker on switching to ?tab=routing and preserves draft on Cancel (P2-3).
    const sourceTabs = await screen.findByRole("tablist", {
      name: "Model source",
    });
    fireEvent.click(within(sourceTabs).getByRole("tab", { name: "BYOK" }));
    const apiUrl = await screen.findByLabelText("API URL");
    fireEvent.change(apiUrl, {
      target: { value: "https://api.unsaved.test/v1/chat/completions" },
    });

    const hubTabs = screen.getByRole("tablist", { name: "Models & Routing" });
    fireEvent.click(
      within(hubTabs).getByRole("tab", { name: "Background models" }),
    );
    const discardDialog = await screen.findByRole("dialog", {
      name: "Discard unsaved changes?",
    });
    fireEvent.click(
      within(discardDialog).getByRole("button", { name: "Cancel" }),
    );
    expect(screen.getByTestId("location")).toHaveTextContent(
      `/t/${TENANT}/settings/models`,
    );
    expect(screen.getByLabelText("API URL")).toHaveValue(
      "https://api.unsaved.test/v1/chat/completions",
    );

    // Confirming Discard proceeds cleanly to ?tab=gateway.
    fireEvent.click(
      within(hubTabs).getByRole("tab", { name: "Unified Gateway" }),
    );
    const secondDiscard = await screen.findByRole("dialog", {
      name: "Discard unsaved changes?",
    });
    fireEvent.click(
      within(secondDiscard).getByRole("button", { name: "Discard" }),
    );
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(
        `/t/${TENANT}/settings/models?tab=gateway`,
      ),
    );
  });

  it("simplifies /t/:tenantId/apps in Everyday Mode and never surfaces Composio API-key setup modal on card Connect or ?app=slack (P2-6)", async () => {
    // 1. Everyday Mode with unconfigured Composio + can_save: true -> zero API-key modal on card Connect.
    renderArchCut1([`/t/${TENANT}/apps`], {
      simple: true,
      unconfiguredComposio: { canSave: true },
    });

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
    expect(
      await screen.findByTestId("everyday-apps-setup-banner"),
    ).toBeVisible();

    fireEvent.click(
      await screen.findByRole("button", { name: "Connect Slack" }),
    );
    expect(screen.queryByLabelText("Composio API key")).toBeNull();
    expect(screen.queryByRole("dialog", { name: "Connect Slack" })).toBeNull();
    expect(
      await screen.findByTestId("everyday-connector-setup-guidance"),
    ).toBeVisible();
    expect(
      screen.getByTestId("everyday-connector-switch-engineering"),
    ).toBeVisible();

    // Searching developer terms does not surface Webhooks shortcut or API Keys in Everyday Mode.
    fireEvent.change(searchBox, { target: { value: "webhook" } });
    expect(screen.queryByRole("button", { name: "Open webhooks" })).toBeNull();

    // 2. Everyday Mode deep link /apps?app=slack with !configured && can_save -> Connect inside AppManageDialog never opens Composio API-key modal.
    cleanup();
    renderArchCut1([`/t/${TENANT}/apps?app=slack`], {
      simple: true,
      unconfiguredComposio: { canSave: true },
    });
    const detailsDialog = await screen.findByRole("dialog", { name: "Slack" });
    fireEvent.click(
      within(detailsDialog).getByRole("button", { name: "Connect Slack" }),
    );
    expect(screen.queryByLabelText("Composio API key")).toBeNull();
    expect(screen.queryByRole("dialog", { name: "Connect Slack" })).toBeNull();
    expect(
      within(detailsDialog).getByTestId("everyday-connector-setup-guidance"),
    ).toBeVisible();

    // 3. Everyday Mode with !configured && !can_save -> calm read-only guidance without switch CTA or raw env var.
    cleanup();
    renderArchCut1([`/t/${TENANT}/apps?app=slack`], {
      simple: true,
      unconfiguredComposio: { canSave: false },
    });
    const readOnlyDialog = await screen.findByRole("dialog", { name: "Slack" });
    fireEvent.click(
      within(readOnlyDialog).getByRole("button", { name: "Connect Slack" }),
    );
    const readOnlyGuidance = within(readOnlyDialog).getByTestId(
      "everyday-connector-setup-guidance",
    );
    expect(readOnlyGuidance).toHaveTextContent(
      "Ask a workspace administrator to finish setup.",
    );
    expect(readOnlyGuidance).not.toHaveTextContent("COMPOSIO_API_KEY");
    expect(
      within(readOnlyDialog).queryByTestId(
        "everyday-connector-switch-engineering",
      ),
    ).toBeNull();

    // 4. Direct ?tab=webhooks bookmark in Everyday Mode falls back cleanly to consumer connectors.
    cleanup();
    renderArchCut1([`/t/${TENANT}/apps?tab=webhooks`], { simple: true });
    expect(
      await screen.findByRole("searchbox", { name: "Search connectors" }),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Gmail" })).toBeVisible();
    expect(screen.queryByTestId("webhooks-management-section")).toBeNull();

    // 5. Engineering Mode preserves Webhooks tab and Connector provider / API Keys section.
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

  it("keeps Computers Browser site-grant revocation working when Devices inventory/agents queries fail (R2 P2-1)", async () => {
    const view = renderArchCut1(
      [`/t/${TENANT}/settings/computers?tab=browser`],
      { failDevicesQueries: true },
    );

    expect(await screen.findByTestId("tool-panel-browser")).toBeVisible();
    const grantRow = await screen.findByTestId(
      "browser-site-auth-row-grant-docs-1",
    );
    expect(grantRow).toHaveTextContent("docs.example.com");

    // Revoking website authorization still works cleanly when Devices queries return 500.
    fireEvent.click(
      screen.getByTestId("browser-site-auth-revoke-grant-docs-1"),
    );
    const confirmDialog = await screen.findByRole("dialog", {
      name: "Revoke access to docs.example.com?",
    });
    fireEvent.click(
      within(confirmDialog).getByRole("button", { name: "Revoke" }),
    );
    await waitFor(() => expect(view.revokeSiteSpy).toHaveBeenCalledTimes(1));
    expect(screen.getAllByRole("main")).toHaveLength(1);
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
  });

  it("carries the displayed Devices computer ID in ?computer= when switching to Computer use or Browser tabs (R2 P2-2)", async () => {
    // Seed a different last-visited Models computer while the active Desktop
    // host resolves to Jenny's Mac so Computers displays Jenny's Mac without a
    // ?computer= param and must carry it when switching tabs.
    writeLastModelsComputer(TENANT, "computer-offline-lab");
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      computer: {
        getStatus: vi.fn(async () => ({ computerId: "computer-jenny-mac" })),
        onStatus: vi.fn(() => () => undefined),
      },
    };

    renderArchCut1([`/t/${TENANT}/settings/computers`]);
    expect(
      await screen.findByRole("region", { name: "Jenny's Mac details" }),
    ).toBeVisible();

    const tabs = screen.getByRole("tablist", { name: "Computers sections" });
    fireEvent.click(within(tabs).getByRole("tab", { name: "Computer use" }));

    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(
        `/t/${TENANT}/settings/computers?tab=computer-use&computer=computer-jenny-mac`,
      ),
    );
    expect(await screen.findByTestId("tool-panel-computer-use")).toBeVisible();

    // Switching back to Devices and then to Browser also preserves computer-jenny-mac.
    fireEvent.click(within(tabs).getByRole("tab", { name: "Devices" }));
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(
        `/t/${TENANT}/settings/computers?computer=computer-jenny-mac`,
      ),
    );
    fireEvent.click(within(tabs).getByRole("tab", { name: "Browser" }));
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(
        `/t/${TENANT}/settings/computers?computer=computer-jenny-mac&tab=browser`,
      ),
    );
  });

  it("keeps Local Search & Provider-Reading preferences rendered and preserves drafts on /apps?tab=web-search even when Connector queries fail or filters empty search backends (R2 P2-3, P3-2)", async () => {
    const view = renderArchCut1([`/t/${TENANT}/apps?tab=web-search`], {
      failConnectorQueries: true,
    });

    // Connector catalog/connections failure must NOT replace ?tab=web-search with connectorsUnavailable.
    expect(
      await screen.findByTestId("web-search-preferences-sections"),
    ).toBeVisible();
    expect(
      await screen.findByTestId("web-search-local-enabled-toggle"),
    ).toBeVisible();
    expect(
      await screen.findByTestId("web-search-allow-provider-open-toggle"),
    ).toBeVisible();

    // Make an unsaved Local Search edit, then filter search backends to empty and toggle Connected only.
    const baiduBtn = screen.getByTestId("web-search-engine-baidu");
    expect(baiduBtn).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(baiduBtn);
    expect(baiduBtn).toHaveAttribute("aria-pressed", "true");

    const searchBox = screen.getByRole("searchbox", {
      name: "Search connectors",
    });
    fireEvent.change(searchBox, { target: { value: "zzz-no-match" } });
    fireEvent.click(screen.getByRole("switch", { name: "Connected only" }));

    // Preferences remain mounted and keep the unsaved Baidu selection intact, ready to save.
    expect(screen.getByTestId("web-search-engine-baidu")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    const saveBtn = screen.getByTestId("web-search-local-save-btn");
    await waitFor(() => expect(saveBtn).toBeEnabled());
    fireEvent.click(saveBtn);
    await waitFor(() =>
      expect(view.localSearchPutSpy).toHaveBeenCalledTimes(1),
    );
  });

  it("waits for cold Desktop core-modules hydration on /settings/tools/web-search and redirects /apps?tab=web-search back to Tools when external-connectors resolves disabled (R2 P2-4)", async () => {
    // 1. Cold Desktop start with empty localStorage and deferred desktop coreModules.getState() resolving disabled.
    let resolveDesktopState!: (state: {
      disabledIds: readonly CoreModuleId[];
      statuses: Readonly<Record<CoreModuleId, CoreModuleRuntimeStatus>>;
      availability: Readonly<Record<CoreModuleId, CoreModuleAvailability>>;
    }) => void;
    const getStatePromise = new Promise<{
      disabledIds: readonly CoreModuleId[];
      statuses: Readonly<Record<CoreModuleId, CoreModuleRuntimeStatus>>;
      availability: Readonly<Record<CoreModuleId, CoreModuleAvailability>>;
    }>((resolve) => {
      resolveDesktopState = resolve;
    });

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      coreModules: {
        getState: vi.fn(() => getStatePromise),
        onState: vi.fn(() => () => undefined),
        resetDefaults: vi.fn(async () => ({
          availability: Object.fromEntries(
            CORE_MODULE_IDS.map((id) => [id, "available"]),
          ),
          disabledIds: [],
          statuses: Object.fromEntries(
            CORE_MODULE_IDS.map((id) => [id, "running"]),
          ),
        })),
        setEnabled: vi.fn(),
      },
    };

    renderArchCut1([`/t/${TENANT}/settings/tools/web-search`], {
      useRealCoreModulesProvider: true,
      wrapAppsWithRouteGate: true,
    });

    // While unhydrated, MUST stay on /settings/tools/web-search instead of prematurely redirecting to /apps.
    expect(screen.getByTestId("location")).toHaveTextContent(
      `/t/${TENANT}/settings/tools/web-search`,
    );
    expect(
      screen.queryByTestId("core-module-gate-external-connectors"),
    ).toBeNull();

    // Resolve Desktop state with external-connectors disabled -> renders ToolWebSearchPanel inline, never stranded.
    resolveDesktopState({
      availability: Object.fromEntries(
        CORE_MODULE_IDS.map((id) => [id, "available"]),
      ) as Record<CoreModuleId, CoreModuleAvailability>,
      disabledIds: ["external-connectors"],
      statuses: Object.fromEntries(
        CORE_MODULE_IDS.map((id) => [
          id,
          id === "external-connectors" ? "off" : "running",
        ]),
      ) as Record<CoreModuleId, CoreModuleRuntimeStatus>,
    });

    expect(await screen.findByTestId("tool-panel-web-search")).toBeVisible();
    expect(screen.getByTestId("location")).toHaveTextContent(
      `/t/${TENANT}/settings/tools/web-search`,
    );
    expect(
      screen.queryByTestId("core-module-gate-external-connectors"),
    ).toBeNull();

    // 2. Direct /apps?tab=web-search when external-connectors is disabled redirects back to Tools instead of gating.
    cleanup();
    delete (window as { lingerDesktop?: unknown }).lingerDesktop;
    renderArchCut1([`/t/${TENANT}/apps?tab=web-search&source=bookmark#local`], {
      disabledCoreModules: ["external-connectors"],
      wrapAppsWithRouteGate: true,
    });
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(
        `/t/${TENANT}/settings/tools/web-search?source=bookmark#local`,
      ),
    );
    expect(await screen.findByTestId("tool-panel-web-search")).toBeVisible();
  });

  it("redirects legacy /settings/connected-apps into Extensions Hub using ?section=connected-apps while preserving inbound ?tab= category filters, hash, single replace history, and external-connectors core-module gating (Slice E1)", async () => {
    const { router } = renderArchCut1([
      "/previous",
      `/t/${TENANT}/settings/connected-apps?tab=calendar&source=bookmark#oauth`,
    ]);
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(
        `/t/${TENANT}/settings/extensions?tab=calendar&source=bookmark&section=connected-apps#oauth`,
      ),
    );
    expect(await screen.findByTestId("extensions-hub-page")).toBeVisible();
    await router.navigate(-1);
    expect(await screen.findByText("Previous route")).toBeVisible();

    // When external-connectors core module is disabled, /settings/connected-apps
    // falls back to Extensions Enabled and never bypasses the gate.
    cleanup();
    renderArchCut1([`/t/${TENANT}/settings/connected-apps?source=bookmark`], {
      disabledCoreModules: ["external-connectors"],
    });
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(
        `/t/${TENANT}/settings/extensions?source=bookmark`,
      ),
    );
    expect(
      await screen.findByTestId("extensions-hub-enabled-panel"),
    ).toBeVisible();
  });
});
