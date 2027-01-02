import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  DesktopDockVisibilityBridge,
  DesktopDockVisibilityStateSnapshot,
} from "@/app/desktop-shell";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import dockVisibilityZhCN from "@/i18n/locales/lingerx/dock-visibility-lingerx.zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { AccountSettingsPage } from "./account-settings-page";
import { DesktopDockVisibilitySettingsLingerx } from "./desktop-dock-visibility-settings-lingerx";

interface MockLingerDesktop {
  platform?: string;
  dockVisibility?: DesktopDockVisibilityBridge;
}

function setDesktopMock(value: MockLingerDesktop | undefined) {
  const target = window as Window & { lingerDesktop?: MockLingerDesktop };
  if (value === undefined) {
    delete target.lingerDesktop;
  } else {
    target.lingerDesktop = value;
  }
}

function createDockBridge(
  initial: Partial<DesktopDockVisibilityStateSnapshot> = {},
) {
  let current: DesktopDockVisibilityStateSnapshot = {
    supported: true,
    hideDockOnClose: false,
    dockHidden: false,
    ...initial,
  };
  const listeners = new Set<
    (state: DesktopDockVisibilityStateSnapshot) => void
  >();

  const bridge: DesktopDockVisibilityBridge = {
    getState: vi.fn(async () => current),
    update: vi.fn(async (patch) => {
      current = {
        ...current,
        hideDockOnClose: patch.hideDockOnClose,
        dockHidden: patch.hideDockOnClose ? current.dockHidden : false,
      };
      for (const listener of listeners) listener(current);
      return current;
    }),
    onState: vi.fn((listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }),
  };

  return {
    bridge,
    emit(next: DesktopDockVisibilityStateSnapshot) {
      current = next;
      for (const listener of listeners) listener(next);
    },
  };
}

function renderAccountSettings() {
  const runtime = createTestTeamHubRuntime();
  const router = createMemoryRouter(
    [
      {
        element: <AccountSettingsPage />,
        path: "/t/:tenantId/settings/account",
      },
    ],
    { initialEntries: ["/t/tenant-northstar/settings/account"] },
  );
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <TeamHubRuntimeProvider runtime={runtime}>
        <RouterProvider router={router} />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  setDesktopMock(undefined);
  resetLanguageForTest();
});

