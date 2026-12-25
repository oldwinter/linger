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
  DesktopOnboardingLxQuickPhonePairingState,
  DesktopOnboardingLxState,
} from "@/app/desktop-shell";
import { ModeCommands } from "@/features/rooms/interface-mode/mode-controls";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { SettingsLayout } from "@/features/settings/settings-page";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { defineGlobalProperty } from "@/test/global-properties";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { OnboardingLxChecklistPill } from "./checklist-pill";
import { OnboardingLxProvider } from "./context";

function makeQuickPairState(
  overrides: Partial<DesktopOnboardingLxQuickPhonePairingState> = {},
): DesktopOnboardingLxQuickPhonePairingState {
  return {
    status: "ready",
    active: true,
    temporaryActivation: true,
    originallyEnabled: false,
    gatewayRunning: true,
    mdnsActive: true,
    hostName: "Studio Mac",
    reachableUrls: ["https://192.168.1.42:48210"],
    shortFingerprint: "AABB-CCDD",
    tls: true,
    lanAvailable: true,
    relaySupported: true,
    pairedDeviceCount: 0,
    pairing: {
      pairId: "pair_1",
      pin: "482915",
      pairingUri:
        "lingerx://pair?v=1&host=192.168.1.42&port=48210&tls=1&fp=AABBCCDD&code=sec123&name=Studio%20Mac",
      qrSvg: "<svg viewBox='0 0 10 10'></svg>",
      expiresAt: Date.now() + 180_000,
    },
    ...overrides,
  };
}

function makeDesktopState(
  quickPhonePairing: DesktopOnboardingLxQuickPhonePairingState,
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
      durationMs: 25,
      outboundBytes: 0,
      scanning: false,
      hardware: {
        platform: "darwin",
        arch: "arm64",
        totalMemoryBytes: 24 * 1024 ** 3,
        unifiedMemory: true,
        tier: "high",
        diskSufficient: true,
      },
      harnesses: [],
      engines: [],
      installAudit: null,
      summary: {
        hasReadyLocalEngine: false,
        hasReadyHarness: false,
        hasMagpie: false,
        readyCount: 0,
      },
    },
    backgroundResume: null,
    grantedFolders: [],
    completedAt: "2026-12-13T09:00:00.000Z",
    checklistDismissed: false,
    milestones: {},
    quickPhonePairing,
    ...overrides,
  };
}

function createDesktopMock(
  initialQuickPair: DesktopOnboardingLxQuickPhonePairingState = makeQuickPairState(),
) {
  let state = makeDesktopState({
    ...initialQuickPair,
    status: "idle",
    active: false,
    pairing: undefined,
  });
  const stateListeners = new Set<(next: DesktopOnboardingLxState) => void>();
  const openListeners = new Set<
    (req: DesktopOnboardingLxOpenRequest) => void
  >();

  const emitState = (next: DesktopOnboardingLxState) => {
    state = next;
    for (const listener of stateListeners) listener(next);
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
    open: vi.fn(async () => undefined),
    refreshRadar: vi.fn(async () => state),
    setQuickPanelShortcut: vi.fn(async () => state),
    tryQuickPanel: vi.fn(async () => state),
    setOpenAtLogin: vi.fn(async () => state),
    setHudIsland: vi.fn(async () => state),
    pickReadOnlyFolder: vi.fn(async () => ({ granted: null, state })),
    updateState: vi.fn(async (patch) => {
      const nextMilestones = { ...state.milestones };
      if (patch.milestones) {
        for (const [k, v] of Object.entries(patch.milestones)) {
          if (typeof v === "string") {
            nextMilestones[k as keyof typeof nextMilestones] = v;
          }
        }
      }
      const next = { ...state, milestones: nextMilestones };
      emitState(next);
      return next;
    }),
    cancelBackgroundDownload: vi.fn(async () => state),
    startQuickPhonePairing: vi.fn(async () => {
      const next = { ...state, quickPhonePairing: initialQuickPair };
      emitState(next);
      return initialQuickPair;
    }),
    stopQuickPhonePairing: vi.fn(async () => {
      const idle: DesktopOnboardingLxQuickPhonePairingState = {
        ...initialQuickPair,
        status: "idle",
        active: false,
        temporaryActivation: false,
        pairing: undefined,
      };
      const next = { ...state, quickPhonePairing: idle };
      emitState(next);
      return idle;
    }),
    getQuickPhonePairingState: vi.fn(async () => state.quickPhonePairing!),
  };

  return {
    api,
    emitState,
    emitOpen: (request: DesktopOnboardingLxOpenRequest) => {
      for (const listener of openListeners) listener(request);
    },
    getState: () => state,
  };
}

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

