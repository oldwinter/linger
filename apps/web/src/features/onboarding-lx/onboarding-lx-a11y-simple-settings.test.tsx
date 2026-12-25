// @vitest-environment jsdom
import type { ContextType } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { AuthenticatedRouteLoading } from "@/features/rooms/route-loading-surface";
import { AccountSettingsPage } from "@/features/settings/account-settings-page";
import { SettingsLayout } from "@/features/settings/settings-page";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { OnboardingLxProvider, useOnboardingLx } from "./context";

afterEach(() => {
  cleanup();
  localStorage.clear();
  resetLanguageForTest();
  vi.restoreAllMocks();
});

function makeInterfaceContextValue(
  overrides: Partial<NonNullable<ContextType<typeof InterfaceContext>>> = {},
): NonNullable<ContextType<typeof InterfaceContext>> {
  return {
    ComposerTools: () => null,
    Invitation: () => null,
    anotherMeRoomId: "room-am",
    busy: false,
    choose: vi.fn(),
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
    setRequest: vi.fn(),
    showExplore: false,
    simple: true,
    ...overrides,
  };
}

function ModalTriggerButton() {
  const onboarding = useOnboardingLx();
  return (
    <button
      data-testid="open-guide-trigger"
      onClick={() => onboarding.openGuide({ mode: "revisit" })}
      type="button"
    >
      Trigger guide
    </button>
  );
}

