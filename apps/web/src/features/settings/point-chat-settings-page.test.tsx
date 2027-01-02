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
  normalizePointChatSettings,
  type PointChatAgentOption,
} from "./point-chat-settings-model";
import { PointChatSettingsCard } from "./point-chat-settings-card";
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
    const exclusionPolicy = screen.getByRole("combobox", {
      name: "Exclusion policy",
    });
    expect(exclusionPolicy).toHaveAttribute("aria-label", "Exclusion policy");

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

    fireEvent.click(exclusionPolicy);
    fireEvent.click(
      await screen.findByRole("option", { name: "Block all capture" }),
    );
    expect(
      screen.getByRole("combobox", { name: "Exclusion policy" }),
    ).toHaveAttribute("aria-label", "Exclusion policy");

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

  it("Round 1 P2-10/P2-16/P2-17/P2-18: retries failed initial load, keeps quick-action editor open on save failure, blocks invalid/IME exclusions, and shows Air-Gap blocked preview for cloud agents", async () => {
    const bridge = createStatefulPointChatBridge();
    bridge.getSettings
      .mockRejectedValueOnce(new Error("BRIDGE_TIMEOUT"))
      .mockResolvedValueOnce({
        settings: {
          enabled: true,
          shortcut: "CommandOrControl+Alt+Shift+Space",
          includeScreenshot: true,
          includeSurroundingContext: true,
          defaultAgentActorId: "agent-cloud",
          compactMode: false,
          rememberWindowSize: true,
          autoPin: true,
          autoCloseOnBlur: "off",
          opacity: 1,
          opaqueOnHover: true,
          reasoningEffort: "low",
          smartActionOrdering: true,
          quickActions: [
            {
              id: "explain",
              kind: "prompt",
              label: "",
              icon: "sparkles",
              enabled: true,
              builtIn: true,
              prompt: "",
              submitMode: "send",
            },
          ],
          privacyExclusions: [],
        },
        shortcutRegistered: true,
        coreModuleSuspended: false,
      });

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      platform: "darwin",
      pointChat: bridge,
    };

    renderPage({
      airgapEnabled: true,
      agents: [
        {
          actorId: "agent-cloud",
          displayName: "Cloud Pro",
          isAnotherMe: true,
          modelLabel: "localmodels-byok/qwen3-8b",
          isLocal: false,
          supportsVision: true,
          blockedByAirgap: true,
        },
      ],
    });

    expect(
      await screen.findByTestId("point-chat-settings-load-error"),
    ).toBeVisible();
    fireEvent.click(screen.getByTestId("point-chat-settings-retry"));
    expect(await screen.findByTestId("point-chat-settings-page")).toBeVisible();

    // P2-17: live preview shows Air-Gap blocked banner in Stage 1 and danger badge in Stage 2 (never Local · 0 B)
    expect(
      screen.getByTestId("preview-airgap-blocked-banner"),
    ).toHaveTextContent("Air-Gap blocked · switch to local model");
    fireEvent.click(screen.getByTestId("preview-stage-chat"));
    const stage2Badge = screen.getByTestId("preview-stage2-agent-badge");
    expect(stage2Badge).toHaveTextContent(
      "Air-Gap blocked · switch to local model",
    );
    expect(stage2Badge).not.toHaveTextContent("Local · 0 B");

    // P2-18: failed save keeps quick-action editor open with draft preserved
    bridge.updateSettings.mockRejectedValueOnce(new Error("DISK_FULL"));
    fireEvent.click(screen.getByTestId("point-chat-add-action"));
    fireEvent.change(screen.getByTestId("point-chat-action-name-input"), {
      target: { value: "Keep Draft" },
    });
    fireEvent.change(screen.getByTestId("point-chat-action-prompt-input"), {
      target: { value: "Do not discard this template." },
    });
    fireEvent.click(screen.getByTestId("point-chat-action-save"));

    await waitFor(() =>
      expect(screen.getByTestId("point-chat-action-editor")).toBeVisible(),
    );
    expect(screen.getByTestId("point-chat-action-name-input")).toHaveValue(
      "Keep Draft",
    );
    expect(screen.getByTestId("point-chat-action-prompt-input")).toHaveValue(
      "Do not discard this template.",
    );

    // P2-10: bare ".app" and single-character patterns are rejected cleanly
    const exclInput = screen.getByTestId("point-chat-exclusion-input");
    fireEvent.change(exclInput, { target: { value: ".app" } });
    fireEvent.click(screen.getByTestId("point-chat-exclusion-add"));
    expect(
      screen.getByText(
        "Enter at least 2 valid characters (bare .app or .exe suffixes are not allowed).",
      ),
    ).toBeVisible();

    // P2-16: IME composition Enter does not submit exclusion
    bridge.updateSettings.mockClear();
    fireEvent.change(exclInput, {
      target: { value: "\u62db\u5546\u94f6\u884c" },
    });
    fireEvent.keyDown(exclInput, { key: "Enter", keyCode: 229 });
    expect(bridge.updateSettings).not.toHaveBeenCalled();

    // Round 2 P2-10: symbol-only patterns like "**" are rejected
    fireEvent.change(exclInput, { target: { value: "**" } });
    fireEvent.click(screen.getByTestId("point-chat-exclusion-add"));
    expect(
      screen.getByText(
        "Enter at least 2 valid characters (bare .app or .exe suffixes are not allowed).",
      ),
    ).toBeVisible();

    // Round 2 P2-18: failed exclusion add preserves input text; failed reset keeps confirm bar open
    bridge.updateSettings.mockRejectedValueOnce(new Error("Disk full"));
    fireEvent.change(exclInput, { target: { value: "KeepThisApp" } });
    fireEvent.click(screen.getByTestId("point-chat-exclusion-add"));
    await waitFor(() =>
      expect(
        screen.getByText("Could not update Point & Chat settings."),
      ).toBeVisible(),
    );
    expect(exclInput).toHaveValue("KeepThisApp");

    bridge.updateSettings.mockRejectedValueOnce(new Error("Reset failed"));
    fireEvent.click(screen.getByTestId("point-chat-reset-actions"));
    fireEvent.click(screen.getByTestId("point-chat-reset-actions-confirm"));
    await waitFor(() =>
      expect(
        screen.getByTestId("point-chat-reset-actions-confirm"),
      ).toBeVisible(),
    );
  });

  it("Round 4 P2: shows Target Agent unavailable without falling back to agents[0] when another-me alias or explicit target is missing", async () => {
    const bridge = createStatefulPointChatBridge({
      settings: {
        defaultAgentActorId: "another-me",
      },
    });
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      platform: "darwin",
      pointChat: bridge,
    };

    renderPage({
      agents: [
        {
          actorId: "actor-local-other",
          displayName: "Other Local Agent",
          isAnotherMe: false,
          modelLabel: "Qwen3-8B",
          isLocal: true,
          supportsVision: true,
          blockedByAirgap: false,
        },
      ],
    });

    await waitFor(() =>
      expect(screen.getByTestId("point-chat-settings-page")).toBeVisible(),
    );

    const agentMeta = screen.getByTestId("point-chat-default-agent-meta");
    expect(
      within(agentMeta).getByTestId("point-chat-default-agent-unavailable"),
    ).toHaveTextContent("Target Agent unavailable");
    expect(agentMeta).not.toHaveTextContent("Qwen3-8B");
    expect(agentMeta).not.toHaveTextContent("Local · 0 B");
    expect(agentMeta).not.toHaveTextContent("Cloud");

    // Live preview Stage 1 & Stage 2 both show unavailable (never falling back to agents[0] or Local 0 B)
    expect(
      screen.getByTestId("preview-agent-unavailable-banner"),
    ).toHaveTextContent("Target Agent unavailable");
    fireEvent.click(screen.getByTestId("preview-stage-chat"));
    const stage2Badge = screen.getByTestId("preview-stage2-agent-badge");
    expect(stage2Badge).toHaveTextContent("Target Agent unavailable");
    expect(stage2Badge).not.toHaveTextContent("Local · 0 B");
    expect(stage2Badge).not.toHaveTextContent("Qwen3-8B");
    expect(screen.getByTestId("point-chat-preview-card")).not.toHaveTextContent(
      "Other Local Agent",
    );
  });

  it("handles empty {} settings payloads, sync bridge throws, and bad unsubscribes on PointChatSettingsPage and PointChatSettingsCard", async () => {
    expect(
      normalizePointChatSettings(undefined).quickActions.length,
    ).toBeGreaterThan(0);

    // 1. Empty `{}` payload resolves defaults without crashing on quickActions,
    // and non-function `{}` unsubscribe does not crash on unmount.
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      platform: "darwin",
      pointChat: {
        getSettings: vi.fn(async () => ({})),
        updateSettings: vi.fn(() => {
          throw new Error("pointChat.updateSettings sync boom");
        }),
        startSession: vi.fn(() => {
          throw new Error("pointChat.startSession sync boom");
        }),
        onSettingsChanged: vi.fn(() => ({}) as unknown as () => void),
      },
    };

    const pageView = renderPage();
    expect(await screen.findByTestId("point-chat-settings-page")).toBeVisible();
    fireEvent.click(screen.getByTestId("point-chat-enable-toggle"));
    await waitFor(() =>
      expect(
        screen.getByText("Could not update Point & Chat settings."),
      ).toBeVisible(),
    );
    expect(() => pageView.unmount()).not.toThrow();

    // 2. Synchronous throw in getSettings degrades cleanly to retry card on page
    // and renders nothing without crashing on PointChatSettingsCard.
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      platform: "darwin",
      pointChat: {
        getSettings: vi.fn(() => {
          throw new Error("pointChat.getSettings sync boom");
        }),
        updateSettings: vi.fn(),
        onSettingsChanged: vi.fn(() => () => {
          throw new Error("pointChat unsub boom");
        }),
      },
    };

    const retryView = renderPage();
    expect(
      await screen.findByTestId("point-chat-settings-load-error"),
    ).toBeVisible();
    expect(() => retryView.unmount()).not.toThrow();

    const cardView = render(
      <MemoryRouter initialEntries={["/t/tenant-demo/settings/shortcuts"]}>
        <PointChatSettingsCard />
      </MemoryRouter>,
    );
    expect(cardView.container.firstChild).toBeNull();
    expect(() => cardView.unmount()).not.toThrow();
  });
});
