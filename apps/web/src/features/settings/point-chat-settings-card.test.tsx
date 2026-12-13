import { fireEvent, render, screen, waitFor } from "@testing-library/react";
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
  const getSettings = vi.fn(async () => current);
  const updateSettings = vi.fn(async (patch: DesktopPointChatSettingsPatch) => {
    current = {
      ...current,
      settings: {
        ...current.settings,
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        ...(patch.shortcut !== undefined ? { shortcut: patch.shortcut } : {}),
        ...(patch.includeScreenshot !== undefined
          ? { includeScreenshot: patch.includeScreenshot }
          : {}),
        ...(patch.includeSurroundingContext !== undefined
          ? { includeSurroundingContext: patch.includeSurroundingContext }
          : {}),
        ...(patch.defaultAgentActorId !== undefined
          ? { defaultAgentActorId: patch.defaultAgentActorId }
          : {}),
      },
      shortcutRegistered: true,
    };
    return current;
  });
  const startSession = vi.fn(async () => ({ ok: true as const }));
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
    const bridge = createMockPointChatBridge({ shortcutRegistered: false });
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
        includeScreenshot: false,
      }),
    );

    // Toggle surrounding context
    const ctxSwitch = screen.getByRole("switch", {
      name: "Include surrounding app context",
    });
    fireEvent.click(ctxSwitch);
    await waitFor(() =>
      expect(bridge.updateSettings).toHaveBeenCalledWith({
        includeSurroundingContext: false,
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

    // Select default target Agent — verify Another Me is deduplicated (rendered once, not twice)
    const agentSelect = screen.getByLabelText("Default target Agent");
    fireEvent.click(agentSelect);
    const anotherMeOptions = await screen.findAllByRole("option", {
      name: /Another Me/i,
    });
    expect(anotherMeOptions).toHaveLength(1);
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

  it("survives null permissions array and surfaces permission action errors without unhandled rejections (#1101)", async () => {
    const bridge = createMockPointChatBridge();
    const permAct = vi.fn(async () => {
      throw new Error("IPC_PERMISSION_ACT_FAILED_500");
    });
    const permGetOverview = vi.fn(async () => ({
      permissions: null as unknown as [],
      signing: { mode: "developer-id" as const, stableIdentity: true },
    }));

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      permissions: {
        act: permAct,
        getOverview: permGetOverview,
      },
      platform: "darwin",
      pointChat: bridge,
    };

    try {
      render(<PointChatSettingsCard />);

      expect(
        await screen.findByTestId("point-chat-permissions-strip"),
      ).toBeVisible();
      const openSettingsButtons = screen.getAllByRole("button", {
        name: "Open System Settings",
      });
      expect(openSettingsButtons).toHaveLength(2);

      fireEvent.click(openSettingsButtons[0]!);

      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Could not update macOS permissions. Open System Settings and try again.",
      );
      await waitFor(() => expect(openSettingsButtons[0]).toBeEnabled());
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