describe("Onboarding modal a11y, Simple Settings dedupe, General nav hiding, and direct Chat loading i18n (#1294)", () => {
  it("isolates background with aria-hidden/inert, moves focus into OnboardingLxModal, traps Tab, and restores focus on close", async () => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { container } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter
            initialEntries={["/t/tenant-northstar/rooms/room-am/chat"]}
          >
            <InterfaceContext
              value={makeInterfaceContextValue({ simple: false })}
            >
              <OnboardingLxProvider
                accountId="acct-a11y"
                activeRoomId="room-am"
                anotherMeRoomId="room-am"
                inChat
                inert={false}
                roomCount={2}
                tenantId="tenant-northstar"
              >
                <ModalTriggerButton />
              </OnboardingLxProvider>
            </InterfaceContext>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const trigger = screen.getByTestId("open-guide-trigger");
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    fireEvent.click(trigger);

    const modal = await screen.findByTestId("onboarding-lx-modal");
    const dialog = modal.closest("dialog");
    expect(dialog).not.toBeNull();
    expect(dialog).toHaveAttribute("open");

    // Background container outside portaled <dialog> is isolated from AT and interaction.
    expect(container).toHaveAttribute("aria-hidden", "true");
    expect(container.inert).toBe(true);

    // Focus moved inside the modal immediately on open.
    expect(modal.contains(document.activeElement)).toBe(true);

    // Tab wraps within the modal without escaping to background controls.
    fireEvent.keyDown(window, { key: "Tab" });
    expect(modal.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(trigger);

    // Shift+Tab from first focusable wraps to last focusable inside modal.
    fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
    expect(modal.contains(document.activeElement)).toBe(true);

    // Pressing Escape closes the modal, clears isolation, and restores focus to trigger.
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() =>
      expect(
        screen.queryByTestId("onboarding-lx-modal"),
      ).not.toBeInTheDocument(),
    );
    expect(container).not.toHaveAttribute("aria-hidden");
    expect(container.inert).toBe(false);
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("renders a single Onboarding Guide entry in Simple Mode Settings whose 4/6 click opens the 6-item checklist drawer", async () => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter
            initialEntries={["/t/tenant-northstar/settings/models"]}
          >
            <InterfaceContext
              value={makeInterfaceContextValue({ simple: true })}
            >
              <OnboardingLxProvider
                accountId="acct-simple-dedupe"
                activeRoomId={undefined}
                anotherMeRoomId="room-am"
                inChat={false}
                inert={false}
                roomCount={1}
                tenantId="tenant-northstar"
              >
                <Routes>
                  <Route
                    element={<SettingsLayout />}
                    path="/t/:tenantId/settings"
                  >
                    <Route element={<p>Models view</p>} path="models" />
                  </Route>
                </Routes>
              </OnboardingLxProvider>
            </InterfaceContext>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Duplicate pill in top return bar is removed; only the essentials nav entry exists.
    expect(
      screen.queryByTestId("simple-settings-open-guide"),
    ).not.toBeInTheDocument();
    const navGuideBtn = screen.getByTestId("simple-settings-nav-guide");
    expect(navGuideBtn).toBeVisible();
    expect(
      screen.getAllByRole("button", { name: /Onboarding Guide/i }),
    ).toHaveLength(1);

    // Clicking the progress-badged entry opens the 6-item checklist drawer (not the 2-step modal).
    const bar = screen.getByTestId("simple-settings-return-bar");
    expect(bar).toContainElement(
      screen.getByTestId("simple-settings-quick-pair-phone"),
    );
    expect(screen.getByTestId("simple-settings-back-btn")).toHaveAttribute(
      "data-desktop-no-drag",
      "",
    );
    expect(
      screen.getByTestId("simple-settings-quick-pair-phone"),
    ).toHaveAttribute("data-desktop-no-drag", "");
    const bounds = vi
      .spyOn(bar, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(0, 44, 1573, 43));
    fireEvent.click(navGuideBtn);
    const drawer = await screen.findByTestId("onboarding-lx-checklist-drawer");
    expect(drawer).toBeVisible();
    const backdrop = screen.getByTestId("onboarding-lx-checklist-backdrop");
    expect(backdrop.style.getPropertyValue("--olx-settings-bar-bottom")).toBe(
      "87px",
    );
    expect(
      document.getElementById("lingerx-onboarding-lx-styles")?.textContent,
    ).toContain("var(--olx-settings-bar-bottom, 0px)");
    expect(getComputedStyle(drawer).maxHeight).toBe("100%");
    bounds.mockReturnValue(new DOMRect(0, 56, 320, 75));
    fireEvent.resize(window);
    expect(backdrop.style.getPropertyValue("--olx-settings-bar-bottom")).toBe(
      "131px",
    );
    expect(screen.queryByTestId("onboarding-lx-modal")).not.toBeInTheDocument();
  });

  it("hides Left navigation customization in General Settings under Simple Mode and shows it in Expert Mode", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const simpleView = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={[`/t/${tenantId}/settings/general`]}>
            <InterfaceContext
              value={makeInterfaceContextValue({ simple: true })}
            >
              <Routes>
                <Route
                  element={<AccountSettingsPage />}
                  path="/t/:tenantId/settings/general"
                />
              </Routes>
            </InterfaceContext>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await screen.findByText("Interface language");
    expect(screen.queryByText("Left navigation")).toBeNull();
    simpleView.unmount();

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={[`/t/${tenantId}/settings/general`]}>
            <InterfaceContext
              value={makeInterfaceContextValue({ simple: false })}
            >
              <Routes>
                <Route
                  element={<AccountSettingsPage />}
                  path="/t/:tenantId/settings/general"
                />
              </Routes>
            </InterfaceContext>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Left navigation")).toBeVisible();
  });

  it("localizes direct chat route loading label in zh-CN instead of leaking raw 'Chat'", async () => {
    await setLanguage("zh-CN");
    const runtime = createTestTeamHubRuntime();
    const directRoom = {
      ...runtime.seed.rooms[0]!,
      id: "room-another-me",
      kind: "direct" as const,
      name: "Chat",
    };

    render(
      <AuthenticatedRouteLoading
        pathname="/t/tenant-northstar/rooms/room-another-me/chat"
        rooms={[directRoom]}
      />,
    );

    const status = screen.getByRole("status", {
      name: zhCN.chat.loadingConversation,
    });
    expect(status).toHaveTextContent(zhCN.chat.loadingConversationStatus);
    expect(status.textContent).not.toContain("Chat");
  });

  it("portals OnboardingLxChecklistDrawer with inert/aria-hidden isolation, Tab focus trap, and a single Close guide button (#1505)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/me/phones", () => ({ items: [] }));
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    function ChecklistTrigger() {
      const onboarding = useOnboardingLx();
      return (
        <button
          data-testid="open-checklist-trigger"
          onClick={() => onboarding.setChecklistOpen(true)}
          type="button"
        >
          Open checklist
        </button>
      );
    }

    const { container } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter
            initialEntries={["/t/tenant-northstar/settings/shortcuts"]}
          >
            <InterfaceContext
              value={makeInterfaceContextValue({ simple: true })}
            >
              <OnboardingLxProvider
                accountId="acct-checklist-a11y"
                activeRoomId={undefined}
                anotherMeRoomId="room-am"
                inChat={false}
                inert={false}
                roomCount={1}
                tenantId="tenant-northstar"
              >
                <ChecklistTrigger />
              </OnboardingLxProvider>
            </InterfaceContext>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const trigger = screen.getByTestId("open-checklist-trigger");
    trigger.focus();
    fireEvent.click(trigger);

    const drawer = await screen.findByTestId("onboarding-lx-checklist-drawer");
    expect(
      screen
        .getByTestId("onboarding-lx-checklist-backdrop")
        .style.getPropertyValue("--olx-settings-bar-bottom"),
    ).toBe("");
    expect(container).toHaveAttribute("aria-hidden", "true");
    expect(container.inert).toBe(true);

    // Exactly ONE accessible "Close guide" button (no duplicate backdrop button)
    expect(screen.getAllByRole("button", { name: "Close guide" })).toHaveLength(
      1,
    );

    // Tab wraps within the checklist drawer
    fireEvent.keyDown(window, { key: "Tab" });
    expect(drawer.contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
    expect(drawer.contains(document.activeElement)).toBe(true);

    // Escape closes drawer and restores background isolation
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() =>
      expect(
        screen.queryByTestId("onboarding-lx-checklist-drawer"),
      ).not.toBeInTheDocument(),
    );
    expect(container).not.toHaveAttribute("aria-hidden");
    expect(container.inert).toBe(false);
  });

  it("allows hiding the HUD Island preview in OnboardingLxModal even when hudIslandEnabled is true and includes Pure Black OLED style overrides", async () => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const prevDesktop = (window as { lingerDesktop?: unknown }).lingerDesktop;
    const mockDesktopState = {
      platform: "darwin",
      version: "0.21.0",
      enrolled: true,
      openAtLogin: true,
      hudIslandEnabled: true,
      shortcuts: {
        quickPanel: {
          enabled: true,
          accelerator: "CommandOrControl+Alt+Space",
          defaultAccelerator: "CommandOrControl+Alt+Space",
          alternateAccelerator: "Alt+Space",
          registered: true,
          conflict: false,
        },
        quickNoteAccelerator: "CommandOrControl+Shift+L",
        platform: "darwin",
      },
      radar: {
        scannedAt: "2026-12-25T00:00:00Z",
        durationMs: 12,
        outboundBytes: 0,
        scanning: false,
        hardware: {
          platform: "darwin",
          arch: "arm64",
          totalMemoryBytes: 24 * 1024 ** 3,
          unifiedMemory: true,
          tier: "high",
          diskSufficient: true,
        },
        harnesses: [],
        engines: [],
        installAudit: null,
        summary: {
          hasReadyLocalEngine: false,
          hasReadyHarness: false,
          hasMagpie: false,
          readyCount: 0,
        },
      },
      backgroundResume: null,
      grantedFolders: [],
      completedAt: "2026-12-25T00:00:00Z",
      checklistDismissed: false,
      milestones: {},
    };
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      platform: "darwin",
      onboardingLx: {
        getState: vi.fn(async () => mockDesktopState),
        onState: vi.fn(() => () => {}),
        onOpen: vi.fn(() => () => {}),
        open: vi.fn(async () => undefined),
        refreshRadar: vi.fn(async () => mockDesktopState),
        setQuickPanelShortcut: vi.fn(async () => mockDesktopState),
        tryQuickPanel: vi.fn(async () => mockDesktopState),
        setOpenAtLogin: vi.fn(async () => mockDesktopState),
        setHudIsland: vi.fn(async () => mockDesktopState),
        pickReadOnlyFolder: vi.fn(async () => ({
          granted: null,
          state: mockDesktopState,
        })),
        updateState: vi.fn(async () => mockDesktopState),
        cancelBackgroundDownload: vi.fn(async () => mockDesktopState),
      },
    };
    try {
      render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter
              initialEntries={["/t/tenant-northstar/rooms/room-am/chat"]}
            >
              <InterfaceContext
                value={makeInterfaceContextValue({ simple: false })}
              >
                <OnboardingLxProvider
                  accountId="acct-hud-preview"
                  activeRoomId="room-am"
                  anotherMeRoomId="room-am"
                  inChat
                  inert={false}
                  roomCount={1}
                  tenantId="tenant-northstar"
                >
                  <ModalTriggerButton />
                </OnboardingLxProvider>
              </InterfaceContext>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      fireEvent.click(screen.getByTestId("open-guide-trigger"));
      await screen.findByTestId("onboarding-lx-modal");

      const previewBtn = await screen.findByTestId(
        "onboarding-lx-preview-island-btn",
      );
      expect(previewBtn).not.toHaveAttribute("data-voice-close");
      await waitFor(() =>
        expect(
          screen.getByTestId("onboarding-lx-island-preview"),
        ).toBeVisible(),
      );

      // Clicking "Hide preview" hides the preview pill even while hudIslandEnabled=true.
      fireEvent.click(previewBtn);
      await waitFor(() =>
        expect(screen.queryByTestId("onboarding-lx-island-preview")).toBeNull(),
      );

      // Pure Black OLED overrides exist in the injected stylesheet.
      const styleText =
        document.getElementById("lingerx-onboarding-lx-styles")?.textContent ??
        "";
      expect(styleText).toContain(
        ':root[data-theme="dark"][data-theme-variant="black"] .olx-modal',
      );
    } finally {
      if (prevDesktop === undefined) {
        delete (window as { lingerDesktop?: unknown }).lingerDesktop;
      } else {
        (window as { lingerDesktop?: unknown }).lingerDesktop = prevDesktop;
      }
    }
  });
});
