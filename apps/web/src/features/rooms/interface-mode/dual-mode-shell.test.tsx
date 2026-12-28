import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { Suspense } from "react";
import { createMemoryRouter, MemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { isSearchPlaceVisibleInSimpleMode } from "@/features/search/global-search-model";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { setLanguage, translate } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { AgentCreateMenu } from "../agent-create-menu";
import { RoomShell } from "../room-shell";
import { SidebarFilterSortMenu } from "../sidebar-organization/sidebar-sort-menu";
import { writeSidebarStreamPreferences } from "../sidebar-stream-lingerx/sidebar-stream-storage";
import { PanelTabStrip } from "../task-sidebar/panel-tab-strip";
import {
  openPanelTab,
  readPanelTabState,
} from "../task-sidebar/panel-tab-store";
import type { PanelTab } from "../task-sidebar/panel-tab-types";
import { RoomTaskSidebarImpl } from "../task-sidebar/room-task-sidebar-impl";
import { sidePanelMessages } from "../task-sidebar/side-panel.messages";

import { modeKey, silence } from "./discovery";
import { EngineeringRouteBanner } from "./engineering-route-banner";
import { InterfaceLayoutSwitcher } from "./interface-layout-switcher";
import { ComposerTools } from "./mode-controls";
import { useInterfacePreferences } from "./use-interface-preferences";
import {
  EverydayWorkingFolderHeaderPill,
  EverydayWorkingFolderInfoCard,
} from "./working-folder-entry";
import { InterfaceContext } from "./workspace-context";

function createQueryClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
}