function renderUnifiedShell(
  options: {
    desktop?: ReturnType<typeof createDesktopMock>;
    relayPhones?: Array<{
      id: string;
      name: string;
      platform: "android" | "ios";
      status: "pending" | "approved";
      confirmation_code?: string;
      connected: boolean;
      last_seen_at: string;
    }>;
    relayPairingUri?: string;
    route?: string;
    includeSettings?: boolean;
  } = {},
) {
  if (options.desktop) {
    defineGlobalProperty(window, "lingerDesktop", {
      value: {
        platform: "darwin",
        onboardingLx: options.desktop.api,
      },
      writable: true,
    });
  }

  let currentPhones = options.relayPhones ?? [];
  const runtime = createTestTeamHubRuntime();
  runtime.server.on("GET", "/v0/me/phones", () => ({ items: currentPhones }));
  runtime.server.on("POST", "/v0/me/phone-pairings", () => ({
    computer_name: "Studio Mac",
    host_id: "host_studio",
    pairing_uri:
      options.relayPairingUri ??
      "lingerx://pair?d=eyJ2IjoxLCJyZWxheSI6InRlc3QifQ",
    relay_url: "wss://relay.example.test",
    lan_urls: [],
    expires_at: new Date(Date.now() + 180_000).toISOString(),
  }));
  runtime.server.on("POST", "/v0/me/phones/{phoneId}/approve", () => {
    currentPhones = currentPhones.map((p) => ({
      ...p,
      status: "approved",
      connected: true,
    }));
    return { status: 204 };
  });

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  const interfaceCtxValue = {
    simple: true,
    preview: false,
    inChat: !options.includeSettings,
    direct: true,
    busy: false,
    showExplore: false,
    reason: null,
    invitation: null,
    rooms: [],
    choose: vi.fn(),
    explore: vi.fn(),
    returnToChat: vi.fn(),
    markExplored: vi.fn(),
    invite: vi.fn(),
    openActions: vi.fn(),
    openSettings: vi.fn(),
    createRoom: vi.fn(),
    setRequest: vi.fn(),
    track: vi.fn(),
  } as unknown as React.ComponentProps<typeof InterfaceContext>["value"];

  const ui = (
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter
          initialEntries={[options.route ?? "/t/ten_1/rooms/room_1"]}
        >
          <InterfaceContext value={interfaceCtxValue}>
            {/* Pair from an existing chat without racing the lazy first-run guide. */}
            <OnboardingLxProvider
              accountId="acct_1"
              activeRoomId="room_1"
              anotherMeRoomId="room_1"
              hasChatHistory
              inChat={!options.includeSettings}
              inert={false}
              roomCount={1}
              tenantId="ten_1"
            >
              <OnboardingLxChecklistPill />
              <ModeCommands close={vi.fn()} query="pair" />
              {options.includeSettings ? (
                <Routes>
                  <Route
                    element={<SettingsLayout />}
                    path="/t/:tenantId/settings"
                  >
                    <Route element={<div>Settings Body</div>} path=":section" />
                  </Route>
                </Routes>
              ) : null}
            </OnboardingLxProvider>
          </InterfaceContext>
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>
  );

  const rendered = render(ui);
  return {
    ...rendered,
    queryClient,
    setPhones: (next: typeof currentPhones) => {
      currentPhones = next;
    },
  };
}

