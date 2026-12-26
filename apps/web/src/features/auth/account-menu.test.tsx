import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  initLiveAtmosphere,
  resetLiveAtmosphereForTest,
} from "@/app/live-atmosphere";
import { resetThemeForTest, setThemePreference } from "@/app/theme";
import { AccountMenu } from "@/features/auth/account-menu";
import { OnboardingLxContext } from "@/features/onboarding-lx/bridge";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import {
  type DesktopUpdateState,
  useDesktopUpdate,
} from "@/features/auth/desktop-update";
import {
  LOGOUT_UNSAVED_DOCUMENT_MESSAGE,
  useLogout,
} from "@/features/auth/use-logout";
import { DESKTOP_UPDATE_PANEL_OPEN_EVENT } from "@/features/desktop-update/desktop-update-panel-trigger";
import { browserRoomMessageOutbox } from "@/features/rooms/chat/room-message-outbox";
import { registerOpenDocumentSession } from "@/features/rooms/documents/room-document-local-copies";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubCurrentIdentity } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

const identity = {
  account: { id: "account-1", email: "owner@linger.local" },
  actors: [{ id: "actor-1", tenant_id: "tenant-1", display_name: "owner" }],
} as unknown as TeamHubCurrentIdentity;

const desktop = window as { lingerDesktop?: Record<string, unknown> };

function installDesktop(
  state: DesktopUpdateState,
  extras: Record<string, unknown> = {},
) {
  let listener: ((next: DesktopUpdateState) => void) | undefined;
  const off = vi.fn(() => {
    listener = undefined;
  });
  const update = {
    getState: vi.fn(async () => state),
    onState: vi.fn((callback: (next: DesktopUpdateState) => void) => {
      listener = callback;
      return off;
    }),
    install: vi.fn(async () => {}),
    check: vi.fn(async () => {}),
  };
  desktop.lingerDesktop = { version: "0.1.3", update, ...extras };
  return {
    update,
    off,
    push: (next: DesktopUpdateState) => act(() => listener?.(next)),
  };
}

function renderMenu(options?: {
  expanded?: boolean;
  onNavigate?: () => void;
  onOpenSettings?: () => void;
}) {
  return render(
    <AccountMenu
      expanded={options?.expanded}
      identity={identity}
      tenantId="tenant-1"
      isPending={false}
      onLogout={vi.fn()}
      onNavigate={options?.onNavigate ?? vi.fn()}
      onOpenSettings={options?.onOpenSettings ?? vi.fn()}
    />,
  );
}

async function openMenu() {
  fireEvent.click(screen.getByRole("button", { name: "Account menu" }));
  return screen.getByRole("menu", { name: "Account menu" });
}

afterEach(async () => {
  delete desktop.lingerDesktop;
  vi.restoreAllMocks();
  await setLanguage("en");
});

