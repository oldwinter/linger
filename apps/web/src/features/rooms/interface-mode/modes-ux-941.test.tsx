import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { Suspense } from "react";
import { createMemoryRouter, MemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ActionMenu } from "@/components/ui/action-menu";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { HerdrCoreWorkbench } from "@/features/herdr-core/herdr-core-workbench";
import { createMockClient } from "@/features/herdr-core/terminal-test-fixtures";
import { GlobalSearchDialog } from "@/features/search/global-search-dialog";
import { AccountSettingsPage } from "@/features/settings/account-settings-page";
import { SettingsLayout } from "@/features/settings/settings-page";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { RoomShell } from "../room-shell";
import { modeKey, silence } from "./discovery";
import { ComposerTools, Invitation, useModeMenu } from "./mode-controls";
import { useInterfacePreferences } from "./use-interface-preferences";
import { InterfaceContext } from "./workspace-context";

function ModeMenuHarness({
  showExplore = true,
}: {
  readonly showExplore?: boolean;
}) {
  const mode = useInterfacePreferences("mode-submenu-test");
  return (
    <InterfaceContext
      value={{
        ...mode,
        ComposerTools,
        Invitation,
        busy: false,
        createRoom: vi.fn(),
        direct: true,
        inChat: true,
        openActions: vi.fn(),
        openSearch: vi.fn(),
        openSettings: vi.fn(),
        pending: 0,
        rooms: [],
        showExplore,
      }}
    >
      <ModeMenuTrigger />
    </InterfaceContext>
  );
}

function ModeMenuTrigger() {
  const menu = useModeMenu();
  return (
    <ActionMenu
      items={menu.items}
      label="Room actions"
      onOpenChange={menu.onOpenChange}
    />
  );
}

