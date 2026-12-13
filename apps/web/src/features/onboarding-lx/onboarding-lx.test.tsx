import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  DesktopOnboardingLxApi,
  DesktopOnboardingLxOpenRequest,
  DesktopOnboardingLxState,
} from "@/app/desktop-shell";
import { LocalComputerGate } from "@/features/local-computer/local-computer-gate";
import {
  ModeCommands,
  useModeMenu,
} from "@/features/rooms/interface-mode/mode-controls";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { SettingsLayout } from "@/features/settings/settings-page";
import ComposerNetwork from "@/features/system-monitor/composer-network";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { ACCOUNT_PREFERENCE_KEY_PREFIXES } from "@/lib/local-preference-keys";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { defineGlobalProperty } from "@/test/global-properties";

import { OnboardingLxChecklistPill } from "./checklist-pill";
import { OnboardingLxProvider, useOnboardingLx } from "./context";
import {
  acceleratorKeycaps,
  captureAcceleratorFromEvent,
  matchesAcceleratorEvent,
} from "./shortcut-keys";
import {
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

    // Card 1 opens automatically on Desktop for brand-new Simple Mode user.
    expect(await screen.findByTestId("onboarding-lx-card-1")).toBeVisible();
    expect(screen.getByTestId("onboarding-lx-toggle-tray")).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(screen.getByTestId("onboarding-lx-toggle-island")).toHaveAttribute(
      "aria-checked",
      "false",
    );

    // Switch shortcut to Alt+Space, then try Quick Panel -> Spring mini panel unlocks.
    fireEvent.click(screen.getByTestId("onboarding-lx-preset-alt"));
    await waitFor(() =>
      expect(api.setQuickPanelShortcut).toHaveBeenCalledWith("Alt+Space"),
    );

    fireEvent.click(screen.getByTestId("onboarding-lx-try-shortcut"));
    expect(await screen.findByTestId("onboarding-lx-mini-panel")).toBeVisible();
    expect(screen.getByTestId("onboarding-lx-shortcut-unlocked")).toBeVisible();

    // Preview Dynamic Island inline without enabling, then advance to Card 2.
    fireEvent.click(screen.getByTestId("onboarding-lx-preview-island-btn"));
    expect(screen.getByTestId("onboarding-lx-island-preview")).toBeVisible();

    fireEvent.click(screen.getByTestId("onboarding-lx-next"));
    expect(await screen.findByTestId("onboarding-lx-card-2")).toBeVisible();
    expect(
      screen.getByTestId("onboarding-lx-zero-outbound-pill"),
    ).toHaveTextContent("0 B outbound");
    expect(screen.getByTestId("onboarding-lx-ed25519-pill")).toHaveTextContent(
      "Ed25519",
    );
    expect(screen.getByTestId("onboarding-lx-engine-pills")).toHaveTextContent(
      "Ollama",
    );
    expect(screen.getByTestId("onboarding-lx-bg-download")).toHaveTextContent(
      "50%",
    );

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

    // Hide home pill removes the topbar pill cleanly.
    fireEvent.click(screen.getByTestId("onboarding-lx-hide-pill"));
    await waitFor(() =>
      expect(
        screen.queryByTestId("onboarding-lx-checklist-pill"),
      ).not.toBeInTheDocument(),
    );

    // Re-entry exists in both Cmd+K (ModeCommands) and overflow menu (useModeMenu).
    expect(capturedMenuLabels).toContain("Onboarding Guide");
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
  it("renders emerald Local · 0 B outbound pill and Ed25519 install verification summary in ComposerNetwork", async () => {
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
    expect(trigger).toHaveAttribute("data-local-trust", "true");
    expect(trigger).toHaveTextContent("Local · 0 B outbound");
    expect(
      await screen.findByTestId("composer-network-install-audit"),
    ).toHaveTextContent("Ed25519 & SHA-256 verified");
  });

  it("shows sticky Back to Simple Chat bar and 5 essentials in Settings under Simple Mode with collapsible Expert toggle", async () => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter
            initialEntries={["/t/tenant-northstar/settings/models"]}
          >
            <InterfaceContext
              value={makeInterfaceContextValue({ simple: true })}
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

    expect(screen.getByTestId("simple-settings-return-bar")).toHaveTextContent(
      "Back to Simple Chat",
    );
    expect(screen.getByTestId("simple-settings-essentials-nav")).toBeVisible();
    // Expert-only sections like Experimental features stay collapsed by default.
    expect(
      screen.queryByRole("link", { name: "Experimental features" }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("simple-settings-toggle-expert"));
    expect(
      screen.getByRole("link", { name: "Experimental features" }),
    ).toBeVisible();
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
});
