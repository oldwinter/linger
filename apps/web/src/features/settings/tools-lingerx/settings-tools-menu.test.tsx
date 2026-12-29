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
import { createMemoryRouter, RouterProvider, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { CoreModuleId } from "@/features/core-modules/core-modules";
import {
  CoreModulesProvider,
  type CoreModulesControl,
} from "@/features/core-modules/core-modules-context";
import {
  InterfaceContext,
  type useInterfaceMode,
} from "@/features/rooms/interface-mode/workspace-context";
import { isSearchPlaceVisibleInSimpleMode } from "@/features/search/global-search-model";
import { SettingsLayout } from "@/features/settings/settings-page";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { SettingsToolsLayout } from "./settings-tools-layout";
import { SettingsToolDetailPage } from "./settings-tool-detail-page";

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

function LocationProbe() {
  const location = useLocation();
  return (
    <output data-testid="location">{`${location.pathname}${location.search}`}</output>
  );
}

function renderToolsSettings(
  initialEntry = "/t/tenant-northstar/settings/tools/knowledge-vaults",
  options?: {
    readonly simple?: boolean;
    readonly disabledCoreModules?: readonly CoreModuleId[];
  },
) {
  const runtime = createTestTeamHubRuntime();
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const router = createMemoryRouter(
    [
      {
        path: "/t/:tenantId/apps",
        element: (
          <>
            <main data-testid="apps-target">Apps body</main>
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
          { path: "models", element: <main>Models body</main> },
          { path: "mcp", element: <main>MCP body</main> },
          { path: "skills", element: <div>Skills body</div> },
          { path: "plugins", element: <main>Plugins body</main> },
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
              {
                path: ":toolId",
                element: <SettingsToolDetailPage />,
              },
            ],
          },
        ],
      },
    ],
    { initialEntries: [initialEntry] },
  );

  const simpleValue = options?.simple
    ? ({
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
        simple: true,
      } as unknown as NonNullable<ReturnType<typeof useInterfaceMode>>)
    : null;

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

  let content = <RouterProvider router={router} />;
  if (simpleValue) {
    content = (
      <InterfaceContext value={simpleValue}>{content}</InterfaceContext>
    );
  }
  if (coreModulesOverride) {
    content = (
      <CoreModulesProvider initialOverride={coreModulesOverride}>
        {content}
      </CoreModulesProvider>
    );
  }

  const tree = (
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        {content}
      </TeamHubRuntimeProvider>
    </QueryClientProvider>
  );

  return { runtime, ...render(tree) };
}