describe("Simple/Expert dual-mode and first-time directory onboarding UX (#941)", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    delete (window as { lingerDesktop?: unknown }).lingerDesktop;
  });

  it("keeps Simple mode on non-chat routes, returns to original chat from Preview, and exits Preview from Settings", async () => {
    const runtime = createTestTeamHubRuntime();
    const accountId = runtime.seed.identity.account.id;
    window.localStorage.setItem(
      modeKey(accountId),
      JSON.stringify(silence("simple")),
    );

    const router = createMemoryRouter(
      [
        {
          children: [
            {
              element: <div data-testid="chat-room-body">Chat room</div>,
              path: "rooms/:roomId/chat",
            },
            {
              element: <div data-testid="wiki-page-body">Wiki page</div>,
              path: "library/wiki",
            },
            {
              children: [
                {
                  element: <AccountSettingsPage />,
                  path: "general",
                },
              ],
              element: <SettingsLayout />,
              path: "settings",
            },
          ],
          element: <RoomShell />,
          path: "/t/:tenantId",
        },
      ],
      { initialEntries: ["/t/tenant-northstar/rooms/room-all/chat"] },
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { container } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <Suspense fallback={null}>
            <RouterProvider router={router} />
          </Suspense>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByTestId("chat-room-body")).toBeVisible();
    const shell = container.querySelector<HTMLElement>(".app-shell")!;
    expect(shell).toHaveAttribute("data-interface", "simple");

    // 1a. Navigating to Settings from Simple mode keeps data-interface="simple"
    // and renders strictly ONE return bar (SettingsLayout's SimpleSettingsReturnBar,
    // never stacking SimpleNonChatBar above it; #1205).
    await act(async () => {
      await router.navigate("/t/tenant-northstar/settings/general");
    });
    expect(
      await screen.findByTestId("simple-settings-return-bar"),
    ).toBeVisible();
    expect(screen.queryByTestId("simple-non-chat-bar")).toBeNull();
    expect(shell).toHaveAttribute("data-interface", "simple");

    // 1b. Non-settings Simple mode pages (e.g. Wiki) still show SimpleNonChatBar
    // with Back to chat and Preview Expert mode.
    await act(async () => {
      await router.navigate("/t/tenant-northstar/library/wiki");
    });
    expect(await screen.findByTestId("simple-non-chat-bar")).toBeVisible();
    expect(screen.queryByTestId("simple-settings-return-bar")).toBeNull();
    expect(shell).toHaveAttribute("data-interface", "simple");

    fireEvent.click(screen.getByRole("button", { name: "Back to chat" }));
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(
        "/t/tenant-northstar/rooms/room-all/chat",
      ),
    );
    expect(shell).toHaveAttribute("data-interface", "simple");

    // 2. Enter Preview Expert mode from non-chat bar on Wiki, then click
    // "Back to Simple" on PreviewBar -> returns to original chat Room in Simple mode.
    await act(async () => {
      await router.navigate("/t/tenant-northstar/library/wiki");
    });
    expect(await screen.findByTestId("wiki-page-body")).toBeVisible();
    fireEvent.click(
      await screen.findByRole("button", { name: "Preview Expert mode" }),
    );
    expect(shell).toHaveAttribute("data-interface", "preview");
    expect(
      screen.getByRole("button", { name: "Back to Simple" }),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Back to Simple" }));
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(
        "/t/tenant-northstar/rooms/room-all/chat",
      ),
    );
    expect(shell).toHaveAttribute("data-interface", "simple");
    expect(screen.queryByRole("button", { name: "Back to Simple" })).toBeNull();

    // 3. Chaos QA regression: while Previewing Expert mode on Settings > General,
    // choosing "Simple mode" from the Interface mode Select exits preview cleanly.
    await act(async () => {
      await router.navigate("/t/tenant-northstar/library/wiki");
    });
    fireEvent.click(
      await screen.findByRole("button", { name: "Preview Expert mode" }),
    );
    expect(shell).toHaveAttribute("data-interface", "preview");
    await act(async () => {
      await router.navigate("/t/tenant-northstar/settings/general");
    });
    const modeSelect = await screen.findByRole("combobox", {
      name: "Interface mode",
    });
    fireEvent.click(modeSelect);
    fireEvent.click(await screen.findByRole("option", { name: "Simple mode" }));
    await waitFor(() =>
      expect(shell).toHaveAttribute("data-interface", "simple"),
    );
    expect(screen.queryByRole("button", { name: "Back to Simple" })).toBeNull();
  });

  it("executes bilingual interface mode and room tool commands via keyboard in Cmd+K and hides toggle-sidebar in Simple mode", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/messages/search", () => ({
      items: [],
      page: { has_more: false, next_cursor: null },
    }));
    runtime.server.on("GET", "/v0/library/documents/search", () => ({
      items: [],
      page: { has_more: false, next_cursor: null },
    }));
    const choose = vi.fn();
    const setRequest = vi.fn();
    const onClose = vi.fn();

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    function renderSearch(simple = true) {
      return render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter>
              <InterfaceContext
                value={{
                  ComposerTools,
                  Invitation,
                  busy: false,
                  choose,
                  completed: vi.fn(),
                  createRoom: vi.fn(),
                  direct: true,
                  explore: vi.fn(),
                  inChat: true,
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
                  setRequest,
                  showExplore: false,
                  simple,
                }}
              >
                <GlobalSearchDialog
                  onClose={onClose}
                  tenantId={runtime.seed.tenant.id}
                />
              </InterfaceContext>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );
    }

    renderSearch(true);
    const input = screen.getByRole("combobox");

    // Bilingual Chinese keyword ("\u4e13\u5bb6\u6a21\u5f0f") matches native command row
    // and executes via Enter without showing "No results".
    fireEvent.change(input, {
      target: { value: "\u4e13\u5bb6\u6a21\u5f0f" },
    });
    await waitFor(() => expect(screen.queryByText("Search in")).toBeNull());
    const expertOption = await screen.findByRole("option", {
      name: /Switch to Expert mode/i,
    });
    expect(expertOption).toBeVisible();
    expect(screen.queryByText(/No results/i)).toBeNull();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(choose).toHaveBeenCalledWith("expert");
    expect(onClose).toHaveBeenCalledTimes(1);

    // Toggle sidebar is hidden in Simple mode.
    cleanup();
    onClose.mockClear();
    renderSearch(true);
    const input2 = screen.getByRole("combobox");
    fireEvent.change(input2, { target: { value: "Toggle sidebar" } });
    await waitFor(() => expect(screen.queryByText("Search in")).toBeNull());
    expect(
      screen.queryByRole("option", { name: /Toggle sidebar/i }),
    ).toBeNull();

    // Room tool command ("Terminals") executes via Enter.
    fireEvent.change(input2, { target: { value: "Terminals" } });
    expect(
      await screen.findByRole("option", { name: /Terminals/i }),
    ).toBeVisible();
    fireEvent.keyDown(input2, { key: "Enter" });
    expect(setRequest).toHaveBeenCalledWith({ tool: "terminals" });
  });

  it("renders ActionSubmenu trailing checkmarks with aria-checked and avoids duplicate preview items", () => {
    render(<ModeMenuHarness showExplore />);
    fireEvent.click(screen.getByRole("button", { name: "Room actions" }));

    // Simple mode keeps top-level mode controls compact (Interface mode + Settings).
    expect(screen.getAllByRole("menuitem")).toHaveLength(2);

    // Open the Interface mode submenu and verify radio semantics, trailing tick,
    // and single Explore/Preview entry without duplicates.
    const modeItem = screen.getByRole("menuitem", { name: "Interface mode" });
    fireEvent.keyDown(modeItem, { key: "ArrowRight" });

    const simpleRadio = screen.getByRole("menuitemradio", {
      name: "Simple mode",
    });
    const expertRadio = screen.getByRole("menuitemradio", {
      name: "Expert mode",
    });
    expect(simpleRadio).toHaveAttribute("aria-checked", "true");
    expect(expertRadio).toHaveAttribute("aria-checked", "false");
    expect(simpleRadio.querySelector("svg")).not.toBeNull();
    expect(expertRadio.querySelector("svg")).toBeNull();
    expect(
      screen.getByRole("menuitem", { name: "Explore the full workspace" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("menuitem", { name: "Preview Expert mode" }),
    ).toBeNull();
  });

  it("renders single-layer inline zero-jargon launcher without double-modal stacking and supports desktop folder picking", async () => {
    const pick = vi.fn().mockResolvedValue({ path: "/Users/dev/picked-repo" });
    (
      window as {
        lingerDesktop?: {
          workspace?: {
            list?: () => Promise<readonly { path: string }[]>;
            pick?: () => Promise<{ path: string } | null>;
          };
        };
      }
    ).lingerDesktop = {
      workspace: {
        list: vi.fn().mockResolvedValue([]),
        pick,
      },
    };

    const client = createMockClient();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <ModalDialog onClose={vi.fn()} title="Terminals">
          <HerdrCoreWorkbench
            client={client}
            computerId="comp-1"
            directOpen
            isDesktopLocalComputer
          />
        </ModalDialog>
      </QueryClientProvider>,
    );

    // Inline onboarding card mounts directly inside the single outer dialog.
    expect(
      await screen.findByTestId("project-terminal-onboarding"),
    ).toBeVisible();
    expect(document.querySelectorAll("dialog[open]")).toHaveLength(1);
    expect(screen.queryByTestId("launch-project-cwd-required")).toBeNull();

    // One-click Open Terminal is immediately enabled without forcing path entry.
    const openBtn = screen.getByTestId("launcher-open-terminal");
    expect(openBtn).toBeEnabled();

    // Native folder picker updates the selected folder and launches inside it.
    fireEvent.click(screen.getByTestId("launch-browse-folder"));
    await waitFor(() => expect(pick).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.getByText(/Opens in picked-repo/i)).toBeVisible(),
    );
    fireEvent.click(openBtn);
    await waitFor(() =>
      expect(client.launchTerminal).toHaveBeenCalledWith(
        expect.objectContaining({ cwd: "/Users/dev/picked-repo" }),
      ),
    );
  });
});
