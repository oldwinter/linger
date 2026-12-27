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
import {
  createMemoryRouter,
  MemoryRouter,
  redirect,
  RouterProvider,
} from "react-router";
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
import { ComposerTools, useModeMenu } from "./mode-controls";
import { useInterfacePreferences } from "./use-interface-preferences";
import { InterfaceContext } from "./workspace-context";

function ModeMenuTrigger({
  onObservedItems,
}: {
  readonly onObservedItems?: (count: number) => void;
}) {
  const menu = useModeMenu();
  onObservedItems?.(menu.items.length);
  return (
    <ActionMenu
      items={menu.items}
      label="Room actions"
      onOpenChange={menu.onOpenChange}
    />
  );
}

function ModeMenuHarness({
  showExplore = true,
  onObservedItems,
}: {
  readonly showExplore?: boolean;
  readonly onObservedItems?: (count: number) => void;
}) {
  const mode = useInterfacePreferences("mode-submenu-test");
  return (
    <InterfaceContext
      value={{
        ...mode,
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
        showExplore,
      }}
    >
      <ModeMenuTrigger onObservedItems={onObservedItems} />
    </InterfaceContext>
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

  it("keeps Everyday mode on non-chat routes including /apps, shows EngineeringRouteBanner on developer webhooks, and hot-switches cleanly from Settings > General", async () => {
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
              element: <div data-testid="studio-page-body">Live studio</div>,
              path: "studio",
            },
            {
              element: <div data-testid="apps-page-body">Connectors</div>,
              path: "apps",
            },
            {
              loader: ({ params }) =>
                redirect(`/t/${params.tenantId}/apps?tab=webhooks`),
              path: "apps/webhooks",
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

    // 1a. Navigating to Settings > General keeps data-interface="simple" and shows
    // the new Dual-Card Interface Layout Switcher at the top.
    await act(async () => {
      await router.navigate("/t/tenant-northstar/settings/general");
    });
    expect(
      await screen.findByTestId("interface-layout-switcher"),
    ).toBeVisible();
    expect(screen.queryByTestId("engineering-route-banner")).toBeNull();
    expect(shell).toHaveAttribute("data-interface", "simple");

    // 1b. Everyday routes like Wiki and Connectors (/apps) render with no EngineeringRouteBanner.
    await act(async () => {
      await router.navigate("/t/tenant-northstar/library/wiki");
    });
    expect(await screen.findByTestId("wiki-page-body")).toBeVisible();
    expect(screen.queryByTestId("engineering-route-banner")).toBeNull();
    expect(shell).toHaveAttribute("data-interface", "simple");

    await act(async () => {
      await router.navigate("/t/tenant-northstar/apps");
    });
    expect(await screen.findByTestId("apps-page-body")).toBeVisible();
    expect(screen.queryByTestId("engineering-route-banner")).toBeNull();
    expect(shell).toHaveAttribute("data-interface", "simple");

    // 2. Labs routes like Studio rely on ExperimentalRouteGate (no duplicate banner here).
    // Developer webhooks (/apps/webhooks) shows the gentle single-line banner and
    // hot-switches in place when clicked.
    await act(async () => {
      await router.navigate("/t/tenant-northstar/studio");
    });
    expect(await screen.findByTestId("studio-page-body")).toBeVisible();
    expect(screen.queryByTestId("engineering-route-banner")).toBeNull();
    await act(async () => {
      await router.navigate("/t/tenant-northstar/apps/webhooks");
    });
    expect(router.state.location.pathname).toBe("/t/tenant-northstar/apps");
    expect(router.state.location.search).toBe("?tab=webhooks");
    expect(await screen.findByTestId("engineering-route-banner")).toBeVisible();
    fireEvent.click(screen.getByTestId("engineering-route-switch-btn"));
    await waitFor(() =>
      expect(shell).toHaveAttribute("data-interface", "expert"),
    );
    expect(screen.queryByTestId("engineering-route-banner")).toBeNull();

    // 3. Switching back to Everyday Mode via Settings > General dual-card switcher
    // works immediately with zero restart.
    await act(async () => {
      await router.navigate("/t/tenant-northstar/settings/general");
    });
    fireEvent.click(await screen.findByTestId("interface-layout-card-simple"));
    await waitFor(() =>
      expect(shell).toHaveAttribute("data-interface", "simple"),
    );
  });

  it("executes bilingual Everyday/Engineering commands via keyboard in Cmd+K and preserves Toggle sidebar in Everyday Mode", async () => {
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
                  busy: false,
                  choose,
                  completed: vi.fn(),
                  createRoom: vi.fn(),
                  direct: true,
                  explore: vi.fn(),
                  inChat: true,
                  invitation: undefined,
                  invite: vi.fn(),
                  layoutPolicy: undefined as never,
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

    // Bilingual Chinese keyword ("\u5de5\u7a0b\u6a21\u5f0f") matches native command row
    // and executes via Enter without showing "No results".
    fireEvent.change(input, {
      target: { value: "\u5de5\u7a0b\u6a21\u5f0f" },
    });
    await waitFor(() => expect(screen.queryByText("Search in")).toBeNull());
    const expertOption = await screen.findByRole("option", {
      name: /Switch to Engineering Mode/i,
    });
    expect(expertOption).toBeVisible();
    expect(screen.queryByText(/No results/i)).toBeNull();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(choose).toHaveBeenCalledWith("expert");
    expect(onClose).toHaveBeenCalledTimes(1);

    // Toggle sidebar is available in Everyday mode now that the sidebar is persistent.
    cleanup();
    onClose.mockClear();
    renderSearch(true);
    const input2 = screen.getByRole("combobox");
    fireEvent.change(input2, { target: { value: "Toggle sidebar" } });
    await waitFor(() => expect(screen.queryByText("Search in")).toBeNull());
    expect(
      await screen.findByRole("option", { name: /Toggle sidebar/i }),
    ).toBeVisible();

    // Engineering-only Terminals room tool command is available in Engineering Mode.
    cleanup();
    renderSearch(false);
    const input3 = screen.getByRole("combobox");
    fireEvent.change(input3, { target: { value: "Terminals" } });
    expect(
      await screen.findByRole("option", { name: /Terminals/i }),
    ).toBeVisible();
    fireEvent.keyDown(input3, { key: "Enter" });
    expect(setRequest).toHaveBeenCalledWith({ tool: "terminals" });
  });

  it("keeps Room overflow mode menu empty because symmetric layout switching lives in AccountMenu, Cmd+K, and Settings > General", () => {
    const observedCounts: number[] = [];
    render(
      <ModeMenuHarness
        onObservedItems={(count) => observedCounts.push(count)}
        showExplore
      />,
    );
    expect(observedCounts.at(-1)).toBe(0);

    const trigger = screen.getByRole("button", { name: "Room actions" });
    fireEvent.click(trigger);

    expect(screen.queryAllByRole("menuitem")).toHaveLength(0);
    expect(
      screen.queryByRole("menuitem", {
        name: /Simple|Expert|Everyday|Engineering|Explore/i,
      }),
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