describe("DesktopDockVisibilitySettingsLingerx", () => {
  it("stays hidden in pure Web browsers with zero console errors", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    setDesktopMock(undefined);

    const { container } = render(<DesktopDockVisibilitySettingsLingerx />);
    expect(container.firstChild).toBeNull();
    expect(screen.queryByTestId("dock-visibility-settings")).toBeNull();
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it.each(["win32", "linux"] as const)(
    "stays hidden on %s desktop shells even if a bridge is present",
    (platform) => {
      const { bridge } = createDockBridge({ supported: true });
      setDesktopMock({ platform, dockVisibility: bridge });

      const { container } = render(<DesktopDockVisibilitySettingsLingerx />);
      expect(container.firstChild).toBeNull();
      expect(screen.queryByTestId("dock-visibility-settings")).toBeNull();
      expect(bridge.getState).not.toHaveBeenCalled();
    },
  );

  it("stays hidden on macOS when the bridge reports supported: false", async () => {
    const { bridge } = createDockBridge({ supported: false });
    setDesktopMock({ platform: "darwin", dockVisibility: bridge });

    const { container } = render(<DesktopDockVisibilitySettingsLingerx />);
    await waitFor(() => expect(bridge.getState).toHaveBeenCalledTimes(1));
    expect(container.firstChild).toBeNull();
    expect(screen.queryByTestId("dock-visibility-settings")).toBeNull();
  });

  it("shows on macOS desktop, defaults to off, toggles cleanly, and handles live updates and save errors", async () => {
    const { bridge, emit } = createDockBridge({
      supported: true,
      hideDockOnClose: false,
    });
    setDesktopMock({ platform: "darwin", dockVisibility: bridge });

    render(<DesktopDockVisibilitySettingsLingerx />);

    const toggle = await screen.findByTestId("dock-visibility-switch");
    expect(toggle).toBeVisible();
    expect(toggle).not.toBeChecked();
    expect(
      screen.getByText("Keep in menu bar only when closed (hide Dock icon)"),
    ).toBeVisible();

    // Enable the setting.
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(bridge.update).toHaveBeenCalledWith({ hideDockOnClose: true }),
    );
    await waitFor(() => expect(toggle).toBeChecked());

    // Live push from main process syncs the switch state.
    emit({ supported: true, hideDockOnClose: false, dockHidden: false });
    await waitFor(() => expect(toggle).not.toBeChecked());

    // Save error surfaces an accessible alert without crashing.
    vi.mocked(bridge.update).mockRejectedValueOnce(new Error("disk full"));
    fireEvent.click(toggle);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not update Dock icon setting. Try again.",
    );
  });

  it("renders localized Simplified Chinese copy inside Settings › General on macOS desktop", async () => {
    await setLanguage("zh-CN");
    const { bridge } = createDockBridge({
      supported: true,
      hideDockOnClose: false,
    });
    setDesktopMock({ platform: "darwin", dockVisibility: bridge });

    renderAccountSettings();

    const row = await screen.findByTestId("dock-visibility-settings");
    expect(row).toBeVisible();
    expect(row).toHaveTextContent(
      dockVisibilityZhCN.dockVisibilityLingerx.title,
    );
    expect(row).toHaveTextContent(
      dockVisibilityZhCN.dockVisibilityLingerx.description,
    );
    const toggle = within(row).getByRole("switch", {
      name: dockVisibilityZhCN.dockVisibilityLingerx.title,
    });
    expect(toggle).not.toBeChecked();
  });

  it("guards sync bridge throws, non-function unsubscribes, stale getState(), and same-frame double-clicks without deadlock in en and zh-CN (#3748 P1-C)", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const offReturn of [
      undefined,
      {},
      () => {
        throw new Error("dock unsubscribe boom");
      },
    ]) {
      setDesktopMock({
        platform: "darwin",
        dockVisibility: {
          getState: vi.fn(() => {
            throw new Error("sync dock getState boom");
          }),
          update: vi.fn(),
          onState: vi.fn(() => offReturn as () => void),
        },
      });
      const { unmount } = render(<DesktopDockVisibilitySettingsLingerx />);
      expect(() => unmount()).not.toThrow();
    }

    // Stale getState() resolving after live onState() + same-frame double-click + sync throw unlock.
    let resolveInitial!: (s: DesktopDockVisibilityStateSnapshot) => void;
    let resolveFirstUpdate!: (s: DesktopDockVisibilityStateSnapshot) => void;
    let updateAttempt = 0;
    const listeners = new Set<
      (state: DesktopDockVisibilityStateSnapshot) => void
    >();
    const update = vi.fn(() => {
      updateAttempt += 1;
      if (updateAttempt === 1) {
        return new Promise<DesktopDockVisibilityStateSnapshot>((resolve) => {
          resolveFirstUpdate = resolve;
        });
      }
      throw new Error("sync dock update /Users/demo/secret.key");
    });

    setDesktopMock({
      platform: "darwin",
      dockVisibility: {
        getState: vi.fn(
          () =>
            new Promise<DesktopDockVisibilityStateSnapshot>((resolve) => {
              resolveInitial = resolve;
            }),
        ),
        update,
        onState: vi.fn((cb) => {
          listeners.add(cb);
          return () => {
            listeners.delete(cb);
            throw new Error("unmount boom");
          };
        }),
      },
    });

    const { unmount } = render(<DesktopDockVisibilitySettingsLingerx />);
    act(() => {
      for (const listener of listeners) {
        listener({
          supported: true,
          hideDockOnClose: true,
          dockHidden: false,
        });
      }
    });
    const toggle = await screen.findByTestId("dock-visibility-switch");
    expect(toggle).toBeChecked();

    await act(async () => {
      resolveInitial({
        supported: true,
        hideDockOnClose: false,
        dockHidden: false,
      });
      await Promise.resolve();
    });
    expect(toggle).toBeChecked();

    // Same-frame double-click emits strictly 1x update IPC.
    act(() => {
      toggle.click();
      toggle.click();
    });
    expect(update).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveFirstUpdate({
        supported: true,
        hideDockOnClose: false,
        dockHidden: false,
      });
      await Promise.resolve();
    });
    await waitFor(() => expect(toggle).toBeEnabled());

    // Sync throw unlocks the switch and displays localized alert without raw error leakage.
    fireEvent.click(toggle);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "Could not update Dock icon setting. Try again.",
    );
    expect(alert.textContent).not.toContain("/Users/demo/secret.key");
    expect(toggle).toBeEnabled();

    await act(async () => {
      await setLanguage("zh-CN");
    });
    expect(screen.getByRole("alert")).toHaveTextContent(
      dockVisibilityZhCN.dockVisibilityLingerx.saveFailed,
    );
    expect(() => unmount()).not.toThrow();
    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });
});
