import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { setLanguage } from "@/i18n/language";
import { AgentCreateMenu } from "../agent-create-menu";
import { SidebarFilterSortMenu } from "../sidebar-organization/sidebar-sort-menu";
import { PanelTabStrip } from "../task-sidebar/panel-tab-strip";
import type { PanelTab } from "../task-sidebar/panel-tab-types";
import { sidePanelMessages } from "../task-sidebar/side-panel.messages";
import { translate } from "@/i18n/language";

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

    // Keyboard arrow switch back to Everyday Mode.
    fireEvent.keyDown(engineeringCard, { key: "ArrowLeft" });
    expect(chooseSpy).toHaveBeenCalledWith("simple");
    expect(everydayCard).toHaveAttribute("aria-checked", "true");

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
    renderWithMode(<EngineeringRouteBanner tenantId="tenant-1" />, {
      initialEntries: ["/t/tenant-1/studio"],
    });

    const banner = screen.getByTestId("engineering-route-banner");
    expect(banner).toBeVisible();
    expect(banner).toHaveTextContent("This page belongs to Engineering Mode.");

    fireEvent.click(screen.getByTestId("engineering-route-switch-btn"));
    expect(screen.queryByTestId("engineering-route-banner")).toBeNull();
  });

  it("does not render EngineeringRouteBanner on Everyday routes", () => {
    renderWithMode(<EngineeringRouteBanner tenantId="tenant-1" />, {
      initialEntries: ["/t/tenant-1/library"],
    });
    expect(screen.queryByTestId("engineering-route-banner")).toBeNull();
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
});
