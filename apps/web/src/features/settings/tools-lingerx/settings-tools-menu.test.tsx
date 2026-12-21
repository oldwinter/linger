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

import {
  InterfaceContext,
  type useInterfaceMode,
} from "@/features/rooms/interface-mode/workspace-context";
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
  initialEntry = "/t/tenant-northstar/settings/tools/computer-use",
  options?: { readonly simple?: boolean },
) {
  const runtime = createTestTeamHubRuntime();
  runtime.server.on("GET", "/v0/web-search/site-authorizations", () => ({
    items: [],
  }));
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const router = createMemoryRouter(
    [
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
          {
            path: "tools",
            element: <SettingsToolsLayout />,
            children: [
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

  const tree = (
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        {simpleValue ? (
          <InterfaceContext value={simpleValue}>
            <RouterProvider router={router} />
          </InterfaceContext>
        ) : (
          <RouterProvider router={router} />
        )}
      </TeamHubRuntimeProvider>
    </QueryClientProvider>
  );

  return { runtime, ...render(tree) };
}

describe("Settings Extensions & Tools two-level navigation", () => {
  it("renders flat primary groups including Extensions (MCP, Skills, Tools) and all 7 secondary Tool items with strictly one main landmark", async () => {
    renderToolsSettings("/t/tenant-northstar/settings/tools/computer-use");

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
    ).toEqual(["MCP", "Skills", "Tools"]);
    expect(
      within(extensionsGroup!).getByRole("link", { name: "Tools" }),
    ).toHaveAttribute("aria-current", "page");

    const subnav = await screen.findByTestId("settings-tools-subnav");
    expect(
      within(subnav)
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual([
      "Computer use",
      "Browser",
      "Web search",
      "Knowledge Vaults",
      "Interface widgets",
      "Connectors & Webhooks",
      "Credential Vault",
    ]);
    expect(
      within(subnav).getByRole("link", { name: "Computer use" }),
    ).toHaveAttribute("aria-current", "page");

    await screen.findByTestId("tool-panel-computer-use");
    const mains = screen.getAllByRole("main");
    expect(mains).toHaveLength(1);
    expect(mains[0]?.querySelector("main")).toBeNull();
  });

  it("supports keyboard navigation in the Tools secondary submenu and resets scrollTop on tool switch", async () => {
    renderToolsSettings("/t/tenant-northstar/settings/tools/computer-use");

    const subnav = await screen.findByTestId("settings-tools-subnav");
    const first = within(subnav).getByRole("link", { name: "Computer use" });
    const second = within(subnav).getByRole("link", { name: "Browser" });
    const last = within(subnav).getByRole("link", { name: "Credential Vault" });

    first.focus();
    fireEvent.keyDown(first, { key: "ArrowDown" });
    expect(second).toHaveFocus();

    fireEvent.keyDown(second, { key: "End" });
    expect(last).toHaveFocus();

    fireEvent.keyDown(last, { key: "Home" });
    expect(first).toHaveFocus();

    fireEvent.keyDown(first, { key: "ArrowUp" });
    expect(last).toHaveFocus();

    const viewport = screen.getByTestId("settings-content-viewport");
    viewport.scrollTop = 360;
    fireEvent.click(second);

    await screen.findByTestId("tool-panel-browser");
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/t/tenant-northstar/settings/tools/browser",
    );
    expect(viewport.scrollTop).toBe(0);
    expect(screen.getAllByRole("main")).toHaveLength(1);
  });

  it("indexes secondary tools in Settings search with breadcrumb labels and navigates directly to the tool", async () => {
    renderToolsSettings("/t/tenant-northstar/settings/general");

    const nav = await screen.findByRole("navigation", {
      name: "Settings sections",
    });
    const searchBox = screen.getByRole("searchbox", { name: "Find settings" });

    fireEvent.change(searchBox, { target: { value: "Tavily" } });
    const result = within(nav).getByRole("link", {
      name: "Tools \u203a Web search",
    });
    expect(result).toHaveAttribute(
      "href",
      "/t/tenant-northstar/settings/tools/web-search",
    );

    // IME Escape (keyCode 229) must not clear the search box.
    fireEvent.keyDown(searchBox, {
      key: "Escape",
      isComposing: false,
      keyCode: 229,
    });
    expect(searchBox).toHaveValue("Tavily");

    fireEvent.click(result);
    await screen.findByTestId("tool-panel-web-search");
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/t/tenant-northstar/settings/tools/web-search",
    );
    expect(searchBox).toHaveValue("");
  });

  it("redirects unknown tool IDs safely to computer-use", async () => {
    renderToolsSettings("/t/tenant-northstar/settings/tools/does-not-exist");

    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(
        "/t/tenant-northstar/settings/tools/computer-use",
      ),
    );
    expect(await screen.findByTestId("tool-panel-computer-use")).toBeVisible();
  });

  it("keeps MCP, Skills, and Tools hidden by default in Simple Mode and deduplicates links when expanded", async () => {
    renderToolsSettings("/t/tenant-northstar/settings/general", {
      simple: true,
    });

    const nav = await screen.findByRole("navigation", {
      name: "Settings sections",
    });
    expect(within(nav).queryByRole("link", { name: "MCP" })).toBeNull();
    expect(within(nav).queryByRole("link", { name: "Skills" })).toBeNull();
    expect(within(nav).queryByRole("link", { name: "Tools" })).toBeNull();

    const toggle = screen.getByTestId("simple-settings-toggle-expert");
    fireEvent.click(toggle);

    expect(within(nav).getByRole("link", { name: "MCP" })).toBeVisible();
    expect(within(nav).getByRole("link", { name: "Tools" })).toBeVisible();
    const hrefs = within(nav)
      .getAllByRole("link")
      .map((link) => link.getAttribute("href"));
    expect(new Set(hrefs).size).toBe(hrefs.length);
  });
});
