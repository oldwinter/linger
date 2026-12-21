import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  DesktopPointChatSettings,
  DesktopPointChatSettingsPatch,
  DesktopPointChatSettingsState,
} from "@/app/desktop-shell";
import { AirgapProvider } from "@/features/airgap/airgap-context";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import {
  DEFAULT_POINT_CHAT_ACCELERATOR,
  DEFAULT_POINT_CHAT_QUICK_ACTIONS,
  type PointChatAgentOption,
} from "./point-chat-settings-model";
import { PointChatSettingsPage } from "./point-chat-settings-page";

afterEach(() => {
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
  resetLanguageForTest();
});

const SAMPLE_AGENTS: readonly PointChatAgentOption[] = [
  {
    actorId: "actor-am",
    displayName: "Another Me",
    isAnotherMe: true,
    modelLabel: "Qwen3-VL-8B",
    isLocal: true,
    supportsVision: true,
    blockedByAirgap: false,
  },
  {
    actorId: "actor-codex",
    displayName: "Code Reviewer",
    isAnotherMe: false,
    modelLabel: "GPT-5.3",
    isLocal: false,
    supportsVision: true,
    blockedByAirgap: false,
  },
];

function createStatefulPointChatBridge(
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
      compactMode: false,
      rememberWindowSize: true,
      autoPin: true,
      autoCloseOnBlur: "off",
      opacity: 1,
      opaqueOnHover: true,
      reasoningEffort: "low",
      quickActions: DEFAULT_POINT_CHAT_QUICK_ACTIONS.map((a) => ({ ...a })),
      smartActionOrdering: true,
      privacyExclusions: [],
      ...initial.settings,
    },
    shortcutRegistered: initial.shortcutRegistered ?? true,
    ...(initial.shortcutError ? { shortcutError: initial.shortcutError } : {}),
    coreModuleSuspended: initial.coreModuleSuspended ?? false,
  };
  const listeners = new Set<(state: DesktopPointChatSettingsState) => void>();

  const emit = (next: DesktopPointChatSettingsState) => {
    current = next;
    for (const cb of listeners) cb(current);
  };

  const getSettings = vi.fn(async () => current);
  const updateSettings = vi.fn(async (patch: DesktopPointChatSettingsPatch) => {
    const nextSettings: DesktopPointChatSettings = {
      ...current.settings,
      ...patch,
      cardSize:
        patch.cardSize === null || patch.rememberWindowSize === false
          ? undefined
          : (patch.cardSize ?? current.settings.cardSize),
    };
    current = {
      ...current,
      settings: nextSettings,
      shortcutRegistered: true,
    };
    return current;
  });
  const startSession = vi.fn(async () => ({ ok: true as const }));
  const onSettingsChanged = vi.fn(
    (cb: (state: DesktopPointChatSettingsState) => void) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  );

  return { getSettings, updateSettings, startSession, onSettingsChanged, emit };
}

function renderPage(options?: {
  agents?: readonly PointChatAgentOption[];
  airgapEnabled?: boolean;
}) {
  return render(
    <AirgapProvider
      initialState={{
        available: true,
        enabled: options?.airgapEnabled ?? false,
      }}
    >
      <MemoryRouter initialEntries={["/t/tenant-demo/settings/point-chat"]}>
        <Routes>
          <Route
            element={
              <PointChatSettingsPage
                agents={options?.agents ?? SAMPLE_AGENTS}
              />
            }
            path="/t/:tenantId/settings/point-chat"
          />
        </Routes>
      </MemoryRouter>
    </AirgapProvider>,
  );
}

