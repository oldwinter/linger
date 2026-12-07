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

import { AccountMenu } from "@/features/auth/account-menu";
import type { DesktopUpdateState } from "@/features/auth/desktop-update";
import {
  LOGOUT_UNSAVED_DOCUMENT_MESSAGE,
  useLogout,
} from "@/features/auth/use-logout";
import { browserRoomMessageOutbox } from "@/features/rooms/chat/room-message-outbox";
import { registerOpenDocumentSession } from "@/features/rooms/documents/room-document-local-copies";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubCurrentIdentity } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

const identity = {
  account: { id: "account-1", email: "owner@linger.local" },
  actors: [{ id: "actor-1", tenant_id: "tenant-1", display_name: "owner" }],
} as unknown as TeamHubCurrentIdentity;

const desktop = window as { lingerDesktop?: unknown };

function installDesktop(state: DesktopUpdateState) {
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
  desktop.lingerDesktop = { version: "0.1.3", update };
  return {
    update,
    off,
    push: (next: DesktopUpdateState) => act(() => listener?.(next)),
  };
}

function renderMenu() {
  return render(
    <AccountMenu
      identity={identity}
      tenantId="tenant-1"
      isPending={false}
      onLogout={vi.fn()}
      onNavigate={vi.fn()}
      onOpenSettings={vi.fn()}
    />,
  );
}

async function openMenu() {
  fireEvent.click(screen.getByRole("button", { name: "Account menu" }));
  return screen.getByRole("menu", { name: "Account menu" });
}

afterEach(() => {
  delete desktop.lingerDesktop;
  vi.restoreAllMocks();
});

