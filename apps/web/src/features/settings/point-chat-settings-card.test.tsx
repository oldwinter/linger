import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  DesktopPointChatSettings,
  DesktopPointChatSettingsPatch,
  DesktopPointChatSettingsState,
} from "@/app/desktop-shell";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import {
  DEFAULT_POINT_CHAT_ACCELERATOR,
  PointChatSettingsCard,
} from "./point-chat-settings-card";

afterEach(() => {
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
  resetLanguageForTest();
});

function createMockPointChatBridge(
  initial: Partial<Omit<DesktopPointChatSettingsState, "settings">> & {
    readonly settings?: Partial<DesktopPointChatSettings>;
  } = {},
) {
  let current: DesktopPointChatSettingsState = {
    settings: {
      enabled: true,
      shortcut: DEFAULT_POINT_CHAT_ACCELERATOR,
      includeScreenshot: true,
      includeSurroundingContext: true,
      defaultAgentActorId: "another-me",
      ...initial.settings,
    },
    shortcutRegistered: initial.shortcutRegistered ?? true,
    ...(initial.shortcutError ? { shortcutError: initial.shortcutError } : {}),
    coreModuleSuspended: initial.coreModuleSuspended ?? false,
  };
  const listeners = new Set<(state: DesktopPointChatSettingsState) => void>();
  const getSettings = vi.fn(async () => current);
  const updateSettings = vi.fn(async (patch: DesktopPointChatSettingsPatch) => {
    current = {
      ...current,
      settings: {
        ...current.settings,
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        ...(patch.shortcut !== undefined ? { shortcut: patch.shortcut } : {}),
      },
      shortcutRegistered: true,
    };
    for (const cb of listeners) cb(current);
    return current;
  });
  const onSettingsChanged = vi.fn(
    (cb: (state: DesktopPointChatSettingsState) => void) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  );
  return { getSettings, updateSettings, onSettingsChanged };
}

function renderCardInRouter() {
  return render(
    <MemoryRouter initialEntries={["/t/tenant-1/settings/shortcuts"]}>
      <Routes>
        <Route
          element={<PointChatSettingsCard />}
          path="/t/:tenantId/settings/shortcuts"
        />
      </Routes>
    </MemoryRouter>,
  );
}

describe("PointChatSettingsCard (Shortcuts summary)", () => {
  it("stays hidden outside the desktop shell or when the pointChat bridge is absent", () => {
    const first = render(<PointChatSettingsCard />);
    expect(first.container).toBeEmptyDOMElement();

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      platform: "darwin",
    };
    const second = render(<PointChatSettingsCard />);
    expect(second.container).toBeEmptyDOMElement();
  });

  it("renders slimmed shortcut recorder, conflict alert, suspended notice, and link to /settings/point-chat", async () => {
    const bridge = createMockPointChatBridge({
      shortcutRegistered: false,
      coreModuleSuspended: false,
    });
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      platform: "darwin",
      pointChat: bridge,
    };

    renderCardInRouter();

    expect(
      await screen.findByRole("heading", { level: 2, name: "Point & Chat" }),
    ).toBeVisible();
    expect(screen.getByRole("alert")).toHaveTextContent("already registered");

    const link = screen.getByTestId("point-chat-goto-settings-link");
    expect(link).toHaveAttribute("href", "/t/tenant-1/settings/point-chat");

    // Record a new shortcut
    fireEvent.click(screen.getByRole("button", { name: "Change shortcut" }));
    fireEvent.keyDown(window, {
      altKey: true,
      code: "KeyP",
      key: "π",
      metaKey: true,
    });
    await waitFor(() =>
      expect(bridge.updateSettings).toHaveBeenCalledWith({
        shortcut: "CommandOrControl+Alt+P",
        enabled: true,
      }),
    );

    // Reset default restores built-in accelerator
    fireEvent.click(screen.getByRole("button", { name: "Reset default" }));
    await waitFor(() =>
      expect(bridge.updateSettings).toHaveBeenCalledWith({
        shortcut: DEFAULT_POINT_CHAT_ACCELERATOR,
        enabled: true,
      }),
    );

    // Toggle Enable Point & Chat off
    const enableSwitch = screen.getByRole("switch", {
      name: "Enable Point & Chat",
    });
    fireEvent.click(enableSwitch);
    await waitFor(() =>
      expect(bridge.updateSettings).toHaveBeenCalledWith({ enabled: false }),
    );
  });

  it("localizes cleanly in zh-CN", async () => {
    await setLanguage("zh-CN");
    const bridge = createMockPointChatBridge();
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      platform: "darwin",
      pointChat: bridge,
    };

    renderCardInRouter();

    expect(
      await screen.findByRole("heading", {
        level: 2,
        name: zhCN.pointChatSettings.title,
      }),
    ).toBeVisible();
    expect(
      screen.getByTestId("point-chat-goto-settings-link"),
    ).toHaveTextContent(zhCN.pointChatSettings.openDedicatedSettings);
  });
});