describe("PointChatSettingsPage (/settings/point-chat)", () => {
  it("shows graceful desktop-only notice when opened in a web browser", () => {
    renderPage();
    expect(screen.getByTestId("point-chat-desktop-only")).toBeVisible();
    expect(screen.getByText("Available in LingerX Desktop")).toBeVisible();
  });

  it("shows coreModuleSuspended warning banner with Core Modules link when quick-capture is disabled", async () => {
    const bridge = createStatefulPointChatBridge({
      coreModuleSuspended: true,
    });
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      platform: "darwin",
      pointChat: bridge,
    };

    renderPage();

    const banner = await screen.findByTestId(
      "point-chat-core-module-suspended-banner",
    );
    expect(banner).toBeVisible();
    expect(screen.getByTestId("point-chat-open-modules-link")).toHaveAttribute(
      "href",
      "/t/tenant-demo/settings/modules",
    );
    expect(screen.getByTestId("point-chat-try-now-btn")).toBeDisabled();
  });

  it("synchronizes live preview with compact mode, opacity + hover solid, auto-pin, smart action ordering, and onSettingsChanged", async () => {
    const bridge = createStatefulPointChatBridge();
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      platform: "darwin",
      pointChat: bridge,
    };

    renderPage();

    const previewCard = await screen.findByTestId("point-chat-preview-card");
    expect(previewCard).toHaveAttribute("data-compact", "false");
    expect(previewCard).toHaveAttribute("data-pinned", "true");

    // Smart ordering in Terminal scenario puts "fix" first
    const getPreviewChipIds = () =>
      Array.from(
        screen
          .getByTestId("preview-quick-actions")
          .querySelectorAll("[data-preview-action-id]"),
        (el) => el.getAttribute("data-preview-action-id"),
      );
    expect(getPreviewChipIds()[0]).toBe("fix");

    // Switch preview scenario to Web article -> summarize first
    fireEvent.click(screen.getByTestId("preview-scenario-web"));
    expect(getPreviewChipIds()[0]).toBe("summarize");

    // Switch preview scenario to Region chart -> explain & copy_capture first
    fireEvent.click(screen.getByTestId("preview-scenario-region"));
    expect(getPreviewChipIds().slice(0, 2)).toEqual([
      "explain",
      "copy_capture",
    ]);

    // Turn off smart ordering -> strictly manual order ("explain" first even in Terminal)
    fireEvent.click(screen.getByTestId("preview-scenario-terminal"));
    fireEvent.click(screen.getByTestId("point-chat-smart-ordering-toggle"));
    await waitFor(() =>
      expect(bridge.updateSettings).toHaveBeenCalledWith({
        smartActionOrdering: false,
      }),
    );
    expect(getPreviewChipIds()[0]).toBe("explain");

    // Toggle Compact mode -> live preview switches to compact mode
    fireEvent.click(screen.getByTestId("point-chat-compact-toggle"));
    await waitFor(() =>
      expect(bridge.updateSettings).toHaveBeenCalledWith({ compactMode: true }),
    );
    expect(previewCard).toHaveAttribute("data-compact", "true");

    // Drag Opacity slider to 75% -> preview updates and hovering pops back to 100% solid
    fireEvent.change(screen.getByTestId("point-chat-opacity-slider"), {
      target: { value: "75" },
    });
    await waitFor(() =>
      expect(bridge.updateSettings).toHaveBeenCalledWith({ opacity: 0.75 }),
    );
    expect(screen.getByTestId("point-chat-opacity-value")).toHaveTextContent(
      "75%",
    );
    expect(previewCard.style.opacity).toBe("0.75");

    fireEvent.mouseEnter(previewCard);
    expect(previewCard.style.opacity).toBe("1");
    expect(screen.getByTestId("preview-opacity-readout")).toHaveTextContent(
      "Hovered · 100% solid",
    );
    fireEvent.mouseLeave(previewCard);
    expect(previewCard.style.opacity).toBe("0.75");

    // External card change pushed through onSettingsChanged updates page state immediately
    bridge.emit({
      settings: {
        enabled: true,
        shortcut: DEFAULT_POINT_CHAT_ACCELERATOR,
        includeScreenshot: true,
        includeSurroundingContext: true,
        defaultAgentActorId: "another-me",
        compactMode: false,
        rememberWindowSize: true,
        cardSize: { width: 580, height: 520 },
        autoPin: false,
        autoCloseOnBlur: "off",
        opacity: 0.75,
        opaqueOnHover: true,
        reasoningEffort: "low",
        quickActions: DEFAULT_POINT_CHAT_QUICK_ACTIONS,
        smartActionOrdering: false,
        privacyExclusions: [],
      },
      shortcutRegistered: true,
      coreModuleSuspended: false,
    });
    await waitFor(() =>
      expect(previewCard).toHaveAttribute("data-pinned", "false"),
    );
    expect(screen.getByText("Saved: 580 × 520 px")).toBeVisible();

    // Default agent metadata shows bound model, Local 0 B, Vision, and Model settings link
    const meta = screen.getByTestId("point-chat-default-agent-meta");
    expect(meta).toHaveTextContent("Qwen3-VL-8B");
    expect(meta).toHaveTextContent("Local · 0 B");
    expect(meta).toHaveTextContent("Vision");
    expect(screen.getByTestId("point-chat-open-models-link")).toHaveAttribute(
      "href",
      "/t/tenant-demo/settings/models",
    );
  });

  it("supports creating, reordering, deleting, and resetting quick actions, plus managing custom privacy exclusions", async () => {
    const bridge = createStatefulPointChatBridge();
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      platform: "darwin",
      pointChat: bridge,
    };

    renderPage({ airgapEnabled: true });
    await screen.findByTestId("point-chat-settings-page");

    // Air-Gap badge visible in Privacy Shield section
    expect(
      screen.getByTestId("point-chat-privacy-network-badge"),
    ).toHaveTextContent("Air-Gapped · 0 B outbound");

    // Add a custom quick action
    fireEvent.click(screen.getByTestId("point-chat-add-action"));
    expect(screen.getByTestId("point-chat-action-editor")).toBeVisible();

    // Saving empty form shows validation error
    fireEvent.click(screen.getByTestId("point-chat-action-save"));
    expect(
      screen.getByText("Enter a short name for this quick action."),
    ).toBeVisible();

    fireEvent.change(screen.getByTestId("point-chat-action-name-input"), {
      target: { value: "Extract SQL" },
    });
    fireEvent.change(screen.getByTestId("point-chat-action-prompt-input"), {
      target: { value: "Extract the SQL query and explain its indexes." },
    });
    fireEvent.click(screen.getByTestId("point-chat-action-save"));

    await waitFor(() =>
      expect(bridge.updateSettings).toHaveBeenCalledWith(
        expect.objectContaining({
          quickActions: expect.arrayContaining([
            expect.objectContaining({
              label: "Extract SQL",
              prompt: "Extract the SQL query and explain its indexes.",
            }),
          ]),
        }),
      ),
    );
    // Appears simultaneously in both the Quick Actions list and Live Preview stage
    expect(
      (await screen.findAllByText("Extract SQL")).length,
    ).toBeGreaterThanOrEqual(2);

    // Reset defaults with two-step confirm restores 6 built-in actions
    fireEvent.click(screen.getByTestId("point-chat-reset-actions"));
    fireEvent.click(screen.getByTestId("point-chat-reset-actions-confirm"));
    await waitFor(() =>
      expect(screen.queryByText("Extract SQL")).not.toBeInTheDocument(),
    );

    // Add custom sensitive app exclusion, block duplicates, then remove it
    const exclInput = screen.getByTestId("point-chat-exclusion-input");
    fireEvent.change(exclInput, { target: { value: "com.bank.secure" } });
    fireEvent.click(screen.getByTestId("point-chat-exclusion-add"));
    await waitFor(() =>
      expect(bridge.updateSettings).toHaveBeenCalledWith(
        expect.objectContaining({
          privacyExclusions: [
            expect.objectContaining({
              pattern: "com.bank.secure",
              policy: "no_screenshot",
            }),
          ],
        }),
      ),
    );
    expect(await screen.findByText("com.bank.secure")).toBeVisible();

    // Duplicate entry rejected cleanly
    fireEvent.change(exclInput, { target: { value: "com.bank.secure" } });
    fireEvent.click(screen.getByTestId("point-chat-exclusion-add"));
    expect(
      screen.getByText("That app pattern is already in your exclusion list."),
    ).toBeVisible();

    // Remove entry
    const privacySection = screen.getByTestId("point-chat-privacy-section");
    fireEvent.click(
      within(privacySection).getByRole("button", { name: "Remove" }),
    );
    await waitFor(() =>
      expect(screen.queryByText("com.bank.secure")).not.toBeInTheDocument(),
    );
  });

  it("localizes headings and labels cleanly in zh-CN and survives null permissions array (#1101)", async () => {
    await setLanguage("zh-CN");
    const bridge = createStatefulPointChatBridge();
    const permAct = vi.fn(async () => {
      throw new Error("IPC_PERMISSION_ACT_FAILED_500");
    });
    const permGetOverview = vi.fn(async () => ({
      permissions: null as unknown as [],
      signing: { mode: "developer-id" as const, stableIdentity: true },
    }));
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      platform: "darwin",
      pointChat: bridge,
      permissions: { act: permAct, getOverview: permGetOverview },
    };

    renderPage();

    expect(
      await screen.findByRole("heading", {
        level: 1,
        name: zhCN.pointChatSettings.title,
      }),
    ).toBeVisible();
    expect(
      screen.getByRole("heading", {
        level: 2,
        name: zhCN.pointChatSettings.windowSectionTitle,
      }),
    ).toBeVisible();
    expect(
      screen.getByRole("heading", {
        level: 2,
        name: zhCN.pointChatSettings.quickActionsSectionTitle,
      }),
    ).toBeVisible();
    expect(
      screen.getByRole("heading", {
        level: 2,
        name: zhCN.pointChatSettings.privacySectionTitle,
      }),
    ).toBeVisible();

    expect(
      await screen.findByTestId("point-chat-permissions-strip"),
    ).toBeVisible();
    const openBtns = screen.getAllByRole("button", {
      name: zhCN.pointChatSettings.permissionOpenSettings,
    });
    expect(openBtns).toHaveLength(2);
    fireEvent.click(openBtns[0]!);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      zhCN.pointChatSettings.permissionActionFailed,
    );
  });
});
