import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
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
  DesktopHapticsBridge,
  DesktopHapticsMode,
  DesktopHapticsStateSnapshot,
} from "@/app/desktop-shell";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import desktopHapticsZhCN from "@/i18n/locales/lingerx/desktop-haptics-lingerx.zh-CN.json";
import { resetHapticsForTest } from "@/lib/haptics-lingerx";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { AccountSettingsPage } from "./account-settings-page";
import { desktopHapticsLingerxMessages } from "./desktop-haptics-lingerx.messages";
import { DesktopHapticsSettingsLingerx } from "./desktop-haptics-settings-lingerx";

interface MockLingerDesktop {
  platform?: string;
  haptics?: DesktopHapticsBridge;
}

function setDesktopMock(value: MockLingerDesktop | undefined) {
  const target = window as Window & { lingerDesktop?: MockLingerDesktop };
  if (value === undefined) {
    delete target.lingerDesktop;
  } else {
    target.lingerDesktop = value;
  }
}

function createHapticsBridge(
  initial: Partial<DesktopHapticsStateSnapshot> = {},
) {
  let current: DesktopHapticsStateSnapshot = {
    supported: true,
    mode: "edc",
    ...initial,
  };
  const listeners = new Set<(state: DesktopHapticsStateSnapshot) => void>();
  const ticks: string[] = [];

  const bridge: DesktopHapticsBridge = {
    getState: vi.fn(async () => current),
    setMode: vi.fn(async (mode: DesktopHapticsMode) => {
      current = { ...current, mode };
      for (const listener of listeners) listener(current);
      return current;
    }),
    tick: vi.fn(async (sequence: string) => {
      ticks.push(sequence);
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
    ticks,
    emit(next: DesktopHapticsStateSnapshot) {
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
  resetHapticsForTest();
  setDesktopMock(undefined);
  resetLanguageForTest();
  vi.restoreAllMocks();
});

describe("DesktopHapticsSettingsLingerx", () => {
  it("stays hidden in pure Web browsers with zero console errors or warnings", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    setDesktopMock(undefined);

    const { container } = render(<DesktopHapticsSettingsLingerx />);
    expect(container.firstChild).toBeNull();
    expect(screen.queryByTestId("desktop-haptics-settings")).toBeNull();
    expect(errorSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it.each(["win32", "linux"] as const)(
    "stays hidden on %s desktop shells even if a haptics bridge is present",
    (platform) => {
      const { bridge } = createHapticsBridge({ supported: true, mode: "edc" });
      setDesktopMock({ platform, haptics: bridge });

      const { container } = render(<DesktopHapticsSettingsLingerx />);
      expect(container.firstChild).toBeNull();
      expect(screen.queryByTestId("desktop-haptics-settings")).toBeNull();
      expect(bridge.getState).not.toHaveBeenCalled();
    },
  );

  it("stays hidden on macOS when the bridge reports supported: false", async () => {
    const { bridge } = createHapticsBridge({ supported: false, mode: "edc" });
    setDesktopMock({ platform: "darwin", haptics: bridge });

    const { container } = render(<DesktopHapticsSettingsLingerx />);
    await waitFor(() => expect(bridge.getState).toHaveBeenCalledTimes(1));
    expect(container.firstChild).toBeNull();
    expect(screen.queryByTestId("desktop-haptics-settings")).toBeNull();
  });

  it("renders on macOS, switches modes with preview ticks, supports keyboard navigation, and handles errors", async () => {
    const { bridge, ticks, emit } = createHapticsBridge({
      supported: true,
      mode: "edc",
    });
    setDesktopMock({ platform: "darwin", haptics: bridge });

    render(<DesktopHapticsSettingsLingerx />);

    const smartOption = await screen.findByTestId("desktop-haptics-option-edc");
    const subtleOption = screen.getByTestId("desktop-haptics-option-subtle");
    const offOption = screen.getByTestId("desktop-haptics-option-off");

    expect(smartOption).toHaveAttribute("aria-checked", "true");
    expect(subtleOption).toHaveAttribute("aria-checked", "false");
    expect(offOption).toHaveAttribute("aria-checked", "false");

    // Switch to Subtle -> persists and triggers 1 subtle preview pulse.
    fireEvent.click(subtleOption);
    await waitFor(() => expect(bridge.setMode).toHaveBeenCalledWith("subtle"));
    await waitFor(() =>
      expect(subtleOption).toHaveAttribute("aria-checked", "true"),
    );
    expect(ticks).toEqual(["alignment"]);

    // Switch to Off -> persists and plays NO preview pulse.
    fireEvent.click(offOption);
    await waitFor(() => expect(bridge.setMode).toHaveBeenCalledWith("off"));
    await waitFor(() =>
      expect(offOption).toHaveAttribute("aria-checked", "true"),
    );
    expect(ticks).toEqual(["alignment"]);

    // Keyboard ArrowRight wraps from Off back to Smart and triggers 1 smart preview pulse.
    fireEvent.keyDown(offOption, { key: "ArrowRight" });
    await waitFor(() => expect(bridge.setMode).toHaveBeenCalledWith("edc"));
    await waitFor(() =>
      expect(smartOption).toHaveAttribute("aria-checked", "true"),
    );
    expect(ticks).toEqual(["alignment", "alignment,28,level"]);

    // Live push from main process updates checked state without firing extra previews.
    emit({ supported: true, mode: "subtle" });
    await waitFor(() =>
      expect(subtleOption).toHaveAttribute("aria-checked", "true"),
    );
    expect(ticks).toEqual(["alignment", "alignment,28,level"]);

    // Save error surfaces accessible alert.
    vi.mocked(bridge.setMode).mockRejectedValueOnce(new Error("disk full"));
    fireEvent.click(offOption);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      desktopHapticsLingerxMessages.saveFailed.source,
    );
  });

  it("renders localized Simplified Chinese copy inside Settings › General on macOS and stays free of geek jargon", async () => {
    await setLanguage("zh-CN");
    const { bridge } = createHapticsBridge({ supported: true, mode: "edc" });
    setDesktopMock({ platform: "darwin", haptics: bridge });

    renderAccountSettings();

    const row = await screen.findByTestId("desktop-haptics-settings");
    expect(row).toBeVisible();
    const zh = desktopHapticsZhCN.desktopHapticsLingerx;
    expect(row).toHaveTextContent(zh.title);
    expect(row).toHaveTextContent(zh.description);

    const radiogroup = within(row).getByRole("radiogroup", { name: zh.title });
    expect(
      within(radiogroup).getByRole("radio", { name: zh.modeSmart }),
    ).toHaveAttribute("aria-checked", "true");
    expect(
      within(radiogroup).getByRole("radio", { name: zh.modeSubtle }),
    ).toBeVisible();
    expect(
      within(radiogroup).getByRole("radio", { name: zh.modeOff }),
    ).toBeVisible();

    // Plain-language jargon guard across both English source and zh-CN copy.
    const allCopy = [
      ...Object.values(desktopHapticsLingerxMessages).map((msg) => msg.source),
      ...Object.values(zh),
    ].join("\n");
    for (const forbidden of [
      "NSHapticFeedbackManager",
      "Taptic Engine",
      "EDC",
      "IPC",
      "MTActuator",
      "MultitouchSupport",
      "Swift",
      "stdin",
    ]) {
      expect(allCopy).not.toContain(forbidden);
    }
  });
});