function renderWithMode(
  ui: React.ReactNode,
  {
    account = "dual-mode-shell-test",
    initialEntries = ["/t/tenant-1/rooms/room-1/chat"],
    chooseSpy,
    simpleOverride,
  }: {
    account?: string;
    initialEntries?: string[];
    chooseSpy?: (mode: "simple" | "expert") => void;
    simpleOverride?: boolean;
  } = {},
) {
  function Wrapper() {
    const prefs = useInterfacePreferences(account);
    const choose = chooseSpy
      ? (mode: "simple" | "expert") => {
          chooseSpy(mode);
          prefs.choose(mode);
        }
      : prefs.choose;
    return (
      <InterfaceContext
        value={{
          ...prefs,
          ...(simpleOverride !== undefined ? { simple: simpleOverride } : {}),
          choose,
          ComposerTools,
          busy: false,
          createRoom: vi.fn(),
          direct: true,
          inChat: true,
          openActions: vi.fn(),
          openSearch: vi.fn(),
          openSettings: vi.fn(),
          pending: 0,
          rooms: [],
        }}
      >
        {ui}
      </InterfaceContext>
    );
  }

  return render(
    <QueryClientProvider client={createQueryClient()}>
      <MemoryRouter initialEntries={initialEntries}>
        <Wrapper />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

afterEach(async () => {
  vi.restoreAllMocks();
  localStorage.clear();
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
  await setLanguage("en");
});

describe("Everyday / Engineering Dual-Mode Shell (Phase 1A)", () => {
  it("renders dual-card InterfaceLayoutSwitcher and hot-switches cleanly on click and arrow keys in EN and zh-CN", async () => {
    const chooseSpy = vi.fn();
    renderWithMode(<InterfaceLayoutSwitcher />, { chooseSpy });

    const everydayCard = screen.getByTestId("interface-layout-card-simple");
    const engineeringCard = screen.getByTestId("interface-layout-card-expert");
    expect(everydayCard).toHaveAttribute("aria-checked", "true");
    expect(engineeringCard).toHaveAttribute("aria-checked", "false");
    expect(everydayCard).toHaveTextContent("Everyday Mode");
    expect(engineeringCard).toHaveTextContent("Engineering Mode");

    fireEvent.click(engineeringCard);
    expect(chooseSpy).toHaveBeenCalledWith("expert");
    expect(engineeringCard).toHaveAttribute("aria-checked", "true");
    expect(everydayCard).toHaveAttribute("aria-checked", "false");

    // Keyboard arrow, Home, and End navigation on radiogroup.
    fireEvent.keyDown(engineeringCard, { key: "ArrowLeft" });
    expect(chooseSpy).toHaveBeenCalledWith("simple");
    expect(everydayCard).toHaveAttribute("aria-checked", "true");

    fireEvent.keyDown(everydayCard, { key: "End" });
    expect(chooseSpy).toHaveBeenCalledWith("expert");
    expect(engineeringCard).toHaveAttribute("aria-checked", "true");

    fireEvent.keyDown(engineeringCard, { key: "Home" });
    expect(chooseSpy).toHaveBeenCalledWith("simple");
    expect(everydayCard).toHaveAttribute("aria-checked", "true");

    // Reduced motion and light-mode unselected radio circle contrast.
    expect(everydayCard.className).toContain("motion-reduce:transition-none");
    expect(engineeringCard.innerHTML).toContain("border-foreground/30");
    expect(engineeringCard.innerHTML).toContain(
      "motion-reduce:transition-none",
    );

    // Localized Chinese labels load from the lazy lingerx shard.
    await setLanguage("zh-CN");
    await waitFor(() => {
      expect(screen.getByTestId("interface-layout-switcher")).toHaveTextContent(
        "\u754c\u9762\u5e03\u5c40",
      );
    });
    expect(everydayCard).toHaveTextContent("\u65e5\u5e38\u6a21\u5f0f");
    expect(engineeringCard).toHaveTextContent("\u5de5\u7a0b\u6a21\u5f0f");
  });

  it("shows restrained EngineeringRouteBanner on direct engineering routes in Everyday Mode and hot-switches in place", () => {
    for (const entry of [
      "/t/tenant-1/apps/webhooks",
      "/t/tenant-1/apps?tab=webhooks",
      "/t/tenant-1/apps?category=webhooks",
    ]) {
      window.localStorage.clear();
      const view = renderWithMode(
        <EngineeringRouteBanner tenantId="tenant-1" />,
        {
          initialEntries: [entry],
        },
      );

      const banner = screen.getByTestId("engineering-route-banner");
      expect(banner).toBeVisible();
      expect(banner).toHaveTextContent(
        "This page belongs to Engineering Mode.",
      );

      fireEvent.click(screen.getByTestId("engineering-route-switch-btn"));
      expect(screen.queryByTestId("engineering-route-banner")).toBeNull();
      view.unmount();
    }
  });

  it("does not render EngineeringRouteBanner on Everyday routes including plain /apps", () => {
    for (const entry of [
      "/t/tenant-1/library",
      "/t/tenant-1/apps",
      "/t/tenant-1/apps?tab=connectors",
    ]) {
      const view = renderWithMode(
        <EngineeringRouteBanner tenantId="tenant-1" />,
        {
          initialEntries: [entry],
        },
      );
      expect(screen.queryByTestId("engineering-route-banner")).toBeNull();
      view.unmount();
    }
  });

  it("exposes friendly Everyday working folder controls in both header pill and Assistant Info card", async () => {
    const openFolder = vi.fn().mockResolvedValue({ ok: true });
    const pickAndSetAssistantOverride = vi.fn().mockResolvedValue({
      ok: true,
      summary: {
        effectiveDefaultRoot: "/Users/alex/LingerX/Assistants",
        assistants: [
          {
            agentId: "mgmt-helper-1",
            effectivePath: "/Users/alex/Documents/Research",
            isCustomOverride: true,
          },
        ],
      },
    });
    const getSummary = vi.fn().mockResolvedValue({
      effectiveDefaultRoot: "/Users/alex/LingerX/Assistants",
      assistants: [
        {
          agentId: "mgmt-helper-1",
          effectivePath: "/Users/alex/Documents/Notes",
          isCustomOverride: false,
        },
      ],
    });
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      assistantWorkspaces: {
        getSummary,
        openFolder,
        pickAndSetAssistantOverride,
      },
    };

    renderWithMode(
      <>
        <EverydayWorkingFolderHeaderPill
          agentManagementId="mgmt-helper-1"
          displayName="Writer"
          tenantId="tenant-1"
        />
        <EverydayWorkingFolderInfoCard
          agentManagementId="mgmt-helper-1"
          displayName="Writer"
          tenantId="tenant-1"
        />
      </>,
    );

    const card = await screen.findByTestId("everyday-working-folder-card");
    await waitFor(() => expect(card).toHaveTextContent("~/Documents/Notes"));

    // One-click Open folder from Assistant Info card
    fireEvent.click(screen.getByRole("button", { name: "Open folder" }));
    await waitFor(() =>
      expect(openFolder).toHaveBeenCalledWith({
        target: "assistant_current",
        agentId: "mgmt-helper-1",
        displayName: "Writer",
      }),
    );

    // One-click Change folder updates the displayed friendly path immediately
    fireEvent.click(screen.getByRole("button", { name: "Change folder…" }));
    await waitFor(() =>
      expect(pickAndSetAssistantOverride).toHaveBeenCalledWith({
        agentId: "mgmt-helper-1",
        displayName: "Writer",
      }),
    );
    await waitFor(() => expect(card).toHaveTextContent("~/Documents/Research"));

    // Header pill also reflects the updated path without developer jargon
    const pillTrigger = screen.getByTestId("everyday-working-folder-trigger");
    expect(pillTrigger).toHaveTextContent("~/…/Research");
    expect(card.textContent).not.toMatch(/worktree|daemon|git/iu);
  });

  it("enforces width: 100% on Everyday chat column to prevent #2162 0px skeleton collapse", () => {
    const css = readFileSync(
      resolve(import.meta.dirname, "../../../app/room-chat-surface.css"),
      "utf8",
    );
    expect(css).toMatch(
      /\.app-shell\[data-interface="simple"\]\s+\.room-chat-column\s*\{[^}]*width:\s*100%;/su,
    );
  });

  it("hides Engineering-only right-panel create choices (Terminals, Collaboration) in Everyday Mode PanelTabStrip", () => {
    const fileTab: PanelTab = {
      id: "file:doc-1",
      kind: "file",
      documentId: "doc-1",
      title: "Proposal",
      lastActivatedAt: 100,
    };
    renderWithMode(
      <PanelTabStrip
        activeTabId={fileTab.id}
        includeAgentInfo
        isDirectRoom={false}
        launcherOpen={false}
        onActivate={vi.fn()}
        onClose={vi.fn()}
        onCollapse={vi.fn()}
        onCreate={vi.fn()}
        onToggleMaximize={vi.fn()}
        tabs={[fileTab]}
      />,
      { simpleOverride: true },
    );

    fireEvent.click(
      screen.getByRole("button", {
        name: translate(sidePanelMessages.addPanelView),
      }),
    );
    expect(screen.getByRole("menuitem", { name: "Files" })).toBeVisible();
    expect(screen.getByRole("menuitem", { name: "Tasks" })).toBeVisible();
    expect(screen.getByRole("menuitem", { name: "Automations" })).toBeVisible();
    expect(screen.queryByRole("menuitem", { name: "Terminals" })).toBeNull();
    expect(
      screen.queryByRole("menuitem", { name: "Collaboration" }),
    ).toBeNull();
  });

  it("simplifies secondary sidebar menus in Everyday Mode while preserving temporary chat (#2187)", () => {
    const onTemporaryChat = vi.fn();
    renderWithMode(
      <>
        <SidebarFilterSortMenu
          counts={{ mentions: 1, running: 1, unread: 2 }}
          everyday
          filterMode="all"
          onChangeFilterMode={vi.fn()}
          onChangeSortMode={vi.fn()}
          sortMode="default"
        />
        <AgentCreateMenu
          everyday
          onCreateAgent={vi.fn()}
          onCreateHelper={vi.fn()}
          onCreateRoom={vi.fn()}
          onTemporaryChat={onTemporaryChat}
        />
      </>,
      { simpleOverride: true },
    );

    fireEvent.click(screen.getByTestId("sidebar-filter-sort-trigger"));
    expect(screen.getByRole("menuitemradio", { name: /All/ })).toBeVisible();
    expect(screen.getByRole("menuitemradio", { name: /Unread/ })).toBeVisible();
    expect(
      screen.getByRole("menuitemradio", { name: /Running/ }),
    ).toBeVisible();
    expect(
      screen.queryByRole("menuitemradio", { name: /Mentions/ }),
    ).toBeNull();
    expect(
      screen.queryByTestId("sidebar-customize-sections-trigger"),
    ).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Create chat" }));
    expect(screen.getByRole("menuitem", { name: /New helper/ })).toBeVisible();
    expect(
      screen.getByRole("menuitem", { name: /Temporary chat/i }),
    ).toBeVisible();
    expect(screen.queryByRole("menuitem", { name: /New Agent/i })).toBeNull();
    expect(screen.queryByTestId("sidebar-organize-crew-item")).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: /Temporary chat/i }));
    expect(onTemporaryChat).toHaveBeenCalledOnce();
  });

  it("derives contiguous 1/2/3 filter shortcuts in Everyday Mode so pressing 3 picks Running instead of hidden Mentions", () => {
    const onChangeFilterMode = vi.fn();
    renderWithMode(
      <SidebarFilterSortMenu
        counts={{ mentions: 2, running: 1, unread: 3 }}
        everyday
        filterMode="all"
        onChangeFilterMode={onChangeFilterMode}
        onChangeSortMode={vi.fn()}
        sortMode="default"
      />,
      { simpleOverride: true },
    );

    fireEvent.click(screen.getByTestId("sidebar-filter-sort-trigger"));
    const allItem = screen.getByRole("menuitemradio", { name: /All/ });
    const unreadItem = screen.getByRole("menuitemradio", { name: /Unread/ });
    const runningItem = screen.getByRole("menuitemradio", { name: /Running/ });
    expect(allItem).toHaveAttribute("aria-keyshortcuts", "1");
    expect(unreadItem).toHaveAttribute("aria-keyshortcuts", "2");
    expect(runningItem).toHaveAttribute("aria-keyshortcuts", "3");
    expect(allItem.querySelector("kbd")).toBeNull();
    expect(unreadItem.querySelector("kbd")).toBeNull();
    expect(runningItem.querySelector("kbd")).toBeNull();

    fireEvent.keyDown(document, { key: "3" });
    expect(onChangeFilterMode).toHaveBeenCalledWith("running");
    expect(onChangeFilterMode).not.toHaveBeenCalledWith("mentions");
  });

  it("hides + New section and HiddenSectionsNoticeBar in Everyday Mode and shows them in Engineering Mode", async () => {
    const runtime = createTestTeamHubRuntime();
    const accountId = runtime.seed.identity.account.id;
    const tenantId = runtime.seed.tenant.id;
    window.localStorage.setItem(
      modeKey(accountId),
      JSON.stringify(silence("simple")),
    );
    writeSidebarStreamPreferences(accountId, tenantId, {
      hiddenSectionIds: ["groups"],
      viewMode: "default",
    });

    const router = createMemoryRouter(
      [
        {
          children: [
            {
              element: <div data-testid="room-body">Chat</div>,
              path: "rooms/:roomId/chat",
            },
          ],
          element: <RoomShell />,
          path: "/t/:tenantId",
        },
      ],
      { initialEntries: [`/t/${tenantId}/rooms/room-all/chat`] },
    );

    render(
      <QueryClientProvider client={createQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <Suspense fallback={null}>
            <RouterProvider router={router} />
          </Suspense>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByTestId("room-body")).toBeVisible();
    // Everyday Mode: inline "+ New section" and hidden-sections notice are hidden.
    expect(screen.queryByRole("button", { name: "New section" })).toBeNull();
    expect(screen.queryByTestId("sidebar-hidden-sections-notice")).toBeNull();

    // Hot-switch to Engineering Mode via AccountMenu -> both controls appear.
    fireEvent.click(screen.getByRole("button", { name: "Account menu" }));
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Switch to Engineering" }),
    );
    expect(
      await screen.findByRole("button", { name: "New section" }),
    ).toBeVisible();
    expect(
      await screen.findByTestId("sidebar-hidden-sections-notice"),
    ).toBeVisible();
  });

  it("does not fabricate a working folder path while pending, on error, or when unavailable, and sanitizes slash characters in fallback displayName", async () => {
    // 1. Pending state: never flash ~/LingerX/Assistants/...
    let resolvePending: ((value: unknown) => void) | undefined;
    const pendingSummary = new Promise((resolve) => {
      resolvePending = resolve;
    });
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      assistantWorkspaces: {
        getSummary: vi.fn().mockReturnValue(pendingSummary),
        openFolder: vi.fn(),
        pickAndSetAssistantOverride: vi.fn(),
      },
    };
    const pendingView = renderWithMode(
      <>
        <EverydayWorkingFolderHeaderPill
          agentManagementId="mgmt-pending"
          displayName="Briefs"
          tenantId="tenant-pending"
        />
        <EverydayWorkingFolderInfoCard
          agentManagementId="mgmt-pending"
          displayName="Briefs"
          tenantId="tenant-pending"
        />
      </>,
    );
    expect(screen.queryByTestId("everyday-working-folder-pill")).toBeNull();
    expect(screen.queryByTestId("everyday-working-folder-card")).toBeNull();
    resolvePending?.({
      effectiveDefaultRoot: "/Users/alex/LingerX/Assistants",
      assistants: [],
    });
    await waitFor(() =>
      expect(
        screen.getByTestId("everyday-working-folder-card"),
      ).toHaveTextContent("~/LingerX/Assistants/Briefs"),
    );
    pendingView.unmount();

    // 2. Error state: never display guessed path.
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      assistantWorkspaces: {
        getSummary: vi.fn().mockRejectedValue(new Error("IPC offline")),
        openFolder: vi.fn(),
        pickAndSetAssistantOverride: vi.fn(),
      },
    };
    const errorView = renderWithMode(
      <EverydayWorkingFolderInfoCard
        agentManagementId="mgmt-error"
        displayName="Writer"
        tenantId="tenant-error"
      />,
    );
    await waitFor(() =>
      expect(
        (
          window as {
            lingerDesktop?: {
              assistantWorkspaces: { getSummary: ReturnType<typeof vi.fn> };
            };
          }
        ).lingerDesktop?.assistantWorkspaces.getSummary,
      ).toHaveBeenCalled(),
    );
    expect(screen.queryByTestId("everyday-working-folder-card")).toBeNull();
    errorView.unmount();

    // 3. allocationUnavailable: hides pill and card cleanly.
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      assistantWorkspaces: {
        getSummary: vi.fn().mockResolvedValue({
          effectiveDefaultRoot: "/Users/alex/LingerX/Assistants",
          assistants: [
            {
              agentId: "mgmt-unavail",
              allocationUnavailable: true,
              isCustomOverride: false,
            },
          ],
        }),
        openFolder: vi.fn(),
        pickAndSetAssistantOverride: vi.fn(),
      },
    };
    const unavailView = renderWithMode(
      <EverydayWorkingFolderInfoCard
        agentManagementId="mgmt-unavail"
        displayName="Writer"
        tenantId="tenant-unavail"
      />,
    );
    await waitFor(() =>
      expect(
        (
          window as {
            lingerDesktop?: {
              assistantWorkspaces: { getSummary: ReturnType<typeof vi.fn> };
            };
          }
        ).lingerDesktop?.assistantWorkspaces.getSummary,
      ).toHaveBeenCalled(),
    );
    expect(screen.queryByTestId("everyday-working-folder-card")).toBeNull();
    unavailView.unmount();

    // 4. displayName containing "/" is sanitized so compactFolderLabel never splits it.
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      assistantWorkspaces: {
        getSummary: vi.fn().mockResolvedValue({
          effectiveDefaultRoot: "/Users/alex/LingerX/Assistants",
          assistants: [],
        }),
        openFolder: vi.fn(),
        pickAndSetAssistantOverride: vi.fn(),
      },
    };
    renderWithMode(
      <>
        <EverydayWorkingFolderHeaderPill
          agentManagementId="mgmt-slash"
          displayName="Product / Q4 Brief"
          tenantId="tenant-slash"
        />
        <EverydayWorkingFolderInfoCard
          agentManagementId="mgmt-slash"
          displayName="Product / Q4 Brief"
          tenantId="tenant-slash"
        />
      </>,
    );
    const card = await screen.findByTestId("everyday-working-folder-card");
    expect(card).toHaveTextContent("~/LingerX/Assistants/Product - Q4 Brief");
    expect(
      screen.getByTestId("everyday-working-folder-trigger"),
    ).toHaveTextContent("~/…/Product - Q4 Brief");
  });

  it("only remembers engineering-only fallback tabs across mode switches and never hijacks Everyday selections", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("POST", "/v0/documents/{documentId}/recent-open", () => ({
      body: undefined,
      status: 204,
    }));
    const accountId = runtime.seed.identity.account.id;
    const tenantId = runtime.seed.tenant.id;
    const roomId = runtime.seed.rooms[0]!.id;
    const scope = { accountId, tenantId, roomId };
    const queryClient = createQueryClient();

    function SidebarModeHarness({
      simple,
      panelTabRevision = 0,
    }: {
      readonly simple: boolean;
      readonly panelTabRevision?: number;
    }) {
      const prefs = useInterfacePreferences(accountId);
      return (
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter
              initialEntries={[`/t/${tenantId}/rooms/${roomId}/chat`]}
            >
              <InterfaceContext
                value={{
                  ...prefs,
                  simple,
                  ComposerTools,
                  busy: false,
                  createRoom: vi.fn(),
                  direct: false,
                  inChat: true,
                  openActions: vi.fn(),
                  openSearch: vi.fn(),
                  openSettings: vi.fn(),
                  pending: 0,
                  rooms: [],
                }}
              >
                <Suspense fallback={null}>
                  <RoomTaskSidebarImpl
                    accountId={accountId}
                    onCollapse={vi.fn()}
                    onOpenProfile={vi.fn()}
                    panelTabRevision={panelTabRevision}
                    panelVisible
                    roomId={roomId}
                    roomName="Product"
                    tenantId={tenantId}
                  />
                </Suspense>
              </InterfaceContext>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      );
    }

    // Scenario 1: Engineering viewing Document A -> Everyday -> open Document B -> Engineering stays on Document B.
    openPanelTab(scope, { kind: "file", documentId: "doc-a", title: "Doc A" });
    const view1 = render(<SidebarModeHarness simple={false} />);
    await waitFor(() =>
      expect(readPanelTabState(scope).activeTabId).toBe("file:doc-a"),
    );

    view1.rerender(<SidebarModeHarness simple />);
    act(() => {
      openPanelTab(scope, {
        kind: "file",
        documentId: "doc-b",
        title: "Doc B",
      });
    });
    view1.rerender(<SidebarModeHarness panelTabRevision={1} simple />);
    await waitFor(() =>
      expect(readPanelTabState(scope).activeTabId).toBe("file:doc-b"),
    );

    view1.rerender(<SidebarModeHarness panelTabRevision={1} simple={false} />);
    await waitFor(() =>
      expect(readPanelTabState(scope).activeTabId).toBe("file:doc-b"),
    );
    view1.unmount();
    localStorage.clear();

    // Scenario 2: Engineering viewing Changes (engineering-only, sole tab) -> Everyday (auto-opens fallback tab) -> Engineering restores Changes.
    const collabId = openPanelTab(scope, {
      kind: "collaboration",
      title: "Changes",
    }).activeTabId!;
    const view2 = render(<SidebarModeHarness simple={false} />);
    await waitFor(() =>
      expect(readPanelTabState(scope).activeTabId).toBe(collabId),
    );

    view2.rerender(<SidebarModeHarness simple />);
    // Everyday mode auto-opens an allowed fallback tab while hiding Changes.
    await waitFor(() =>
      expect(readPanelTabState(scope).activeTabId).not.toBe(collabId),
    );

    view2.rerender(<SidebarModeHarness simple={false} />);
    await waitFor(() =>
      expect(readPanelTabState(scope).activeTabId).toBe(collabId),
    );
    view2.unmount();
    localStorage.clear();

    // Scenario 3: Engineering viewing Changes -> Everyday -> user explicitly picks Doc B -> Engineering keeps Doc B.
    openPanelTab(scope, { kind: "file", documentId: "doc-a", title: "Doc A" });
    openPanelTab(scope, { kind: "file", documentId: "doc-b", title: "Doc B" });
    const collabId3 = openPanelTab(scope, {
      kind: "collaboration",
      title: "Changes",
    }).activeTabId!;
    const view3 = render(<SidebarModeHarness simple={false} />);
    await waitFor(() =>
      expect(readPanelTabState(scope).activeTabId).toBe(collabId3),
    );

    view3.rerender(<SidebarModeHarness simple />);
    const docBTab = await screen.findByRole("tab", { name: "Doc B" });
    fireEvent.click(docBTab);
    await waitFor(() =>
      expect(readPanelTabState(scope).activeTabId).toBe("file:doc-b"),
    );

    view3.rerender(<SidebarModeHarness simple={false} />);
    await waitFor(() =>
      expect(readPanelTabState(scope).activeTabId).toBe("file:doc-b"),
    );
    view3.unmount();
  });

  it("allows Studio and hides Engineering-only places from Everyday search", () => {
    expect(isSearchPlaceVisibleInSimpleMode("studio")).toBe(true);
    expect(isSearchPlaceVisibleInSimpleMode("moments")).toBe(false);
    expect(isSearchPlaceVisibleInSimpleMode("tools")).toBe(false);
    expect(isSearchPlaceVisibleInSimpleMode("connectors")).toBe(false);
    expect(isSearchPlaceVisibleInSimpleMode("services")).toBe(false);
    expect(isSearchPlaceVisibleInSimpleMode("library")).toBe(true);
  });
});