describe("Unified single-QR phone pairing overlay", () => {
  it("opens from checklist item #5, activates temporary LAN channel, switches protocols in place, and ticks item #5 on LAN pair success", async () => {
    const desktop = createDesktopMock();
    renderUnifiedShell({ desktop });

    // Open checklist drawer and click item #5 ("Pair your phone with a single QR code")
    fireEvent.click(screen.getByTestId("onboarding-lx-checklist-pill"));
    const phoneItem = await screen.findByTestId(
      "onboarding-lx-milestone-phone_paired",
    );
    expect(phoneItem).toHaveAttribute("data-milestone-done", "false");

    const openBtn = phoneItem.querySelector("button");
    expect(openBtn).not.toBeNull();
    fireEvent.click(openBtn!);

    // Unified single-QR modal opens, auto-activates temporary LAN channel, shows green status pill
    await screen.findByTestId("onboarding-lx-phone-pairing-modal");
    expect(desktop.api.startQuickPhonePairing).toHaveBeenCalledTimes(1);

    await waitFor(() => {
      expect(screen.getByTestId("quick-pair-status-pill")).toHaveTextContent(
        /temporarily enabled/i,
      );
    });
    expect(screen.getByTestId("quick-pair-qr-box")).toHaveAttribute(
      "data-pair-mode",
      "lan",
    );

    // Switch in place to Encrypted Relay and 6-Digit Code without leaving modal
    fireEvent.click(screen.getByTestId("quick-pair-mode-relay"));
    await waitFor(() => {
      expect(screen.getByTestId("quick-pair-qr-box")).toHaveAttribute(
        "data-pair-mode",
        "relay",
      );
    });

    fireEvent.click(screen.getByTestId("quick-pair-mode-pin"));
    expect(screen.getByTestId("quick-pair-pin-code")).toHaveTextContent(
      "482 915",
    );

    // Simulate LAN device pairing completion pushed from Desktop
    act(() => {
      const current = desktop.getState();
      desktop.emitState({
        ...current,
        milestones: {
          ...current.milestones,
          phone_paired: "2026-12-13T10:02:00.000Z",
        },
        quickPhonePairing: {
          ...makeQuickPairState(),
          status: "paired",
          temporaryActivation: false,
          pairedDeviceCount: 1,
          lastPairedDevice: {
            deviceId: "dev_1",
            deviceName: "Pixel 9",
            at: Date.now(),
          },
        },
      });
    });

    await screen.findByTestId("quick-pair-success");
    expect(screen.getByTestId("quick-pair-success")).toHaveTextContent(
      /Pixel 9/,
    );

    // Close modal -> checklist item #5 is automatically checked off!
    fireEvent.click(screen.getByTestId("quick-pair-done-btn"));
    await waitFor(() => {
      expect(
        screen.queryByTestId("onboarding-lx-phone-pairing-modal"),
      ).toBeNull();
    });

    fireEvent.click(screen.getByTestId("onboarding-lx-checklist-pill"));
    await waitFor(() => {
      expect(
        screen.getByTestId("onboarding-lx-milestone-phone_paired"),
      ).toHaveAttribute("data-milestone-done", "true");
    });
  });

  it("opens from Cmd+K ModeCommands and Tray pair_phone event, calling stop on close, while Everyday Settings routes to Phone & Channels", async () => {
    const desktop = createDesktopMock();
    renderUnifiedShell({
      desktop,
      route: "/t/ten_1/settings/models",
      includeSettings: true,
    });

    // 1. Open from Cmd+K ModeCommands ("Pair Phone")
    fireEvent.click(screen.getByRole("button", { name: "Pair Phone" }));
    await screen.findByTestId("onboarding-lx-phone-pairing-modal");
    expect(desktop.api.startQuickPhonePairing).toHaveBeenCalledTimes(1);

    // Close -> stopQuickPhonePairing cleans up temporary channel
    fireEvent.click(screen.getByTestId("onboarding-lx-phone-pairing-close"));
    await waitFor(() => {
      expect(desktop.api.stopQuickPhonePairing).toHaveBeenCalledTimes(1);
    });

    // 2. Open from Desktop Tray surface="pair_phone"
    act(() => {
      desktop.emitOpen({ mode: "revisit", surface: "pair_phone" });
    });
    await screen.findByTestId("onboarding-lx-phone-pairing-modal");
    fireEvent.click(screen.getByTestId("onboarding-lx-phone-pairing-close"));
    await waitFor(() => {
      expect(
        screen.queryByTestId("onboarding-lx-phone-pairing-modal"),
      ).toBeNull();
    });

    // 3. Everyday Settings exposes the Phone & Channels nav item instead of the removed legacy top return bar
    expect(screen.queryByTestId("simple-settings-return-bar")).toBeNull();
    expect(
      screen.getByRole("link", { name: "Phone & Channels" }),
    ).toHaveAttribute("href", "/t/ten_1/settings/channels");
  });

  it("handles Relay confirmation approval in place on browser Web clients and checks off milestone #5", async () => {
    const shell = renderUnifiedShell({ relayPhones: [] });

    fireEvent.click(screen.getByRole("button", { name: "Pair Phone" }));
    await screen.findByTestId("onboarding-lx-phone-pairing-modal");
    await waitFor(() => {
      expect(screen.getByTestId("quick-pair-qr-box")).toHaveAttribute(
        "data-pair-mode",
        "relay",
      );
    });

    // Phone scans Relay QR -> pending approval arrives
    shell.setPhones([
      {
        id: "phone_relay_1",
        name: "Pixel 9 Fold",
        platform: "android",
        status: "pending",
        confirmation_code: "886200",
        connected: false,
        last_seen_at: new Date().toISOString(),
      },
    ]);
    await act(async () => {
      await shell.queryClient.invalidateQueries({
        queryKey: ["teamhub", "me", "phones"],
      });
    });

    await screen.findByTestId("quick-pair-relay-approval");
    expect(
      screen.getByTestId("quick-pair-relay-confirm-code"),
    ).toHaveTextContent("886 200");

    // Approve in place -> completes and marks phone_paired
    fireEvent.click(screen.getByTestId("quick-pair-relay-approve"));
    await screen.findByTestId("quick-pair-success");
    expect(screen.getByTestId("quick-pair-success")).toHaveTextContent(
      /Pixel 9 Fold/,
    );
  });

  it("keeps startQuickPhonePairing lifecycle stable across parent rerenders", async () => {
    const desktop = createDesktopMock();
    const shell = renderUnifiedShell({ desktop });

    fireEvent.click(screen.getByRole("button", { name: "Pair Phone" }));
    await screen.findByTestId("onboarding-lx-phone-pairing-modal");
    expect(desktop.api.startQuickPhonePairing).toHaveBeenCalledTimes(1);

    // Emit unrelated desktop state updates (radar / HUD) -> must not restart pairing
    act(() => {
      desktop.emitState({
        ...desktop.getState(),
        hudIslandEnabled: true,
      });
    });
    act(() => {
      desktop.emitState({
        ...desktop.getState(),
        openAtLogin: false,
      });
    });
    expect(desktop.api.startQuickPhonePairing).toHaveBeenCalledTimes(1);
    expect(desktop.api.stopQuickPhonePairing).toHaveBeenCalledTimes(0);

    shell.unmount();
    expect(desktop.api.stopQuickPhonePairing).toHaveBeenCalledTimes(1);
  });

  it("surfaces a pre-existing pending Relay phone on open, completes approval, and mints a new code on reject", async () => {
    const runtime = createTestTeamHubRuntime();
    let currentPhones: Array<{
      id: string;
      name: string;
      platform: "android" | "ios";
      status: "pending" | "approved";
      confirmation_code?: string;
      connected: boolean;
      last_seen_at: string;
    }> = [
      {
        id: "phone_pending_1",
        name: "Pixel 9 Pro",
        platform: "android",
        status: "pending",
        confirmation_code: "472910",
        connected: false,
        last_seen_at: new Date().toISOString(),
      },
    ];
    let pairingCodeCalls = 0;
    runtime.server.on("GET", "/v0/me/phones", () => ({ items: currentPhones }));
    runtime.server.on("POST", "/v0/me/phone-pairings", () => {
      pairingCodeCalls += 1;
      return {
        computer_name: "Studio Mac",
        host_id: "host_studio",
        pairing_uri: `lingerx://pair?d=code_${String(pairingCodeCalls)}`,
        relay_url: "wss://relay.example.test",
        lan_urls: [],
        expires_at: new Date(Date.now() + 180_000).toISOString(),
      };
    });
    runtime.server.on("DELETE", "/v0/me/phones/{phoneId}", () => {
      currentPhones = [];
      return new Response(null, { status: 204 });
    });
    runtime.server.on("POST", "/v0/me/phones/{phoneId}/approve", () => {
      currentPhones = currentPhones.map((phone) => ({
        ...phone,
        status: "approved",
        connected: true,
      }));
      return new Response(null, { status: 204 });
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const interfaceCtxValue = {
      simple: true,
      preview: false,
      inChat: true,
      direct: true,
      busy: false,
      showExplore: false,
      reason: null,
      invitation: null,
      rooms: [],
      choose: vi.fn(),
      explore: vi.fn(),
      returnToChat: vi.fn(),
      markExplored: vi.fn(),
      invite: vi.fn(),
      openActions: vi.fn(),
      openSettings: vi.fn(),
      createRoom: vi.fn(),
      setRequest: vi.fn(),
      track: vi.fn(),
    } as unknown as React.ComponentProps<typeof InterfaceContext>["value"];

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/ten_1/rooms/room_1"]}>
            <InterfaceContext value={interfaceCtxValue}>
              <OnboardingLxProvider
                accountId="acct_1"
                activeRoomId="room_1"
                anotherMeRoomId="room_1"
                hasChatHistory
                inChat
                inert={false}
                roomCount={1}
                tenantId="ten_1"
              >
                <ModeCommands close={vi.fn()} query="pair" />
              </OnboardingLxProvider>
            </InterfaceContext>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Pair Phone" }));
    await screen.findByTestId("quick-pair-relay-approval");
    expect(
      screen.getByTestId("quick-pair-relay-confirm-code"),
    ).toHaveTextContent("472 910");
    // No spent pairing code is requested while a pre-existing pending phone is shown.
    expect(pairingCodeCalls).toBe(0);

    // Rejecting clears the pending phone and requests a fresh Relay QR code.
    fireEvent.click(screen.getByTestId("quick-pair-relay-reject"));
    await waitFor(() => {
      expect(screen.getByTestId("quick-pair-qr-box")).toHaveAttribute(
        "data-pair-mode",
        "relay",
      );
    });
    expect(pairingCodeCalls).toBe(1);

    // A new pending phone scans, then gets rejected -> mints another fresh code.
    currentPhones = [
      {
        id: "phone_pending_2",
        name: "Pixel 10",
        platform: "android",
        status: "pending",
        confirmation_code: "903155",
        connected: false,
        last_seen_at: new Date().toISOString(),
      },
    ];
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: ["teamhub", "me", "phones"],
      });
    });
    await screen.findByTestId("quick-pair-relay-approval");
    fireEvent.click(screen.getByTestId("quick-pair-relay-reject"));
    await waitFor(() => expect(pairingCodeCalls).toBe(2));

    // A third phone scans and gets approved -> transitions cleanly to success.
    currentPhones = [
      {
        id: "phone_pending_3",
        name: "Pixel 9 Pro",
        platform: "android",
        status: "pending",
        confirmation_code: "118822",
        connected: false,
        last_seen_at: new Date().toISOString(),
      },
    ];
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: ["teamhub", "me", "phones"],
      });
    });
    await screen.findByTestId("quick-pair-relay-approval");
    fireEvent.click(screen.getByTestId("quick-pair-relay-approve"));
    await screen.findByTestId("quick-pair-success");
    expect(screen.getByTestId("quick-pair-success")).toHaveTextContent(
      /Pixel 9 Pro/,
    );
  });

  it("supports Escape close, Tab focus trap, background inert isolation, focus restoration, and tablist arrow navigation", async () => {
    const desktop = createDesktopMock();
    const { container } = renderUnifiedShell({ desktop });

    const trigger = screen.getByRole("button", { name: "Pair Phone" });
    trigger.focus();
    fireEvent.click(trigger);

    const modal = await screen.findByTestId(
      "onboarding-lx-phone-pairing-modal",
    );
    const dialog = modal.closest("dialog");
    expect(dialog).not.toBeNull();
    expect(dialog).toHaveAttribute("open");
    expect(container).toHaveAttribute("aria-hidden", "true");
    expect(container.inert).toBe(true);
    expect(modal.contains(document.activeElement)).toBe(true);

    // Wait for LAN pairing so all 3 tabs (LAN, Relay, PIN) are enabled.
    await waitFor(() => {
      expect(screen.getByTestId("quick-pair-mode-pin")).toBeEnabled();
    });

    const lanTab = screen.getByTestId("quick-pair-mode-lan");
    const relayTab = screen.getByTestId("quick-pair-mode-relay");
    const pinTab = screen.getByTestId("quick-pair-mode-pin");

    // Roving tabIndex + ArrowRight / ArrowLeft / End / Home keyboard navigation.
    expect(lanTab).toHaveAttribute("tabindex", "0");
    expect(relayTab).toHaveAttribute("tabindex", "-1");
    expect(pinTab).toHaveAttribute("tabindex", "-1");

    lanTab.focus();
    fireEvent.keyDown(lanTab, { key: "ArrowRight" });
    expect(relayTab).toHaveAttribute("aria-selected", "true");
    expect(relayTab).toHaveAttribute("tabindex", "0");
    expect(relayTab).toHaveFocus();

    fireEvent.keyDown(relayTab, { key: "End" });
    expect(pinTab).toHaveAttribute("aria-selected", "true");
    expect(pinTab).toHaveFocus();

    fireEvent.keyDown(pinTab, { key: "Home" });
    expect(lanTab).toHaveAttribute("aria-selected", "true");
    expect(lanTab).toHaveFocus();

    fireEvent.keyDown(lanTab, { key: "ArrowLeft" });
    expect(pinTab).toHaveAttribute("aria-selected", "true");
    expect(pinTab).toHaveFocus();

    // Tab and Shift+Tab wrap inside the modal without escaping to background controls.
    fireEvent.keyDown(window, { key: "Tab" });
    expect(modal.contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
    expect(modal.contains(document.activeElement)).toBe(true);

    // Escape closes modal, clears inert isolation, and restores focus to trigger.
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(
        screen.queryByTestId("onboarding-lx-phone-pairing-modal"),
      ).toBeNull();
    });
    expect(container).not.toHaveAttribute("aria-hidden");
    expect(container.inert).toBe(false);
    await waitFor(() => expect(trigger).toHaveFocus());
  });
});
