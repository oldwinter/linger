import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  DesktopPointChatSettings,
  DesktopPointChatSettingsPatch,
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
  initial: Partial<DesktopPointChatSettings> = {},
) {
  let current: DesktopPointChatSettings = {
    enabled: true,
    accelerator: DEFAULT_POINT_CHAT_ACCELERATOR,
    defaultAccelerator: DEFAULT_POINT_CHAT_ACCELERATOR,
    registered: true,
    conflict: false,
    includeScreenshotByDefault: true,
    includeSurroundingByDefault: true,
    defaultAgentActorId: null,
    ...initial,
  };
  const getSettings = vi.fn(async () => current);
  const updateSettings = vi.fn(async (patch: DesktopPointChatSettingsPatch) => {
    current = {
      ...current,
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      ...(patch.accelerator !== undefined
        ? { accelerator: patch.accelerator ?? current.defaultAccelerator }
        : {}),
      ...(patch.includeScreenshotByDefault !== undefined
        ? { includeScreenshotByDefault: patch.includeScreenshotByDefault }
        : {}),
      ...(patch.includeSurroundingByDefault !== undefined
        ? { includeSurroundingByDefault: patch.includeSurroundingByDefault }
        : {}),
      ...(patch.defaultAgentActorId !== undefined
        ? { defaultAgentActorId: patch.defaultAgentActorId }
        : {}),
      conflict: false,
    };
    return current;
  });
  const startSession = vi.fn(async () => undefined);
  return { getSettings, updateSettings, startSession };
}

describe("PointChatSettingsCard", () => {
  it("stays hidden outside the desktop shell or when the pointChat bridge is absent", () => {
    const first = render(<PointChatSettingsCard />);
    expect(first.container).toBeEmptyDOMElement();

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      platform: "darwin",
    };
    const second = render(<PointChatSettingsCard />);
    expect(second.container).toBeEmptyDOMElement();
  });

  it("renders toggles, hotkey recorder, default agent selector, try button, and macOS permissions strip", async () => {
    const bridge = createMockPointChatBridge({ conflict: true });
    const permAct = vi.fn(async () => undefined);
    const permGetOverview = vi.fn(async () => ({
      signing: { mode: "developer-id" as const, stableIdentity: true },
      permissions: [
        {
          id: "accessibility" as const,
          state: "denied" as const,
          prompt: "settings_only" as const,
          relaunch_required: false,
        },
        {
          id: "screen_recording" as const,
          state: "not_determined" as const,
          prompt: "available" as const,
          relaunch_required: false,
        },
      ],
    }));

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      platform: "darwin",
      pointChat: bridge,
      permissions: {
        act: permAct,
        getOverview: permGetOverview,
      },
    };

    render(
      <PointChatSettingsCard
        agents={[
          {
            actorId: "actor-am",
            displayName: "Another Me",
            isAnotherMe: true,
          },
          { actorId: "actor-codex", displayName: "Code Reviewer" },
        ]}
      />,
    );

    expect(
      await screen.findByRole("heading", { level: 2, name: "Point & Chat" }),
    ).toBeVisible();
    expect(screen.getByRole("alert")).toHaveTextContent("already registered");

    // Toggle cropped screenshot
    const shotSwitch = screen.getByRole("switch", {
      name: "Include cropped screenshot",
    });
    expect(shotSwitch).toHaveAttribute("aria-checked", "true");
    fireEvent.click(shotSwitch);
    await waitFor(() =>
      expect(bridge.updateSettings).toHaveBeenCalledWith({
        includeScreenshotByDefault: false,
      }),
    );

    // Toggle surrounding context
    const ctxSwitch = screen.getByRole("switch", {
      name: "Include surrounding app context",
    });
    fireEvent.click(ctxSwitch);
    await waitFor(() =>
      expect(bridge.updateSettings).toHaveBeenCalledWith({
        includeSurroundingByDefault: false,
      }),
    );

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
        accelerator: "CommandOrControl+Alt+P",
        enabled: true,
      }),
    );

    // Reset default restores built-in accelerator
    fireEvent.click(screen.getByRole("button", { name: "Reset default" }));
    await waitFor(() =>
      expect(bridge.updateSettings).toHaveBeenCalledWith({
        accelerator: null,
        enabled: true,
      }),
    );

    // Select default target Agent
    const agentSelect = screen.getByLabelText("Default target Agent");
    fireEvent.click(agentSelect);
    fireEvent.click(
      await screen.findByRole("option", { name: "Code Reviewer" }),
    );
    await waitFor(() =>
      expect(bridge.updateSettings).toHaveBeenCalledWith({
        defaultAgentActorId: "actor-codex",
      }),
    );

    // Try Point & Chat now button invokes startSession
    fireEvent.click(
      screen.getByRole("button", { name: "Try Point & Chat now" }),
    );
    await waitFor(() => expect(bridge.startSession).toHaveBeenCalledOnce());

    // macOS Permissions strip buttons call permissions.act
    expect(
      await screen.findByTestId("point-chat-permissions-strip"),
    ).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", { name: "Open System Settings" }),
    );
    await waitFor(() =>
      expect(permAct).toHaveBeenCalledWith({
        action: "open_settings",
        subject: "linger",
        permission: "accessibility",
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Grant" }));
    await waitFor(() =>
      expect(permAct).toHaveBeenCalledWith({
        action: "prompt",
        subject: "linger",
        permission: "screen_recording",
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

  it("localizes headings and labels cleanly in zh-CN", async () => {
    await setLanguage("zh-CN");
    const bridge = createMockPointChatBridge();
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      platform: "darwin",
      pointChat: bridge,
    };

    render(<PointChatSettingsCard />);

    expect(
      await screen.findByRole("heading", {
        level: 2,
        name: zhCN.pointChatSettings.title,
      }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: zhCN.pointChatSettings.tryNow }),
    ).toBeVisible();
  });
});
