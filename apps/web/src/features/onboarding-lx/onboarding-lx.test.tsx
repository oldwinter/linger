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

import type {
  DesktopOnboardingLxApi,
  DesktopOnboardingLxOpenRequest,
  DesktopOnboardingLxState,
} from "@/app/desktop-shell";
import { AccountMenu } from "@/features/auth/account-menu";
import { LocalComputerGate } from "@/features/local-computer/local-computer-gate";
import {
  ModeCommands,
  useModeMenu,
} from "@/features/rooms/interface-mode/mode-controls";
import { useInterfacePreferences } from "@/features/rooms/interface-mode/use-interface-preferences";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { SettingsLayout } from "@/features/settings/settings-page";
import ComposerNetwork from "@/features/system-monitor/composer-network";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { ACCOUNT_PREFERENCE_KEY_PREFIXES } from "@/lib/local-preference-keys";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { defineGlobalProperty } from "@/test/global-properties";

import { OnboardingLxChecklistDrawer } from "./checklist-drawer";
import { OnboardingLxChecklistPill } from "./checklist-pill";
import { OnboardingLxProvider, useOnboardingLx } from "./context";
import {
  acceleratorKeycaps,
  captureAcceleratorFromEvent,
  matchesAcceleratorEvent,
} from "./shortcut-keys";
import {
  mergeOnboardingLxStates,
  readOnboardingLxState,
  shouldAutoOpenOnboardingLx,
  writeOnboardingLxState,
} from "./store";

function makeDesktopState(
  overrides: Partial<DesktopOnboardingLxState> = {},
): DesktopOnboardingLxState {
  return {
    platform: "darwin",
    version: "0.21.0",
    enrolled: true,
    openAtLogin: true,
    hudIslandEnabled: false,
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
      scannedAt: "2026-12-13T10:00:00.000Z",
      durationMs: 40,
      outboundBytes: 0,
      scanning: false,
      hardware: {
        platform: "darwin",
        arch: "arm64",
        totalMemoryBytes: 24 * 1024 ** 3,
        freeDiskBytes: 120 * 1024 ** 3,
        gpuName: "Apple M4",
        unifiedMemory: true,
        tier: "high",
        recommendedModelName: "Qwen3 8B",
        recommendedModelBytes: 5.2 * 1024 ** 3,
        diskSufficient: true,
      },
      harnesses: [
        {
          id: "claude",
          label: "Claude Code",
          installed: true,
          authenticated: true,
          version: "1.0.0",
        },
        {
          id: "codex",
          label: "Codex",
          installed: true,
          authenticated: true,
          version: "0.2.0",
        },
      ],
      engines: [
        {
          id: "ollama",
          label: "Ollama",
          status: "ready",
          baseUrl: "http://127.0.0.1:11434",
          modelCount: 3,
          models: ["qwen3:8b", "llama3.2:3b", "gemma3:4b"],
          recommendedModel: "qwen3:8b",
          localOnly: true,
        },
        {
          id: "magpie",
          label: "Magpie",
          status: "ready",
          baseUrl: "http://127.0.0.1:3425",
          modelCount: 0,
          models: [],
          localOnly: true,
        },
      ],
      installAudit: {
        schema: "linger.web-installer-audit/v1",
        verified: true,
        ed25519Verified: true,
        sha256AllVerified: true,
        installerVersion: "0.21.0",
        componentCount: 3,
        verifiedComponentCount: 3,
        totalBytesReceived: 84_000_000,
        domains: ["github.com"],
      },
      summary: {
        hasReadyLocalEngine: true,
        hasReadyHarness: true,
        hasMagpie: true,
        readyCount: 4,
      },
    },
    backgroundResume: null,
    grantedFolders: [],
    checklistDismissed: false,
    milestones: {},
    ...overrides,
  };
}