describe("Settings Extensions & Tools horizontal single-column navigation", () => {
  it("renders flat primary groups including Extensions (MCP, Skills, Tools) and 4 horizontal Tool tabs with strictly one main landmark", async () => {
    renderToolsSettings("/t/tenant-northstar/settings/tools/knowledge-vaults");

    const primaryNav = await screen.findByRole("navigation", {
      name: "Settings sections",
    });
    expect(
      within(primaryNav).queryByRole("button", { expanded: false }),
    ).toBeNull();
    expect(within(primaryNav).getByText("Extensions")).toBeVisible();
    expect(within(primaryNav).getByText("Devices & Channels")).toBeVisible();
    expect(within(primaryNav).getByText("Preferences & Privacy")).toBeVisible();
    expect(within(primaryNav).getByText("System & Data")).toBeVisible();

    const extensionsGroup = primaryNav.querySelector<HTMLElement>(
      '[data-settings-group="extensions"]',
    );
    expect(extensionsGroup).not.toBeNull();
    expect(
      within(extensionsGroup!)
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual(["MCP", "Skills", "Plugins", "Tools"]);
    expect(
      within(extensionsGroup!).getByRole("link", { name: "Tools" }),
    ).toHaveAttribute("aria-current", "page");

    const subnav = await screen.findByTestId("settings-tools-subnav");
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
    expect(
      within(subnav).getByRole("link", { name: "Knowledge Vaults" }),
    ).toHaveAttribute("aria-current", "page");

    await screen.findByTestId("tool-panel-knowledge-vaults");
    const mains = screen.getAllByRole("main");
    expect(mains).toHaveLength(1);
    expect(mains[0]?.querySelector("main")).toBeNull();
  });

  it("supports keyboard navigation in the Tools horizontal tab strip and resets scrollTop on tool switch", async () => {
    renderToolsSettings("/t/tenant-northstar/settings/tools/knowledge-vaults");

    const subnav = await screen.findByTestId("settings-tools-subnav");
    const first = within(subnav).getByRole("link", {
      name: "Knowledge Vaults",
    });
    const second = within(subnav).getByRole("link", {
      name: "Shared CLI Tools",
    });
    const third = within(subnav).getByRole("link", {
      name: "Credential Vault",
    });
    const last = within(subnav).getByRole("link", {
      name: "DeepSeek Extensions",
    });

    first.focus();
    fireEvent.keyDown(first, { key: "ArrowRight" });
    expect(second).toHaveFocus();

    fireEvent.keyDown(second, { key: "End" });
    expect(last).toHaveFocus();

    fireEvent.keyDown(last, { key: "Home" });
    expect(first).toHaveFocus();

    fireEvent.keyDown(first, { key: "ArrowLeft" });
    expect(last).toHaveFocus();

    const viewport = screen.getByTestId("settings-content-viewport");
    viewport.scrollTop = 360;
    fireEvent.click(third);

    await screen.findByTestId("tool-panel-credential-vault");
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/t/tenant-northstar/settings/tools/credential-vault",
    );
    await waitFor(() => {
      expect(viewport.scrollTop).toBe(0);
    });
    expect(screen.getAllByRole("main")).toHaveLength(1);
  });

  it("indexes active tools in Settings search with breadcrumb labels and navigates directly to the tool", async () => {
    renderToolsSettings("/t/tenant-northstar/settings/general");

    const nav = await screen.findByRole("navigation", {
      name: "Settings sections",
    });
    const searchBox = screen.getByRole("searchbox", { name: "Find settings" });

    fireEvent.change(searchBox, { target: { value: "Keychain" } });
    const result = within(nav).getByRole("link", {
      name: "Tools \u203a Credential Vault",
    });
    expect(result).toHaveAttribute(
      "href",
      "/t/tenant-northstar/settings/tools/credential-vault",
    );

    // IME Escape (keyCode 229) must not clear the search box.
    fireEvent.keyDown(searchBox, {
      key: "Escape",
      isComposing: false,
      keyCode: 229,
    });
    expect(searchBox).toHaveValue("Keychain");

    fireEvent.click(result);
    await screen.findByTestId("tool-panel-credential-vault");
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/t/tenant-northstar/settings/tools/credential-vault",
    );
    expect(searchBox).toHaveValue("");
  });

  it("redirects unknown tool IDs and bare /settings/tools safely to knowledge-vaults", async () => {
    renderToolsSettings("/t/tenant-northstar/settings/tools/does-not-exist");

    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(
        "/t/tenant-northstar/settings/tools/knowledge-vaults",
      ),
    );
    expect(
      await screen.findByTestId("tool-panel-knowledge-vaults"),
    ).toBeVisible();

    cleanup();
    renderToolsSettings("/t/tenant-northstar/settings/tools");
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(
        "/t/tenant-northstar/settings/tools/knowledge-vaults",
      ),
    );
  });

  it("keeps MCP, Skills, and Tools hidden in Everyday Mode and shows restrained switch cue", async () => {
    renderToolsSettings("/t/tenant-northstar/settings/general", {
      simple: true,
    });

    const nav = await screen.findByRole("navigation", {
      name: "Settings sections",
    });
    expect(within(nav).queryByRole("link", { name: "MCP" })).toBeNull();
    expect(within(nav).queryByRole("link", { name: "Skills" })).toBeNull();
    expect(within(nav).queryByRole("link", { name: "Tools" })).toBeNull();
    expect(
      screen.getByTestId("everyday-settings-switch-engineering"),
    ).toBeVisible();
    const hrefs = within(nav)
      .getAllByRole("link")
      .map((link) => link.getAttribute("href"));
    expect(hrefs).toHaveLength(8);
    expect(new Set(hrefs).size).toBe(hrefs.length);
  });

  it("hides MCP, Skills, and Tools from Settings search and Cmd+K places in Everyday Mode (P2-8)", async () => {
    renderToolsSettings("/t/tenant-northstar/settings/general", {
      simple: true,
    });

    const nav = await screen.findByRole("navigation", {
      name: "Settings sections",
    });
    const searchBox = screen.getByRole("searchbox", { name: "Find settings" });

    for (const hiddenQuery of ["mcp", "skill", "tools", "keychain"]) {
      fireEvent.change(searchBox, { target: { value: hiddenQuery } });
      expect(within(nav).queryByRole("link")).toBeNull();
      expect(within(nav).getByRole("status")).toBeVisible();
    }

    // All 8 Everyday settings remain searchable in Everyday Mode.
    fireEvent.change(searchBox, { target: { value: "models" } });
    expect(within(nav).getByRole("link", { name: "Models" })).toBeVisible();
    fireEvent.change(searchBox, { target: { value: "voice" } });
    expect(
      within(nav).getByRole("link", { name: "Voice & Speech" }),
    ).toBeVisible();

    // Cmd+K Simple Mode filter also hides mcp, skills, tools, and all tools-*.
    expect(isSearchPlaceVisibleInSimpleMode("mcp")).toBe(false);
    expect(isSearchPlaceVisibleInSimpleMode("skills")).toBe(false);
    expect(isSearchPlaceVisibleInSimpleMode("tools")).toBe(false);
    expect(isSearchPlaceVisibleInSimpleMode("tools-knowledge-vaults")).toBe(
      false,
    );
    expect(isSearchPlaceVisibleInSimpleMode("models")).toBe(true);

    // Even on a deep-linked expert page (/settings/tools/knowledge-vaults),
    // Everyday Settings search never leaks MCP, Skills, Tools, or sub-tools
    // and displays the restrained engineering-route banner.
    cleanup();
    renderToolsSettings("/t/tenant-northstar/settings/tools/knowledge-vaults", {
      simple: true,
    });
    expect(
      await screen.findByTestId("everyday-settings-engineering-banner"),
    ).toBeVisible();
    const collapsedSearchBox = screen.getByRole("searchbox", {
      name: "Find settings",
    });
    const collapsedNav = screen.getByRole("navigation", {
      name: "Settings sections",
    });
    for (const leakedQuery of ["mcp", "skill", "tools", "Keychain"]) {
      fireEvent.change(collapsedSearchBox, { target: { value: leakedQuery } });
      expect(within(collapsedNav).queryByRole("link")).toBeNull();
    }
  });

  it("supports Pinyin queries and ArrowDown/ArrowUp/Enter keyboard selection in Settings search while guarding IME (P2-9)", async () => {
    renderToolsSettings("/t/tenant-northstar/settings/general");

    const nav = await screen.findByRole("navigation", {
      name: "Settings sections",
    });
    const searchBox = screen.getByRole("searchbox", { name: "Find settings" });

    // Pinyin alias matches secondary tool.
    fireEvent.change(searchBox, { target: { value: "bendizhishiku" } });
    const pinyinMatch = within(nav).getByRole("link", {
      name: "Tools \u203a Knowledge Vaults",
    });
    expect(pinyinMatch).toHaveAttribute("data-search-highlighted", "true");

    // IME Enter (keyCode 229) must NOT navigate.
    fireEvent.keyDown(searchBox, {
      key: "Enter",
      isComposing: false,
      keyCode: 229,
    });
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/t/tenant-northstar/settings/general",
    );

    // Search a multi-hit term ("tools"), cycle highlight with ArrowDown/ArrowUp, then press Enter.
    fireEvent.change(searchBox, { target: { value: "tools" } });
    const matches = within(nav).getAllByRole("link");
    expect(matches.length).toBeGreaterThan(2);
    expect(matches[0]).toHaveAttribute("data-search-highlighted", "true");

    fireEvent.keyDown(searchBox, { key: "ArrowDown" });
    expect(matches[1]).toHaveAttribute("data-search-highlighted", "true");
    fireEvent.keyDown(searchBox, { key: "ArrowDown" });
    expect(matches[2]).toHaveAttribute("data-search-highlighted", "true");
    fireEvent.keyDown(searchBox, { key: "ArrowUp" });
    expect(matches[1]).toHaveAttribute("data-search-highlighted", "true");

    const targetHref = matches[1]!.getAttribute("href");
    fireEvent.keyDown(searchBox, { key: "Enter" });
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(targetHref!),
    );
    expect(searchBox).toHaveValue("");
  });

  it("redirects retired duplicate tool panels cleanly to their canonical routes without mounting retired wrappers", async () => {
    const cases: readonly [from: string, expected: string][] = [
      [
        "/t/tenant-northstar/settings/tools/connectors",
        "/t/tenant-northstar/apps",
      ],
      [
        "/t/tenant-northstar/settings/tools/web-search",
        "/t/tenant-northstar/apps?tab=web-search",
      ],
      [
        "/t/tenant-northstar/settings/tools/ui-widgets",
        "/t/tenant-northstar/settings/modules",
      ],
      [
        "/t/tenant-northstar/settings/tools/browser",
        "/t/tenant-northstar/settings/computers?tab=browser",
      ],
      [
        "/t/tenant-northstar/settings/tools/computer-use",
        "/t/tenant-northstar/settings/computers?tab=computer-use",
      ],
    ];

    for (const [from, expected] of cases) {
      cleanup();
      renderToolsSettings(from);
      await waitFor(() =>
        expect(screen.getByTestId("location")).toHaveTextContent(expected),
      );
    }
  });

  it("blocks connector queries when external-connectors is disabled while keeping Web search reachable inside Tools (P2-1, P3-2)", async () => {
    const { runtime } = renderToolsSettings(
      "/t/tenant-northstar/settings/tools/connectors",
      { disabledCoreModules: ["external-connectors"] },
    );

    const subnav = await screen.findByTestId("settings-tools-subnav");
    expect(
      within(subnav).queryByRole("link", { name: "Connectors & Webhooks" }),
    ).toBeNull();
    // Web search surfaces as a fallback Tools tab when external-connectors is disabled.
    expect(
      within(subnav).getByRole("link", { name: "Web search" }),
    ).toBeVisible();

    // Direct /settings/tools/connectors renders inline disabled gate with strictly 1 main and 0 connector queries.
    expect(
      await screen.findByTestId(
        "tool-module-disabled-gate-external-connectors",
      ),
    ).toBeVisible();
    expect(screen.getAllByRole("main")).toHaveLength(1);
    expect(
      runtime.server.requestsTo("GET", "/v0/external-connections"),
    ).toHaveLength(0);

    // Settings search hides Connectors & Webhooks when disabled.
    const searchBox = screen.getByRole("searchbox", { name: "Find settings" });
    fireEvent.change(searchBox, { target: { value: "lianjieqi" } });
    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    expect(
      within(nav).queryByRole("link", {
        name: "Tools \u203a Connectors & Webhooks",
      }),
    ).toBeNull();

    // Switching to Web search stays inside Tools instead of redirecting to /apps.
    fireEvent.click(within(subnav).getByRole("link", { name: "Web search" }));
    expect(await screen.findByTestId("tool-panel-web-search")).toBeVisible();
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/t/tenant-northstar/settings/tools/web-search",
    );
    expect(screen.getAllByRole("main")).toHaveLength(1);
  });
});