describe("AccountMenu desktop update", () => {
  it("shows no version or update in a browser", async () => {
    renderMenu();
    const menu = await openMenu();
    expect(menu).not.toHaveTextContent("Version");
    expect(
      screen.getAllByRole("menuitem").map((item) => item.textContent),
    ).toEqual(["Settings", "Log out"]);
  });

  it("shows only the version while there is no update", async () => {
    const { update } = installDesktop({ kind: "idle" });
    renderMenu();
    await vi.waitFor(() => expect(update.getState).toHaveBeenCalled());
    const menu = await openMenu();
    expect(menu).toHaveTextContent("Version 0.1.3");
    expect(screen.queryByTestId("account-update-dot")).toBeNull();
    expect(
      screen.getAllByRole("menuitem").map((item) => item.textContent),
    ).toEqual(["Settings", "Log out"]);
  });

  it("follows the download to Restart to Update and marks the avatar", async () => {
    const { update, push } = installDesktop({
      kind: "downloading",
      version: "0.1.4",
    });
    renderMenu();
    const menu = await openMenu();
    await vi.waitFor(() =>
      expect(menu).toHaveTextContent("Downloading LingerX 0.1.4…"),
    );
    expect(screen.queryByRole("menuitem", { name: "Restart to Update" })).toBe(
      null,
    );
    expect(screen.queryByTestId("account-update-dot")).toBeNull();

    push({ kind: "ready", version: "0.1.4" });
    expect(menu).toHaveTextContent("LingerX 0.1.4 is ready to install");
    expect(screen.getByTestId("account-update-dot")).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Restart to Update" }),
    );
    expect(update.install).toHaveBeenCalledOnce();
    expect(update.check).not.toHaveBeenCalled();
  });

  it("offers the download page for an update the app cannot apply", async () => {
    const { update } = installDesktop({ kind: "available", version: "0.1.4" });
    renderMenu();
    const menu = await openMenu();
    await vi.waitFor(() =>
      expect(menu).toHaveTextContent("LingerX 0.1.4 is available"),
    );
    expect(screen.getByTestId("account-update-dot")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "Download Update" }));
    expect(update.install).toHaveBeenCalledOnce();
  });

  it("says why the update failed and checks again on Try Again", async () => {
    const { update } = installDesktop({
      kind: "failed",
      error: "Update package does not match its checksum",
    });
    renderMenu();
    const menu = await openMenu();
    await vi.waitFor(() =>
      expect(menu).toHaveTextContent(
        "Update failed: Update package does not match its checksum",
      ),
    );
    expect(screen.queryByTestId("account-update-dot")).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "Try Again" }));
    expect(update.check).toHaveBeenCalledOnce();
    expect(update.install).not.toHaveBeenCalled();
  });

  it("shows the version of a desktop build without the update bridge", async () => {
    desktop.lingerDesktop = { version: "0.1.2" };
    renderMenu();
    const menu = await openMenu();
    expect(menu).toHaveTextContent("Version 0.1.2");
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

    const lightOption = within(appearance).getByRole("radio", {
      name: "Light",
    });
    fireEvent.click(lightOption);
    expect(lightOption).toHaveAttribute("aria-checked", "true");
    expect(document.documentElement.dataset.theme).toBe("light");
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
    const unregister = registerOpenDocumentSession({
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

  it("displays appVersion from update.getInfo and refreshes it after an update settles to idle", async () => {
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

    renderMenu();
    const menu = await openMenu();
    await vi.waitFor(() =>
      expect(menu).toHaveTextContent("Version 0.1.10-v2test.0"),
    );

    appVersion = "0.1.10-v2test.1";
    push({ kind: "idle" });
    await vi.waitFor(() =>
      expect(menu).toHaveTextContent("Version 0.1.10-v2test.1"),
    );
  });

  it("distinguishes service updates (web/backend) from client major updates (shell)", async () => {
    const { update, push } = installDesktop({
      kind: "downloading",
      version: "0.1.10-v2test.1",
      scope: "web",
    });
    renderMenu();
    const menu = await openMenu();

    await vi.waitFor(() =>
      expect(menu).toHaveTextContent("Downloading service update…"),
    );

    push({ kind: "ready", version: "0.1.10-v2test.1", scope: "web" });
    expect(menu).toHaveTextContent("Service update available");
    expect(screen.getByTestId("account-update-dot")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "Update Services" }));
    expect(update.install).toHaveBeenCalledOnce();

    const reopened = await openMenu();
    push({ kind: "waiting", version: "0.1.10-v2test.2", scope: "backend" });
    expect(reopened).toHaveTextContent(
      "Will update services when tasks finish",
    );

    push({ kind: "installing", version: "0.1.10-v2test.2", scope: "backend" });
    expect(reopened).toHaveTextContent("Updating services…");

    // Client major update (scope: "shell") keeps Restart to Update wording.
    push({ kind: "ready", version: "0.2.0", scope: "shell" });
    expect(reopened).toHaveTextContent("LingerX 0.2.0 is ready to install");
    expect(
      screen.getByRole("menuitem", { name: "Restart to Update" }),
    ).toBeInTheDocument();
  });

  it("exposes Stop Tasks & Update Now and Cancel Waiting while waiting when supported by the desktop bridge", async () => {
    const installNow = vi.fn(async () => {});
    const cancelWait = vi.fn(async () => {});
    const { update, push } = installDesktop({
      kind: "waiting",
      version: "0.3.4",
    });
    (update as Record<string, unknown>).installNow = installNow;
    (update as Record<string, unknown>).cancelWait = cancelWait;

    renderMenu();
    const menu = await openMenu();
    await vi.waitFor(() =>
      expect(menu).toHaveTextContent("Updating to 0.3.4 when tasks finish"),
    );

    fireEvent.click(
      screen.getByRole("menuitem", { name: "Stop Tasks & Update Now" }),
    );
    expect(installNow).toHaveBeenCalledOnce();

    await openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Cancel Waiting" }));
    expect(cancelWait).toHaveBeenCalledOnce();

    const reopened = await openMenu();
    push({ kind: "waiting", version: "0.3.4", scope: "backend" });
    expect(reopened).toHaveTextContent(
      "Will update services when tasks finish",
    );
    expect(
      screen.getByRole("menuitem", {
        name: "Stop Tasks & Update Services Now",
      }),
    ).toBeInTheDocument();
  });

  it("shows download progress, speed, Cancel Download, and Download in Browser when supported", async () => {
    const cancelDownload = vi.fn(async () => {});
    const openDownloadPage = vi.fn(async () => {});
    const { update, push } = installDesktop({
      kind: "downloading",
      version: "0.3.6",
      progress: {
        bytesDownloaded: 279 * 1024 * 1024,
        bytesTotal: 371 * 1024 * 1024,
        bytesPerSecond: 120 * 1024,
      },
    });
    (update as Record<string, unknown>).cancelDownload = cancelDownload;
    (update as Record<string, unknown>).openDownloadPage = openDownloadPage;

    renderMenu();
    const menu = await openMenu();
    await vi.waitFor(() =>
      expect(menu).toHaveTextContent("Downloading LingerX 0.3.6… 75%"),
    );
    expect(menu).toHaveTextContent("279 MB / 371 MB · 120 KB/s");
    expect(screen.getByRole("progressbar")).toHaveAttribute(
      "aria-valuenow",
      "75",
    );

    fireEvent.click(screen.getByRole("menuitem", { name: "Cancel Download" }));
    expect(cancelDownload).toHaveBeenCalledOnce();

    await openMenu();
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Download in Browser" }),
    );
    expect(openDownloadPage).toHaveBeenCalledOnce();

    // Without bytesPerSecond, omits the speed suffix cleanly.
    const reopened = await openMenu();
    push({
      kind: "downloading",
      version: "0.3.6",
      progress: {
        bytesDownloaded: 50 * 1024 * 1024,
        bytesTotal: 100 * 1024 * 1024,
      },
    });
    expect(reopened).toHaveTextContent("Downloading LingerX 0.3.6… 50%");
    expect(reopened).toHaveTextContent("50.0 MB / 100 MB");
    expect(reopened).not.toHaveTextContent("/s");

    // Service updates show progress percentage without shell-only actions.
    push({
      kind: "downloading",
      version: "0.3.6",
      scope: "web",
      progress: {
        bytesDownloaded: 5 * 1024 * 1024,
        bytesTotal: 10 * 1024 * 1024,
        changedModules: ["web"],
      },
    });
    expect(reopened).toHaveTextContent("Downloading service update… 50%");
    expect(
      screen.queryByRole("menuitem", { name: "Cancel Download" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("menuitem", { name: "Download in Browser" }),
    ).not.toBeInTheDocument();

    // Failed state keeps Try Again and adds Download in Browser fallback.
    push({ kind: "failed", error: "timed out" });
    expect(
      screen.getByRole("menuitem", { name: "Try Again" }),
    ).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Download in Browser" }),
    );
    expect(openDownloadPage).toHaveBeenCalledTimes(2);
  });

  it("omits Cancel Download and Download in Browser on older desktop bridges", async () => {
    installDesktop({
      kind: "downloading",
      version: "0.3.6",
    });

    renderMenu();
    const menu = await openMenu();
    await vi.waitFor(() =>
      expect(menu).toHaveTextContent("Downloading LingerX 0.3.6…"),
    );
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("menuitem", { name: "Cancel Download" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("menuitem", { name: "Download in Browser" }),
    ).not.toBeInTheDocument();
  });
});