function installDesktopBridge(initial: DesktopOnboardingLxState) {
  let state = initial;
  const stateListeners = new Set<(next: DesktopOnboardingLxState) => void>();
  const openListeners = new Set<
    (req: DesktopOnboardingLxOpenRequest) => void
  >();
  const emit = (next: DesktopOnboardingLxState) => {
    state = next;
    for (const cb of stateListeners) cb(next);
  };

  const api: DesktopOnboardingLxApi = {
    getState: vi.fn(async () => state),
    onState: vi.fn((cb) => {
      stateListeners.add(cb);
      return () => stateListeners.delete(cb);
    }),
    onOpen: vi.fn((cb) => {
      openListeners.add(cb);
      return () => openListeners.delete(cb);
    }),
    refreshRadar: vi.fn(async () => state),
    setQuickPanelShortcut: vi.fn(async (accel) => {
      const nextAccel = accel ?? "CommandOrControl+Alt+Space";
      const next = {
        ...state,
        shortcuts: {
          ...state.shortcuts,
          quickPanel: {
            ...state.shortcuts.quickPanel,
            accelerator: nextAccel,
            conflict: nextAccel === state.shortcuts.quickNoteAccelerator,
          },
        },
      };
      emit(next);
      return next;
    }),
    tryQuickPanel: vi.fn(async () => {
      const next = {
        ...state,
        milestones: {
          ...state.milestones,
          quick_panel: "2026-12-13T10:05:00.000Z",
        },
      };
      emit(next);
      return next;
    }),
    setOpenAtLogin: vi.fn(async (on) => {
      const next = { ...state, openAtLogin: on };
      emit(next);
      return next;
    }),
    setHudIsland: vi.fn(async (on) => {
      const next = { ...state, hudIslandEnabled: on };
      emit(next);
      return next;
    }),
    pickReadOnlyFolder: vi.fn(async () => {
      const granted = {
        grantId: "grant-vault",
        label: "Obsidian Vault",
        path: "/Users/test/Obsidian",
        access: "read_only" as const,
      };
      const next = {
        ...state,
        grantedFolders: [granted],
        milestones: {
          ...state.milestones,
          folder_grant: "2026-12-13T10:06:00.000Z",
        },
      };
      emit(next);
      return { granted, state: next };
    }),
    updateState: vi.fn(async (patch) => {
      const nextMilestones: Record<string, string> = { ...state.milestones };
      if (patch.milestones) {
        for (const [key, val] of Object.entries(patch.milestones)) {
          if (val === null) {
            delete nextMilestones[key];
          } else if (typeof val === "string") {
            nextMilestones[key] = val;
          }
        }
      }
      const next: DesktopOnboardingLxState = {
        ...state,
        ...(patch.completedAt !== undefined
          ? { completedAt: patch.completedAt ?? undefined }
          : {}),
        ...(patch.skippedAt !== undefined
          ? { skippedAt: patch.skippedAt ?? undefined }
          : {}),
        ...(patch.checklistDismissed !== undefined
          ? { checklistDismissed: patch.checklistDismissed }
          : {}),
        ...(patch.interfaceMode !== undefined
          ? { interfaceMode: patch.interfaceMode ?? undefined }
          : {}),
        milestones: nextMilestones,
      };
      emit(next);
      return next;
    }),
    cancelBackgroundDownload: vi.fn(async () => {
      const next = { ...state, backgroundResume: null };
      emit(next);
      return next;
    }),
  };

  defineGlobalProperty(window, "lingerDesktop", {
    value: {
      platform: "darwin",
      onboardingLx: api,
    },
    writable: true,
  });

  return {
    api,
    triggerTrayOpen: (request: DesktopOnboardingLxOpenRequest) => {
      for (const cb of openListeners) cb(request);
    },
  };
}

function makeInterfaceContextValue(
  overrides: Partial<
    NonNullable<React.ContextType<typeof InterfaceContext>>
  > = {},
): NonNullable<React.ContextType<typeof InterfaceContext>> {
  return {
    simple: true,
    preview: false,
    choose: vi.fn(),
    explore: vi.fn(),
    completed: vi.fn(),
    invite: vi.fn(),
    invitation: undefined,
    reason: undefined,
    showExplore: false,
    markExplored: vi.fn(),
    request: undefined,
    setRequest: vi.fn(),
    returnToChat: vi.fn(),
    ComposerTools: () => null,
    Invitation: () => null,
    rooms: [
      {
        id: "room-another-me",
        kind: "direct",
        name: "Another Me",
        archived_at: null,
      },
    ] as unknown as NonNullable<
      React.ContextType<typeof InterfaceContext>
    >["rooms"],
    pending: 0,
    busy: false,
    openSearch: vi.fn(),
    openActions: vi.fn(),
    openSettings: vi.fn(),
    createRoom: vi.fn(),
    direct: true,
    inChat: true,
    ...overrides,
  };
}

function ModeMenuSpy({
  onItems,
}: {
  readonly onItems: (labels: string[]) => void;
}) {
  const { items } = useModeMenu();
  onItems(items.map((item) => item.label));
  return null;
}