describe("AccountMenu v4 popover", () => {
  it("hides desktop-only rows in a browser and lets the identity row open General settings", async () => {
    const onNavigate = vi.fn();
    const onOpenSettings = vi.fn();
    renderMenu({ onNavigate, onOpenSettings });
    const menu = await openMenu();

    expect(
      within(menu).queryByRole("menuitem", { name: "Save diagnostics" }),
    ).toBeNull();
    expect(
      within(menu).queryByRole("menuitem", { name: /Check for Updates/ }),
    ).toBeNull();
    expect(within(menu).queryByText("Language")).toBeNull();
    expect(
      screen.getAllByRole("menuitem").map((item) => item.getAttribute("role")),
    ).toHaveLength(2);
    expect(
      within(menu).getByRole("menuitem", { name: "Settings" }),
    ).toBeVisible();
    expect(
      within(menu).getByRole("menuitem", { name: "Log out" }),
    ).toBeVisible();

    fireEvent.click(within(menu).getByRole("button", { name: /owner/ }));
    expect(onNavigate).toHaveBeenCalledOnce();
    expect(onOpenSettings).toHaveBeenCalledOnce();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("shows a truncated display name beside the avatar when the rail is expanded", () => {
    const view = renderMenu({ expanded: false });
    const collapsedTrigger = screen.getByRole("button", {
      name: "Account menu",
    });
    expect(
      within(collapsedTrigger).queryByTestId("account-menu-display-name"),
    ).toBeNull();

    view.rerender(
      <AccountMenu
        expanded
        identity={identity}
        tenantId="tenant-1"
        isPending={false}
        onLogout={vi.fn()}
        onNavigate={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );
    const expandedTrigger = screen.getByRole("button", {
      name: "Account menu",
    });
    expect(expandedTrigger).toHaveClass("w-full", "justify-start", "gap-2");
    const label = within(expandedTrigger).getByTestId(
      "account-menu-display-name",
    );
    expect(label).toHaveTextContent("owner");
    expect(label).toHaveClass("truncate");
    expect(label).toHaveAttribute("title", "owner");
  });

  it("shows a clean single-line Check for Updates row without a trailing version when idle and checks on click", async () => {
    const { update } = installDesktop({ kind: "idle" });
    renderMenu();
    await vi.waitFor(() => expect(update.getState).toHaveBeenCalled());
    const menu = await openMenu();
    const updatesItem = within(menu).getByRole("menuitem", {
      name: "Check for Updates",
    });
    expect(updatesItem).not.toHaveTextContent("0.1.3");
    expect(updatesItem).not.toHaveTextContent(/Current/i);
    expect(updatesItem).toBeEnabled();
    expect(screen.queryByTestId("account-update-dot")).toBeNull();
    expect(screen.queryByTestId("account-menu-update-dot")).toBeNull();

    fireEvent.click(updatesItem);
    expect(update.check).toHaveBeenCalledOnce();
    // Stays open so checking feedback remains visible in place.
    expect(screen.getByRole("menu", { name: "Account menu" })).toBeVisible();
  });

  it("follows download to ready, shows amber dot with target version, and installs on click", async () => {
    const { update, push } = installDesktop({
      kind: "downloading",
      version: "0.1.4",
    });
    renderMenu();
    const menu = await openMenu();
    await vi.waitFor(() =>
      expect(menu).toHaveTextContent("Downloading update…"),
    );
    const updatesItem = within(menu).getByRole("menuitem", {
      name: /Check for Updates/,
    });
    expect(updatesItem).toHaveTextContent("v0.1.4");
    expect(updatesItem).toBeEnabled();
    expect(screen.queryByTestId("account-update-dot")).toBeNull();

    push({ kind: "ready", version: "0.1.4" });
    expect(updatesItem).toHaveTextContent("v0.1.4");
    expect(updatesItem).toHaveTextContent("Ready to update");
    expect(screen.getByTestId("account-update-dot")).toBeInTheDocument();
    expect(screen.getByTestId("account-menu-update-dot")).toBeInTheDocument();
    fireEvent.click(updatesItem);
    expect(update.install).toHaveBeenCalledOnce();
    expect(update.check).not.toHaveBeenCalled();
  });

  it("offers download via install() with target version badge when an update is available", async () => {
    const { update } = installDesktop({ kind: "available", version: "0.1.4" });
    renderMenu();
    const menu = await openMenu();
    await vi.waitFor(() =>
      expect(menu).toHaveTextContent("New version available"),
    );
    const updatesItem = within(menu).getByRole("menuitem", {
      name: /Check for Updates/,
    });
    expect(updatesItem).toHaveTextContent("v0.1.4");
    expect(screen.getByTestId("account-update-dot")).toBeInTheDocument();
    expect(screen.getByTestId("account-menu-update-dot")).toBeInTheDocument();
    fireEvent.click(updatesItem);
    expect(update.install).toHaveBeenCalledOnce();
  });

  it("shows friendly failure status without exposing raw errors and retries check when clicking Check for Updates", async () => {
    const { update, push } = installDesktop({
      kind: "failed",
      phase: "install",
      errorCode: "unknown",
      error: "Update package does not match its checksum",
    });
    renderMenu();
    const menu = await openMenu();
    await vi.waitFor(() => expect(menu).toHaveTextContent("Update failed"));
    expect(menu).not.toHaveTextContent("checksum");
    expect(screen.queryByTestId("account-update-dot")).toBeNull();

    push({
      kind: "failed",
      phase: "check",
      errorCode: "network",
      error: "net::ERR_INTERNET_DISCONNECTED",
    });
    await vi.waitFor(() =>
      expect(menu).toHaveTextContent("Couldn't check for updates"),
    );
    expect(menu).not.toHaveTextContent("ERR_INTERNET_DISCONNECTED");

    fireEvent.click(
      within(menu).getByRole("menuitem", { name: /Check for Updates/ }),
    );
    expect(update.check).toHaveBeenCalledOnce();
    expect(update.install).not.toHaveBeenCalled();
  });

  it("shows disabled Check for Updates row without a version badge when the update bridge is absent", async () => {
    desktop.lingerDesktop = { version: "0.1.2" };
    renderMenu();
    const menu = await openMenu();
    const updatesItem = within(menu).getByRole("menuitem", {
      name: "Check for Updates",
    });
    expect(updatesItem).not.toHaveTextContent("0.1.2");
    expect(updatesItem).toBeDisabled();
    expect(screen.queryByTestId("account-update-dot")).toBeNull();
  });

  it("subscribes once across rerenders and unsubscribes on unmount", async () => {
    const { update, off } = installDesktop({ kind: "idle" });
    const view = renderMenu();
    view.rerender(
      <AccountMenu
        identity={identity}
        tenantId="tenant-1"
        isPending
        onLogout={vi.fn()}
        onNavigate={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );
    expect(update.onState).toHaveBeenCalledOnce();
    expect(off).not.toHaveBeenCalled();
    view.unmount();
    expect(off).toHaveBeenCalledOnce();
  });

  it("lets the user switch appearance in one click from the menu header", async () => {
    renderMenu();
    const menu = await openMenu();
    const appearance = within(menu).getByRole("radiogroup", {
      name: "Appearance",
    });

    const darkOption = within(appearance).getByRole("radio", { name: "Dark" });
    fireEvent.click(darkOption);
    expect(darkOption).toHaveAttribute("aria-checked", "true");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(document.documentElement.dataset.themeVariant).toBeUndefined();

    const blackOption = within(appearance).getByRole("radio", {
      name: "Black",
    });
    fireEvent.click(blackOption);
    expect(blackOption).toHaveAttribute("aria-checked", "true");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(document.documentElement.dataset.themeVariant).toBe("black");

    const lightOption = within(appearance).getByRole("radio", {
      name: "Light",
    });
    fireEvent.click(lightOption);
    expect(lightOption).toHaveAttribute("aria-checked", "true");
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(document.documentElement.dataset.themeVariant).toBeUndefined();
  });

  it("widens the account menu and keeps theme icons non-shrinking so labels fit", async () => {
    renderMenu();
    const menu = await openMenu();
    expect(menu).toHaveClass("w-[264px]");
    expect(menu).toHaveClass("max-w-[calc(100vw-16px)]");

    const appearance = within(menu).getByRole("radiogroup", {
      name: "Appearance",
    });
    const radios = within(appearance).getAllByRole("radio");
    expect(radios.map((radio) => radio.textContent)).toEqual([
      "System",
      "Light",
      "Dark",
      "Black",
    ]);
    for (const radio of radios) {
      expect(radio).toHaveClass("min-w-0");
      const icon = radio.querySelector("svg");
      expect(icon).not.toBeNull();
      expect(icon).toHaveClass("shrink-0");
    }
  });
});

function AccountMenuWithLogout({
  currentIdentity,
  tenantId,
}: {
  currentIdentity: TeamHubCurrentIdentity;
  tenantId: string;
}) {
  const logout = useLogout();
  return (
    <AccountMenu
      identity={currentIdentity}
      tenantId={tenantId}
      isPending={logout.isPending}
      onLogout={logout.mutate}
      onNavigate={vi.fn()}
      onOpenSettings={vi.fn()}
    />
  );
}

describe("AccountMenu unsaved document logout confirmation", () => {
  it("renders a ModalDialog instead of window.confirm when logging out with unsaved edits", async () => {
    const runtime = createTestTeamHubRuntime();
    const revoke = vi.fn(() => undefined);
    runtime.server.on("POST", "/v0/auth/logout", revoke);
    vi.spyOn(browserRoomMessageOutbox, "clearAccount").mockResolvedValue();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    const { unregister } = registerOpenDocumentSession({
      actorId: runtime.seed.identity.actors[0]!.id,
      close: async () => undefined,
      documentId: "document-1",
      hasUnsavedChanges: () => true,
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    try {
      render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter initialEntries={["/t/tenant-northstar/rooms"]}>
              <Routes>
                <Route path="/login" element={<p>Signed out</p>} />
                <Route
                  path="*"
                  element={
                    <AccountMenuWithLogout
                      currentIdentity={runtime.seed.identity}
                      tenantId="tenant-northstar"
                    />
                  }
                />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      await openMenu();
      fireEvent.click(screen.getByRole("menuitem", { name: "Log out" }));

      expect(confirm).not.toHaveBeenCalled();
      const dialog = screen.getByRole("dialog", {
        name: "Unsaved Document edits",
      });
      expect(dialog).toHaveTextContent(LOGOUT_UNSAVED_DOCUMENT_MESSAGE);
      expect(revoke).not.toHaveBeenCalled();

      fireEvent.click(within(dialog).getByRole("button", { name: "Stay" }));
      expect(
        screen.queryByRole("dialog", { name: "Unsaved Document edits" }),
      ).toBeNull();
      expect(revoke).not.toHaveBeenCalled();

      await openMenu();
      fireEvent.click(screen.getByRole("menuitem", { name: "Log out" }));
      const reopened = screen.getByRole("dialog", {
        name: "Unsaved Document edits",
      });
      fireEvent.click(
        within(reopened).getByRole("button", { name: "Log out anyway" }),
      );

      await waitFor(() => expect(revoke).toHaveBeenCalledOnce());
      expect(await screen.findByText("Signed out")).toBeVisible();
    } finally {
      unregister();
    }
  });

  it("refreshes appVersion in useDesktopUpdate from update.getInfo after an update settles to idle", async () => {
    let appVersion = "0.1.10-v2test.0";
    const { update, push } = installDesktop({
      kind: "ready",
      version: "0.1.10-v2test.1",
    });
    (update as Record<string, unknown>).getInfo = vi.fn(async () => ({
      shellVersion: "0.1.10-v2test.0",
      appVersion,
      channel: "stable",
    }));

    function VersionProbe() {
      const info = useDesktopUpdate();
      return <span data-testid="desktop-version-probe">{info?.version}</span>;
    }
    render(<VersionProbe />);
    await vi.waitFor(() =>
      expect(screen.getByTestId("desktop-version-probe")).toHaveTextContent(
        "0.1.10-v2test.0",
      ),
    );

    appVersion = "0.1.10-v2test.1";
    push({ kind: "idle" });
    await vi.waitFor(() =>
      expect(screen.getByTestId("desktop-version-probe")).toHaveTextContent(
        "0.1.10-v2test.1",
      ),
    );
  });

  it("presents unified update statuses and target version across web, backend, and shell scopes", async () => {
    const { update, push } = installDesktop({
      kind: "downloading",
      version: "0.1.10-v2test.1",
      scope: "web",
    });
    renderMenu();
    const menu = await openMenu();

    await vi.waitFor(() =>
      expect(menu).toHaveTextContent("Downloading update…"),
    );
    expect(menu).toHaveTextContent("v0.1.10-v2test.1");

    push({ kind: "ready", version: "0.1.10-v2test.1", scope: "web" });
    expect(menu).toHaveTextContent("Ready to update");
    expect(menu).toHaveTextContent("v0.1.10-v2test.1");
    expect(screen.getByTestId("account-update-dot")).toBeInTheDocument();
    fireEvent.click(
      within(menu).getByRole("menuitem", { name: /Check for Updates/ }),
    );
    expect(update.install).toHaveBeenCalledOnce();

    const reopened = await openMenu();
    push({ kind: "waiting", version: "0.1.10-v2test.2", scope: "backend" });
    expect(reopened).toHaveTextContent("Will update when tasks finish");
    expect(reopened).toHaveTextContent("v0.1.10-v2test.2");

    push({ kind: "installing", version: "0.1.10-v2test.2", scope: "backend" });
    expect(reopened).toHaveTextContent("Updating…");
    expect(reopened).toHaveTextContent("v0.1.10-v2test.2");

    push({ kind: "ready", version: "0.2.0", scope: "shell" });
    expect(reopened).toHaveTextContent("Ready to update");
    expect(reopened).toHaveTextContent("v0.2.0");
  });

  it("runs Save diagnostics from the popover and surfaces failures inline", async () => {
    const save = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("disk full"))
      .mockResolvedValueOnce(undefined);
    installDesktop({ kind: "idle" }, { diagnostics: { save } });

    renderMenu();
    const menu = await openMenu();
    const diagItem = within(menu).getByRole("menuitem", {
      name: "Save diagnostics",
    });

    fireEvent.click(diagItem);
    expect(await within(menu).findByRole("alert")).toHaveTextContent(
      "Diagnostics could not be saved. Try again.",
    );

    fireEvent.click(
      within(menu).getByRole("menuitem", { name: /Save diagnostics/ }),
    );
    await vi.waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(save).toHaveBeenCalledTimes(2);
  });

  it("traverses the profile row and menu items with keyboard arrows", async () => {
    renderMenu();
    const menu = await openMenu();
    const profileButton = within(menu).getByRole("button", { name: /owner/ });
    const atmosphereToggle = within(menu).getByTestId(
      "account-menu-atmosphere-toggle",
    );
    const settingsItem = within(menu).getByRole("menuitem", {
      name: "Settings",
    });
    const logOutItem = within(menu).getByRole("menuitem", { name: "Log out" });

    settingsItem.focus();
    fireEvent.keyDown(settingsItem, { key: "ArrowUp" });
    expect(atmosphereToggle).toHaveFocus();

    fireEvent.keyDown(atmosphereToggle, { key: "ArrowUp" });
    expect(profileButton).toHaveFocus();

    fireEvent.keyDown(profileButton, { key: "ArrowUp" });
    expect(logOutItem).toHaveFocus();

    fireEvent.keyDown(logOutItem, { key: "ArrowDown" });
    expect(profileButton).toHaveFocus();

    // Toggling Live Atmosphere updates aria-pressed without closing the menu.
    const initialPressed = atmosphereToggle.getAttribute("aria-pressed");
    fireEvent.click(atmosphereToggle);
    expect(atmosphereToggle.getAttribute("aria-pressed")).toBe(
      initialPressed === "true" ? "false" : "true",
    );
    fireEvent.click(atmosphereToggle);
    expect(atmosphereToggle.getAttribute("aria-pressed")).toBe(initialPressed);

    // When focus is outside the enabled control list, ArrowUp wraps to the last item.
    menu.focus();
    fireEvent.keyDown(menu, { key: "ArrowUp" });
    expect(logOutItem).toHaveFocus();
  });

  it("dispatches the desktop update sheet open event when Updates is clicked and closes the popover", async () => {
    const { update } = installDesktop({
      kind: "downloading",
      version: "0.2.3",
    });
    const onOpenPanel = vi.fn((event: Event) => event.preventDefault());
    window.addEventListener(DESKTOP_UPDATE_PANEL_OPEN_EVENT, onOpenPanel);
    try {
      renderMenu();
      const menu = await openMenu();
      fireEvent.click(
        within(menu).getByRole("menuitem", { name: /Check for Updates/ }),
      );
      expect(onOpenPanel).toHaveBeenCalledOnce();
      expect(update.install).not.toHaveBeenCalled();
      expect(update.check).not.toHaveBeenCalled();
      expect(screen.queryByRole("menu")).toBeNull();
    } finally {
      window.removeEventListener(DESKTOP_UPDATE_PANEL_OPEN_EVENT, onOpenPanel);
    }
  });

  it("hides email, Log out, duplicate Local workspace label, and avatar dot in pure local desktop mode", async () => {
    installDesktop(
      { kind: "ready", version: "0.2.3" },
      {
        localServer: { owned: vi.fn(async () => true) },
      },
    );
    const blankNameIdentity = {
      account: { id: "account-1", email: "admin@gmail.com" },
      actors: [{ id: "actor-1", tenant_id: "tenant-1", display_name: "" }],
    } as unknown as TeamHubCurrentIdentity;
    render(
      <AccountMenu
        hideUpdateDot
        identity={blankNameIdentity}
        tenantId="tenant-1"
        isPending={false}
        onLogout={vi.fn()}
        onNavigate={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );
    const menu = await openMenu();
    await vi.waitFor(() => {
      expect(within(menu).getAllByText("Local workspace")).toHaveLength(1);
      expect(within(menu).getByTestId("account-menu-update-dot")).toBeVisible();
    });
    expect(screen.queryByTestId("account-update-dot")).toBeNull();
    expect(menu).not.toHaveTextContent("admin@gmail.com");
    expect(
      within(menu).queryByRole("menuitem", { name: "Log out" }),
    ).toBeNull();
  });

  it("shows check-failed copy without an avatar update dot when update check fails, in EN and zh-CN", async () => {
    const err =
      "Error: Refusing direct update connection to restricted IP address";
    const { push } = installDesktop({
      kind: "failed",
      phase: "check",
      error: err,
    });

    renderMenu();
    // Wait for initial state fetch; check failure must not light up the avatar update dot.
    await waitFor(() => {
      expect(screen.queryByTestId("account-update-dot")).toBeNull();
    });

    const menu = await openMenu();
    expect(within(menu).getByText("Couldn't check for updates")).toBeVisible();
    expect(menu.textContent).not.toContain(err);
    expect(within(menu).queryByTestId("account-menu-update-dot")).toBeNull();

    // Download failure still uses the update-failed wording without leaking raw status text.
    push({
      kind: "failed",
      phase: "download",
      version: "0.8.0",
      error: "HTTP 503",
    });
    expect(within(menu).getByText("Update failed")).toBeVisible();
    expect(menu.textContent).not.toContain("503");

    // Switch to zh-CN and back to phase: 'check' to verify localized wording.
    push({
      kind: "failed",
      phase: "check",
      error: err,
    });
    await act(async () => {
      await setLanguage("zh-CN");
    });
    expect(within(menu).getByText(zhCN.accountMenu.checkFailed)).toBeVisible();
    expect(menu.textContent).not.toContain(err);
  });

  it("hosts relocated global Interface mode, Pair Phone, and Onboarding Guide entries when shell contexts are active", async () => {
    const choose = vi.fn();
    const openPhonePairing = vi.fn();
    const openGuide = vi.fn();
    const onNavigate = vi.fn();

    render(
      <InterfaceContext
        value={
          {
            choose,
            preview: false,
            simple: false,
          } as unknown as React.ContextType<typeof InterfaceContext>
        }
      >
        <OnboardingLxContext
          value={
            {
              openGuide,
              openPhonePairing,
            } as unknown as React.ContextType<typeof OnboardingLxContext>
          }
        >
          <AccountMenu
            identity={identity}
            isPending={false}
            onLogout={vi.fn()}
            onNavigate={onNavigate}
            onOpenSettings={vi.fn()}
            tenantId="tenant-1"
          />
        </OnboardingLxContext>
      </InterfaceContext>,
    );

    const menu = await openMenu();
    const switchItem = within(menu).getByRole("menuitem", {
      name: "Switch to Everyday",
    });
    fireEvent.click(switchItem);
    expect(choose).toHaveBeenCalledWith("simple");
    expect(onNavigate).toHaveBeenCalledTimes(1);

    const reopened = await openMenu();
    fireEvent.click(
      within(reopened).getByRole("menuitem", { name: "Pair Phone" }),
    );
    expect(openPhonePairing).toHaveBeenCalledOnce();

    const reopenedAgain = await openMenu();
    fireEvent.click(
      within(reopenedAgain).getByRole("menuitem", { name: "Onboarding Guide" }),
    );
    expect(openGuide).toHaveBeenCalledWith({ mode: "revisit" });
  });

  it("shows in-place checking and up-to-date feedback inside AccountMenu and opens the update sheet when a new version is found", async () => {
    let resolveCheck!: () => void;
    const { update, push } = installDesktop({ kind: "idle" });
    update.check.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveCheck = resolve;
        }),
    );
    const onOpenPanel = vi.fn((event: Event) => event.preventDefault());
    window.addEventListener(DESKTOP_UPDATE_PANEL_OPEN_EVENT, onOpenPanel);

    try {
      renderMenu();
      await vi.waitFor(() => expect(update.getState).toHaveBeenCalled());
      const menu = await openMenu();
      const updatesRow = within(menu).getByRole("menuitem", {
        name: "Check for Updates",
      });

      // Clicking while idle keeps the menu open and shows inline checking state.
      fireEvent.click(updatesRow);
      expect(update.check).toHaveBeenCalledTimes(1);
      expect(screen.getByRole("menu", { name: "Account menu" })).toBeVisible();
      expect(updatesRow).toHaveTextContent("Checking for updates…");
      expect(updatesRow).toBeDisabled();
      expect(onOpenPanel).not.toHaveBeenCalled();

      // Settling in idle shows green up-to-date status with version right inside the menu row.
      await act(async () => {
        push({ kind: "idle" });
        resolveCheck();
      });
      await vi.waitFor(() =>
        expect(updatesRow).toHaveTextContent(/Up to date \(v0\.1\.3\)/),
      );
      expect(screen.getByRole("menu", { name: "Account menu" })).toBeVisible();
      expect(onOpenPanel).not.toHaveBeenCalled();

      // A second check that discovers an update closes the menu and opens the sheet directly.
      fireEvent.click(updatesRow);
      await act(async () => {
        push({ kind: "ready", version: "0.1.4", scope: "shell" });
        resolveCheck();
      });
      await vi.waitFor(() => expect(onOpenPanel).toHaveBeenCalledOnce());
      expect(screen.queryByRole("menu")).toBeNull();
    } finally {
      window.removeEventListener(DESKTOP_UPDATE_PANEL_OPEN_EVENT, onOpenPanel);
    }
  });

  it("exposes Gateway mode as the 3rd interface mode option when the desktop gatewayMode bridge is available", async () => {
    const checkBusy = vi.fn(async () => ({
      busy: false,
      activeOperations: 0,
      activeModelInvokes: 0,
      voiceActive: false,
      updateTransitioning: false,
    }));
    const enter = vi.fn(async () => ({
      ok: true as const,
      state: {
        appMode: "gateway" as const,
        phase: "gateway" as const,
        stoppedServicesCount: 6,
        stoppedServices: [],
        estimatedSavedBytes: 0,
        updatedAt: "2026-12-21T00:00:00Z",
      },
    }));
    installDesktop(
      { kind: "idle" },
      {
        gatewayMode: {
          getState: vi.fn(),
          checkBusy,
          enter,
          exit: vi.fn(),
          onState: vi.fn(() => () => {}),
        },
      },
    );
    render(
      <InterfaceContext
        value={
          {
            simple: false,
            preview: false,
            choose: vi.fn(),
          } as unknown as React.ContextType<typeof InterfaceContext>
        }
      >
        <AccountMenu
          identity={identity}
          tenantId="tenant-1"
          isPending={false}
          onLogout={vi.fn()}
          onNavigate={vi.fn()}
          onOpenSettings={vi.fn()}
        />
      </InterfaceContext>,
    );

    const menu = await openMenu();
    const switchToEveryday = within(menu).getByRole("menuitem", {
      name: "Switch to Everyday",
    });
    expect(switchToEveryday).toBeVisible();
    const gatewayOption = within(menu).getByRole("menuitem", {
      name: "Gateway Mode",
    });
    fireEvent.click(gatewayOption);
    await waitFor(() => expect(enter).toHaveBeenCalledWith(undefined));
  });

  it("prunes Everyday AccountMenu to <= 6 calm items and removes the permanent Evolution Atlas red dot in both modes (S1-08)", async () => {
    installDesktop(
      { kind: "idle" },
      {
        diagnostics: { save: vi.fn(async () => {}) },
        gatewayMode: {
          getState: vi.fn(),
          checkBusy: vi.fn(),
          enter: vi.fn(),
          exit: vi.fn(),
          onState: vi.fn(() => () => {}),
        },
      },
    );
    const onboardingValue = {
      completedCount: 1,
      totalCount: 6,
      state: { checklistDismissed: false, milestones: {} },
      openGuide: vi.fn(),
      openPhonePairing: vi.fn(),
      setChecklistOpen: vi.fn(),
    } as unknown as React.ContextType<typeof OnboardingLxContext>;

    const view = render(
      <InterfaceContext
        value={
          {
            simple: true,
            preview: false,
            choose: vi.fn(),
          } as unknown as React.ContextType<typeof InterfaceContext>
        }
      >
        <OnboardingLxContext value={onboardingValue}>
          <AccountMenu
            identity={identity}
            isPending={false}
            onLogout={vi.fn()}
            onNavigate={vi.fn()}
            onOpenEvolutionAtlas={vi.fn()}
            onOpenSettings={vi.fn()}
            onOpenWrapped={vi.fn()}
            tenantId="tenant-1"
          />
        </OnboardingLxContext>
      </InterfaceContext>,
    );

    const everydayMenu = await openMenu();
    const everydayItems = within(everydayMenu).getAllByRole("menuitem");
    expect(everydayItems.length).toBeLessThanOrEqual(6);
    expect(
      within(everydayMenu).queryByTestId("account-menu-atmosphere-toggle"),
    ).toBeNull();
    expect(
      within(everydayMenu).queryByTestId("account-menu-evolution-dot"),
    ).toBeNull();
    for (const hidden of [
      "Gateway Mode",
      "Save diagnostics",
      "Evolution Atlas",
      "LingerX Wrapped",
      "Onboarding Guide",
    ]) {
      expect(
        within(everydayMenu).queryByRole("menuitem", { name: hidden }),
      ).toBeNull();
    }
    expect(
      within(everydayMenu).getByRole("menuitem", {
        name: /Getting started checklist/,
      }),
    ).toBeVisible();

    // Engineering Mode keeps full power items while still omitting the permanent red dot on Evolution Atlas.
    view.rerender(
      <InterfaceContext
        value={
          {
            simple: false,
            preview: false,
            choose: vi.fn(),
          } as unknown as React.ContextType<typeof InterfaceContext>
        }
      >
        <OnboardingLxContext value={onboardingValue}>
          <AccountMenu
            identity={identity}
            isPending={false}
            onLogout={vi.fn()}
            onNavigate={vi.fn()}
            onOpenEvolutionAtlas={vi.fn()}
            onOpenSettings={vi.fn()}
            onOpenWrapped={vi.fn()}
            tenantId="tenant-1"
          />
        </OnboardingLxContext>
      </InterfaceContext>,
    );
    expect(
      within(everydayMenu).getByRole("menuitem", { name: "Evolution Atlas" }),
    ).toBeVisible();
    expect(
      within(everydayMenu).queryByTestId("account-menu-evolution-dot"),
    ).toBeNull();
    expect(
      within(everydayMenu).getByRole("menuitem", { name: "Gateway Mode" }),
    ).toBeVisible();
    expect(
      within(everydayMenu).getByRole("menuitem", { name: "Save diagnostics" }),
    ).toBeVisible();
  });

  it("supports roving tabIndex and Arrow keys on the theme radiogroup and mutes Live Atmosphere in Pure Black OLED", async () => {
    resetThemeForTest();
    resetLiveAtmosphereForTest();
    initLiveAtmosphere();
    setThemePreference("light");
    try {
      renderMenu();
      const menu = await openMenu();
      const group = within(menu).getByRole("radiogroup", {
        name: "Appearance",
      });
      const radios = within(group).getAllByRole("radio");
      expect(radios).toHaveLength(4);
      const [systemRadio, lightRadio, darkRadio, blackRadio] = radios as [
        HTMLButtonElement,
        HTMLButtonElement,
        HTMLButtonElement,
        HTMLButtonElement,
      ];

      expect(lightRadio).toHaveAttribute("aria-checked", "true");
      expect(lightRadio).toHaveAttribute("tabindex", "0");
      expect(systemRadio).toHaveAttribute("tabindex", "-1");
      expect(darkRadio).toHaveAttribute("tabindex", "-1");
      expect(blackRadio).toHaveAttribute("tabindex", "-1");

      // Read-only visual atmosphere toggle must not carry data-voice-risk="never".
      const atmoToggle = within(menu).getByTestId(
        "account-menu-atmosphere-toggle",
      );
      expect(atmoToggle).not.toHaveAttribute("data-voice-risk");
      expect(atmoToggle).toBeEnabled();
      expect(atmoToggle).toHaveAttribute("data-atmosphere-state", "active");

      // ArrowRight moves Light -> Dark, End jumps to Black (OLED).
      lightRadio.focus();
      fireEvent.keyDown(lightRadio, { key: "ArrowRight" });
      expect(darkRadio).toHaveAttribute("aria-checked", "true");
      expect(darkRadio).toHaveAttribute("tabindex", "0");
      expect(darkRadio).toHaveFocus();

      fireEvent.keyDown(darkRadio, { key: "End" });
      expect(blackRadio).toHaveAttribute("aria-checked", "true");
      expect(blackRadio).toHaveFocus();

      // In Pure Black OLED, the Live Atmosphere toggle is paused & disabled.
      expect(atmoToggle).toBeDisabled();
      expect(atmoToggle).toHaveAttribute("aria-pressed", "false");
      expect(atmoToggle).toHaveAttribute(
        "data-atmosphere-state",
        "paused-black",
      );
      expect(atmoToggle).toHaveTextContent("Paused on Pure Black theme");

      // Home jumps back to System and re-enables the toggle.
      fireEvent.keyDown(blackRadio, { key: "Home" });
      expect(systemRadio).toHaveAttribute("aria-checked", "true");
      expect(systemRadio).toHaveFocus();
      expect(atmoToggle).toBeEnabled();
    } finally {
      resetLiveAtmosphereForTest();
      resetThemeForTest();
    }
  });
});