function ComposerRegisterSpy({
  onFill,
}: {
  readonly onFill: (body?: string) => void;
}) {
  const { registerComposer } = useOnboardingLx();
  registerComposer({ fillAndFocus: onFill });
  return null;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("onboarding-lx guards and shortcut helpers", () => {
  it("auto-opens only for brand-new Simple Mode users and skips upgraded existing users", () => {
    const account = "acct-fresh";
    expect(
      shouldAutoOpenOnboardingLx({
        account,
        simple: true,
        localState: readOnboardingLxState(account),
      }),
    ).toBe(true);

    // Existing upgraded user with previous lastRoom evidence skips 100%.
    localStorage.setItem(
      ACCOUNT_PREFERENCE_KEY_PREFIXES.lastRoom + account,
      "room-1",
    );
    expect(
      shouldAutoOpenOnboardingLx({
        account,
        simple: true,
        localState: readOnboardingLxState(account),
      }),
    ).toBe(false);
    localStorage.clear();

    // Completed or skipped users never auto-open again.
    writeOnboardingLxState(account, {
      version: 1,
      completedAt: "2026-12-13T10:00:00.000Z",
      checklistDismissed: false,
      milestones: {},
    });
    expect(
      shouldAutoOpenOnboardingLx({
        account,
        simple: true,
        localState: readOnboardingLxState(account),
      }),
    ).toBe(false);

    // Expert mode never auto-opens.
    expect(
      shouldAutoOpenOnboardingLx({
        account: "acct-expert",
        simple: false,
        localState: readOnboardingLxState("acct-expert"),
      }),
    ).toBe(false);
  });

  it("formats and captures Electron shortcut accelerators accurately", () => {
    expect(acceleratorKeycaps("CommandOrControl+Alt+Space", "darwin")).toEqual([
      "⌘",
      "⌥",
      "Space",
    ]);
    expect(acceleratorKeycaps("CommandOrControl+Alt+Space", "win32")).toEqual([
      "Ctrl",
      "Alt",
      "Space",
    ]);
    expect(
      captureAcceleratorFromEvent(
        {
          metaKey: true,
          altKey: true,
          ctrlKey: false,
          shiftKey: false,
          code: "Space",
          key: " ",
        },
        "darwin",
      ),
    ).toBe("CommandOrControl+Alt+Space");
    expect(
      matchesAcceleratorEvent(
        {
          metaKey: false,
          altKey: true,
          ctrlKey: false,
          shiftKey: false,
          code: "Space",
          key: " ",
        },
        "Alt+Space",
        "darwin",
      ),
    ).toBe(true);
  });
});

describe("in-app shared onboarding modal, checklist, and re-entry", () => {
  it("runs the 2-step Desktop flow (Raycast shortcut rehearsal + Dynamic Island default off + Orca trust radar + 3 starters)", async () => {
    const runtime = createTestTeamHubRuntime();
    const { api } = installDesktopBridge(
      makeDesktopState({
        backgroundResume: {
          modelId: "qwen3-8b:Q4_K_M",
          modelName: "Qwen3 8B",
          state: "downloading",
          completed: 2_600_000_000,
          total: 5_200_000_000,
          updatedAt: "2026-12-13T10:00:00.000Z",
        },
      }),
    );
    const onFill = vi.fn();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter
            initialEntries={["/t/tenant-northstar/rooms/room-am/chat"]}
          >
            <InterfaceContext value={makeInterfaceContextValue()}>
              <OnboardingLxProvider
                accountId="acct-brand-new"
                activeRoomId="room-am"
                anotherMeRoomId="room-am"
                inChat
                inert={false}
                roomCount={1}
                tenantId="tenant-northstar"
              >
                <ComposerRegisterSpy onFill={onFill} />
                <OnboardingLxChecklistPill />
              </OnboardingLxProvider>
            </InterfaceContext>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Card 1 opens automatically on Desktop for brand-new Everyday Mode user.
    expect(await screen.findByTestId("onboarding-lx-card-1")).toBeVisible();
    // "Try it" is secondary so "Continue" stays the single primary CTA.
    const tryShortcutBtn = screen.getByTestId("onboarding-lx-try-shortcut");
    expect(tryShortcutBtn).not.toHaveClass("bg-primary");
    expect(tryShortcutBtn).toHaveClass("border-border");
    expect(screen.getByTestId("onboarding-lx-next")).toHaveClass("bg-primary");

    // Advanced shortcut presets & desktop tray/island toggles stay collapsed by default.
    const customizeDisclosure = screen.getByTestId(
      "onboarding-lx-step1-customize",
    );
    expect(customizeDisclosure).toHaveAttribute("aria-expanded", "false");
    expect(
      screen.queryByTestId("onboarding-lx-step1-customize-panel"),
    ).toBeNull();

    // Expanding the disclosure reveals shortcut presets & tray/island toggles.
    fireEvent.click(customizeDisclosure);
    expect(customizeDisclosure).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByTestId("onboarding-lx-toggle-tray")).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(screen.getByTestId("onboarding-lx-toggle-island")).toHaveAttribute(
      "aria-checked",
      "false",
    );

    expect(screen.getByTestId("onboarding-lx-preset-default")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByTestId("onboarding-lx-preset-alt")).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    expect(screen.getByTestId("onboarding-lx-record-shortcut")).toHaveAttribute(
      "aria-pressed",
      "false",
    );

    await act(async () => {
      await api.setQuickPanelShortcut("Shift+F12");
    });
    expect(screen.getByTestId("onboarding-lx-preset-default")).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    expect(screen.getByTestId("onboarding-lx-preset-alt")).toHaveAttribute(
      "aria-pressed",
      "false",
    );

    // Switch shortcut to Alt+Space, then try Quick Panel -> Spring mini panel unlocks.
    fireEvent.click(screen.getByTestId("onboarding-lx-preset-alt"));
    await waitFor(() =>
      expect(api.setQuickPanelShortcut).toHaveBeenCalledWith("Alt+Space"),
    );
    expect(screen.getByTestId("onboarding-lx-preset-default")).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    expect(screen.getByTestId("onboarding-lx-preset-alt")).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    fireEvent.click(screen.getByTestId("onboarding-lx-record-shortcut"));
    expect(screen.getByTestId("onboarding-lx-record-shortcut")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    // Collapsing the customize disclosure cancels active shortcut recording so
    // subsequent keystrokes are no longer intercepted.
    const callsBeforeCollapse = vi.mocked(api.setQuickPanelShortcut).mock.calls
      .length;
    fireEvent.click(customizeDisclosure);
    expect(customizeDisclosure).toHaveAttribute("aria-expanded", "false");
    fireEvent.keyDown(window, { code: "KeyK", ctrlKey: true, key: "k" });
    expect(vi.mocked(api.setQuickPanelShortcut).mock.calls.length).toBe(
      callsBeforeCollapse,
    );
    fireEvent.click(customizeDisclosure);
    expect(screen.getByTestId("onboarding-lx-record-shortcut")).toHaveAttribute(
      "aria-pressed",
      "false",
    );

    fireEvent.click(screen.getByTestId("onboarding-lx-try-shortcut"));
    expect(await screen.findByTestId("onboarding-lx-mini-panel")).toBeVisible();
    expect(screen.getByTestId("onboarding-lx-shortcut-unlocked")).toBeVisible();

    // Preview Dynamic Island inline without enabling, then advance to Card 2.
    fireEvent.click(screen.getByTestId("onboarding-lx-preview-island-btn"));
    expect(screen.getByTestId("onboarding-lx-island-preview")).toBeVisible();

    fireEvent.click(screen.getByTestId("onboarding-lx-next"));
    expect(await screen.findByTestId("onboarding-lx-card-2")).toBeVisible();
    // Step 2 shows calm plain-language assurance and canonical Everyday/Engineering Mode copy,
    // tucking technical radar pills behind the "Technical details" disclosure by default.
    expect(screen.getByTestId("onboarding-lx-card-2")).toHaveTextContent(
      /Everyday Mode.*Engineering Mode/,
    );
    expect(screen.getByTestId("onboarding-lx-calm-assurance")).toBeVisible();
    expect(screen.queryByTestId("onboarding-lx-tech-details-panel")).toBeNull();
    expect(screen.getByTestId("onboarding-lx-bg-download")).toHaveTextContent(
      "50%",
    );

    // Expanding Technical details reveals hardware, Ed25519, 0 B outbound, and engine pills.
    const techToggle = screen.getByTestId("onboarding-lx-tech-details-toggle");
    expect(techToggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(techToggle);
    expect(techToggle).toHaveAttribute("aria-expanded", "true");
    expect(
      screen.getByTestId("onboarding-lx-zero-outbound-pill"),
    ).toHaveTextContent("0 B outbound");
    expect(screen.getByTestId("onboarding-lx-ed25519-pill")).toHaveTextContent(
      "Ed25519",
    );
    expect(screen.getByTestId("onboarding-lx-engine-pills")).toHaveTextContent(
      "Ollama",
    );

    const organizeStarter = screen.getByTestId(
      "onboarding-lx-starter-organize",
    );
    const folderStarter = screen.getByTestId("onboarding-lx-starter-folder");
    const chatStarter = screen.getByTestId("onboarding-lx-starter-chat");
    expect(organizeStarter).toHaveAttribute("aria-pressed", "true");
    expect(folderStarter).toHaveAttribute("aria-pressed", "false");
    expect(chatStarter).toHaveAttribute("aria-pressed", "false");

    fireEvent.focus(folderStarter);
    expect(folderStarter).toHaveAttribute("aria-pressed", "true");
    expect(organizeStarter).toHaveAttribute("aria-pressed", "false");
    expect(folderStarter).toHaveClass("olx-starter-card--active");
    expect(organizeStarter).not.toHaveClass("olx-starter-card--active");

    fireEvent.mouseEnter(chatStarter);
    expect(chatStarter).toHaveAttribute("aria-pressed", "true");
    expect(folderStarter).toHaveAttribute("aria-pressed", "false");
    expect(chatStarter).toHaveClass("olx-starter-card--active");

    chatStarter.focus();
    for (const shortcut of [
      { key: "ArrowLeft", altKey: true },
      { key: "ArrowRight", metaKey: true },
      { key: "1", ctrlKey: true },
    ]) {
      expect(fireEvent.keyDown(chatStarter, shortcut)).toBe(true);
      expect(chatStarter).toHaveFocus();
      expect(chatStarter).toHaveAttribute("aria-pressed", "true");
    }
    expect(onFill).not.toHaveBeenCalled();
    fireEvent.keyDown(chatStarter, { key: "ArrowRight" });
    expect(document.activeElement).toBe(organizeStarter);
    expect(organizeStarter).toHaveAttribute("aria-pressed", "true");
    expect(chatStarter).toHaveAttribute("aria-pressed", "false");
    expect(organizeStarter).toHaveClass("olx-starter-card--active");
    expect(chatStarter).not.toHaveClass("olx-starter-card--active");

    // Click starter #2 (read-only folder grant) -> calls native picker & seeds composer.
    fireEvent.click(screen.getByTestId("onboarding-lx-starter-folder"));
    await waitFor(() =>
      expect(api.pickReadOnlyFolder).toHaveBeenCalledTimes(1),
    );
    await waitFor(() =>
      expect(onFill).toHaveBeenCalledWith(
        expect.stringContaining("Obsidian Vault"),
      ),
    );
    expect(screen.queryByTestId("onboarding-lx-modal")).not.toBeInTheDocument();
  });

  it("skips Card 1 on pure Web (1-step flow) and supports 6-item checklist, hide pill, and Cmd+K / menu re-entry", async () => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    let capturedMenuLabels: string[] = [];

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter
            initialEntries={["/t/tenant-northstar/rooms/room-am/chat"]}
          >
            <InterfaceContext value={makeInterfaceContextValue()}>
              <OnboardingLxProvider
                accountId="acct-web-new"
                activeRoomId="room-am"
                anotherMeRoomId="room-am"
                inChat
                inert={false}
                roomCount={1}
                tenantId="tenant-northstar"
              >
                <OnboardingLxChecklistPill />
                <AccountMenu
                  identity={runtime.seed.identity}
                  isPending={false}
                  onLogout={vi.fn()}
                  onNavigate={vi.fn()}
                  onOpenSettings={vi.fn()}
                  tenantId="tenant-northstar"
                />
                <ModeCommands close={vi.fn()} query="" />
                <ModeMenuSpy
                  onItems={(labels) => {
                    capturedMenuLabels = labels;
                  }}
                />
              </OnboardingLxProvider>
            </InterfaceContext>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Pure Web skips Card 1 and lands directly on Card 2 (Step 1 of 1).
    expect(await screen.findByTestId("onboarding-lx-card-2")).toBeVisible();
    expect(
      screen.queryByTestId("onboarding-lx-card-1"),
    ).not.toBeInTheDocument();
    expect(screen.getByText("Step 1 of 1")).toBeVisible();

    // Dismiss via Skip.
    fireEvent.click(screen.getByTestId("onboarding-lx-skip"));
    await waitFor(() =>
      expect(
        screen.queryByTestId("onboarding-lx-modal"),
      ).not.toBeInTheDocument(),
    );

    // Checklist pill is visible and opens 6-item drawer with desktop-only badge for Quick Panel.
    const pill = screen.getByTestId("onboarding-lx-checklist-pill");
    expect(pill).toHaveTextContent("Guide 0/6");
    fireEvent.click(pill);
    expect(
      await screen.findByTestId("onboarding-lx-checklist-drawer"),
    ).toBeVisible();
    expect(
      screen.getByTestId("onboarding-lx-milestone-quick_panel"),
    ).toHaveTextContent("Desktop app");
    // Honest Milestone 1 & Milestone 6 copy and aligned Hide checklist button (S1-04).
    expect(
      screen.getByTestId("onboarding-lx-milestone-first_chat"),
    ).not.toHaveTextContent(/green local badge/i);
    expect(
      screen.getByTestId("onboarding-lx-milestone-expert_preview"),
    ).toHaveTextContent(/Engineering Mode/i);
    expect(
      screen.getByTestId("onboarding-lx-milestone-expert_preview"),
    ).not.toHaveTextContent(/without changing your default/i);
    expect(screen.getByTestId("onboarding-lx-hide-pill")).toHaveTextContent(
      "Hide checklist",
    );

    // Hide checklist removes the topbar pill cleanly.
    fireEvent.click(screen.getByTestId("onboarding-lx-hide-pill"));
    await waitFor(() =>
      expect(
        screen.queryByTestId("onboarding-lx-checklist-pill"),
      ).not.toBeInTheDocument(),
    );

    // Global Onboarding Guide moved out of chat header overflow (useModeMenu)
    // to AccountMenu and Cmd+K (ModeCommands).
    expect(capturedMenuLabels).not.toContain("Onboarding Guide");
    fireEvent.click(screen.getByRole("button", { name: "Account menu" }));
    expect(
      screen.getByRole("menuitem", { name: "Onboarding Guide" }),
    ).toBeVisible();
    fireEvent.keyDown(screen.getByRole("menu", { name: "Account menu" }), {
      key: "Escape",
    });

    fireEvent.click(screen.getByRole("button", { name: "Onboarding Guide" }));
    expect(
      await screen.findByTestId("onboarding-lx-revisit-badge"),
    ).toBeVisible();
  });

  it("reopens in revisit mode when triggered from Desktop tray IPC event", async () => {
    const runtime = createTestTeamHubRuntime();
    const { triggerTrayOpen } = installDesktopBridge(
      makeDesktopState({ completedAt: "2026-12-13T09:00:00.000Z" }),
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter
            initialEntries={["/t/tenant-northstar/rooms/room-am/chat"]}
          >
            <InterfaceContext value={makeInterfaceContextValue()}>
              <OnboardingLxProvider
                accountId="acct-existing"
                activeRoomId="room-am"
                anotherMeRoomId="room-am"
                inChat
                inert={false}
                roomCount={1}
                tenantId="tenant-northstar"
              >
                <div />
              </OnboardingLxProvider>
            </InterfaceContext>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(screen.queryByTestId("onboarding-lx-modal")).not.toBeInTheDocument();
    act(() => {
      triggerTrayOpen({ mode: "revisit", step: 1 });
    });
    expect(
      await screen.findByTestId("onboarding-lx-revisit-badge"),
    ).toBeVisible();
    expect(screen.getByTestId("onboarding-lx-card-1")).toBeVisible();
  });
});

describe("Web UX fixes: emerald trust pill, Simple Settings guardrail, and LocalComputerGate", () => {
  it("identifies a local model without certifying outbound bytes and keeps install verification in ComposerNetwork", async () => {
    const runtime = createTestTeamHubRuntime();
    installDesktopBridge(makeDesktopState());
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <ComposerNetwork
              client={runtime.client}
              localInference
              model="qwen3-8b"
              room="room-am"
              tenantId="tenant-northstar"
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const trigger = screen.getByTestId("composer-network-trigger");
    expect(trigger).not.toHaveAttribute("data-local-trust", "true");
    expect(trigger).not.toHaveTextContent("0 B");
    expect(
      screen.getByRole("link", { name: /View this turn/, hidden: true }),
    ).toHaveAttribute(
      "href",
      "/t/tenant-northstar/settings/system?tab=network",
    );
    expect(
      await screen.findByTestId("composer-network-install-audit"),
    ).toHaveTextContent("Ed25519 & SHA-256 verified");
    expect(trigger).not.toHaveTextContent("0 B");
  });

  it("shows flat 3-group 8-item Everyday settings without return bar and offers 1-click Engineering mode switch", async () => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const choose = vi.fn();

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter
            initialEntries={["/t/tenant-northstar/settings/models"]}
          >
            <InterfaceContext
              value={makeInterfaceContextValue({ choose, simple: true })}
            >
              <OnboardingLxProvider
                accountId="acct-simple"
                activeRoomId={undefined}
                anotherMeRoomId="room-am"
                inChat={false}
                inert={false}
                roomCount={1}
                tenantId="tenant-northstar"
              >
                <Routes>
                  <Route
                    path="/t/:tenantId/settings"
                    element={<SettingsLayout />}
                  >
                    <Route path="models" element={<p>Models view</p>} />
                  </Route>
                </Routes>
              </OnboardingLxProvider>
            </InterfaceContext>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      screen.queryByTestId("simple-settings-return-bar"),
    ).not.toBeInTheDocument();
    const everydayNav = screen.getByTestId("everyday-settings-nav");
    expect(everydayNav).toBeVisible();
    expect(within(everydayNav).getAllByRole("link")).toHaveLength(8);
    expect(
      screen.queryByRole("link", { name: "Experimental features" }),
    ).not.toBeInTheDocument();

    const switchBtn = screen.getByTestId(
      "everyday-settings-switch-engineering",
    );
    expect(switchBtn).toHaveTextContent("Switch to Engineering Mode");
    fireEvent.click(switchBtn);
    expect(choose).toHaveBeenCalledWith("expert");
  });

  it("avoids stacking ModelSetup and AppSetup simultaneously inside LocalComputerGate in Simple Mode", async () => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <InterfaceContext
              value={makeInterfaceContextValue({ simple: true })}
            >
              <LocalComputerGate
                accountId="acct-user"
                onBrowseReadOnly={vi.fn()}
                onSignOut={vi.fn()}
                signingOut={false}
                tenantId="tenant-northstar"
              />
            </InterfaceContext>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Ensure the gate renders cleanly without throwing and stays single-card when online.
    expect(await screen.findByRole("dialog")).toBeVisible();
    const simpleCard = screen.queryByTestId("local-computer-gate-simple-card");
    if (simpleCard) {
      expect(simpleCard).toBeVisible();
      expect(simpleCard.querySelector("ul")).toBeNull();
    }
  });

  it("never re-opens first-run onboarding after localhost port drift wipes localStorage for existing Desktop users, while keeping manual re-entry", async () => {
    localStorage.clear();
    const runtime = createTestTeamHubRuntime();
    // Simulate port drift: localStorage is completely empty, while Desktop has
    // prior milestones (upgraded user) and the user has multiple rooms / chat history.
    const { api, triggerTrayOpen } = installDesktopBridge(
      makeDesktopState({
        completedAt: undefined,
        skippedAt: undefined,
        milestones: { first_chat: "2026-12-10T08:00:00.000Z" },
      }),
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter
            initialEntries={["/t/tenant-northstar/rooms/room-am/chat"]}
          >
            <InterfaceContext
              value={makeInterfaceContextValue({ simple: true })}
            >
              <OnboardingLxProvider
                accountId="acct-port-drift"
                activeRoomId="room-am"
                anotherMeRoomId="room-am"
                hasChatHistory
                inChat
                inert={false}
                roomCount={5}
                roomsLoaded
                tenantId="tenant-northstar"
              >
                <div data-testid="main-content">Ready</div>
              </OnboardingLxProvider>
            </InterfaceContext>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByTestId("main-content")).toBeVisible();
    await waitFor(() => expect(api.getState).toHaveBeenCalled());
    // Must backfill durable completion state into Desktop main process.
    await waitFor(() =>
      expect(api.updateState).toHaveBeenCalledWith(
        expect.objectContaining({ completedAt: expect.any(String) }),
      ),
    );
    expect(screen.queryByTestId("onboarding-lx-modal")).toBeNull();

    // Manual re-entry via Tray menu still works cleanly.
    act(() => {
      triggerTrayOpen({ mode: "revisit", step: 1 });
    });
    expect(await screen.findByTestId("onboarding-lx-modal")).toBeVisible();
  });

  it("restores persisted Expert Mode from Desktop main process when origin port drift clears localStorage", async () => {
    localStorage.clear();
    const { api } = installDesktopBridge(
      makeDesktopState({
        completedAt: "2026-12-10T08:00:00.000Z",
        interfaceMode: "expert",
      }),
    );

    function ModeProbe() {
      const prefs = useInterfacePreferences("acct-port-drift-expert");
      return (
        <div>
          <span data-testid="mode-probe">
            {prefs.simple ? "simple" : "expert"}
          </span>
          <button onClick={() => prefs.choose("simple")} type="button">
            Switch to simple
          </button>
        </div>
      );
    }

    render(<ModeProbe />);
    await waitFor(() =>
      expect(screen.getByTestId("mode-probe")).toHaveTextContent("expert"),
    );
    expect(api.updateState).not.toHaveBeenCalled();

    // Explicit user switch persists back to Desktop main process.
    fireEvent.click(screen.getByRole("button", { name: "Switch to simple" }));
    expect(screen.getByTestId("mode-probe")).toHaveTextContent("simple");
    expect(api.updateState).toHaveBeenCalledWith({ interfaceMode: "simple" });
  });

  it("safely merges partial Desktop onboarding state without throwing on missing milestones or grantedFolders", () => {
    const merged = mergeOnboardingLxStates(
      readOnboardingLxState("acct-partial"),
      {} as unknown as DesktopOnboardingLxState,
    );
    expect(merged.milestones).toEqual({});
    expect(merged.checklistDismissed).toBe(false);
  });

  it("renders OnboardingLxChecklistDrawer cleanly when GET /v0/me/phones returns Go {items: null} (#1373)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/me/phones", () => ({
      items: null as never,
    }));
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter
            initialEntries={["/t/tenant-northstar/settings/general"]}
          >
            <OnboardingLxProvider
              accountId="acct-null-phones"
              inChat={false}
              inert={false}
              roomCount={0}
              tenantId="tenant-northstar"
            >
              <OnboardingLxChecklistDrawer />
            </OnboardingLxProvider>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByRole("dialog")).toBeVisible();
  });

  it("survives onboardingLx sync throws, bad unsubscribes, onOpen(null), stale getState races, and partial snapshots missing radar", async () => {
    let onOpenListener: ((req: unknown) => void) | undefined;
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      onboardingLx: {
        getState: vi.fn(() => {
          throw new Error("onboardingLx.getState sync boom");
        }),
        onState: vi.fn(() => ({}) as unknown as () => void),
        onOpen: vi.fn((cb: (req: unknown) => void) => {
          onOpenListener = cb;
          return () => {
            throw new Error("onboardingLx.onOpen unsub boom");
          };
        }),
        updateState: vi.fn(() => {
          throw new Error("onboardingLx.updateState sync boom");
        }),
      },
    };

    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const first = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/tenant-northstar/rooms/room-1"]}>
            <OnboardingLxProvider
              accountId="acct-sync-boom"
              inChat
              inert={false}
              roomCount={2}
              tenantId="tenant-northstar"
            >
              <div data-testid="safe-child">ok</div>
            </OnboardingLxProvider>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    expect(await screen.findByTestId("safe-child")).toBeVisible();
    expect(() => {
      act(() => {
        onOpenListener?.(null);
        onOpenListener?.({ surface: "unknown" });
      });
    }).not.toThrow();
    expect(screen.queryByTestId("onboarding-lx-modal")).toBeNull();
    expect(() => first.unmount()).not.toThrow();

    // Partial legacy snapshot omitting `radar` + stale getState race vs fresher onState push.
    let resolveLateGet!: (value: unknown) => void;
    let onStateListener: ((state: unknown) => void) | undefined;
    const pushedState = {
      completedAt: "2027-01-01T00:00:00.000Z",
      milestones: { expert_preview: "2027-01-01T00:00:00.000Z" },
      grantedFolders: [],
      checklistDismissed: true,
    };
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      onboardingLx: {
        getState: vi.fn(
          () =>
            new Promise((resolve) => {
              resolveLateGet = resolve;
            }),
        ),
        onState: vi.fn((cb: (state: unknown) => void) => {
          onStateListener = cb;
          return () => undefined;
        }),
        onOpen: vi.fn(() => () => undefined),
        updateState: vi.fn(async () => pushedState),
      },
    };

    function Probe() {
      const ctx = useOnboardingLx();
      return (
        <div>
          <span data-testid="probe-completed">
            {ctx.desktopState?.completedAt ?? "none"}
          </span>
          <ComposerNetwork
            client={runtime.client}
            room="room-1"
            tenantId="tenant-northstar"
          />
        </div>
      );
    }

    const second = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/tenant-northstar/rooms/room-1"]}>
            <OnboardingLxProvider
              accountId="acct-noradar"
              inChat
              inert={false}
              roomCount={2}
              tenantId="tenant-northstar"
            >
              <Probe />
            </OnboardingLxProvider>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Push a fresher partial snapshot omitting `radar` before getState resolves.
    act(() => {
      onStateListener?.({
        completedAt: "2027-01-01T00:00:00.000Z",
        milestones: {},
        grantedFolders: [],
        checklistDismissed: true,
      });
    });
    expect(screen.getByTestId("probe-completed")).toHaveTextContent(
      "2027-01-01T00:00:00.000Z",
    );
    expect(screen.getByTestId("composer-network-trigger")).toBeVisible();

    // Late getState must not overwrite the fresher onState push.
    await act(async () => {
      resolveLateGet({
        completedAt: "2020-01-01T00:00:00.000Z",
        milestones: {},
        grantedFolders: [],
        checklistDismissed: false,
      });
      await Promise.resolve();
    });
    expect(screen.getByTestId("probe-completed")).toHaveTextContent(
      "2027-01-01T00:00:00.000Z",
    );
    second.unmount();
  });
});
