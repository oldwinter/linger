import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { StrictMode } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { describe, expect, it, vi } from "vitest";

import { registerAirgapCloudBlockedCard } from "@/features/rooms/runtime-status/airgap-blocked-slot";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { RuntimeFailureDiagnosticsDetails } from "@/features/rooms/runtime-status/failure-diagnostics-card";
import { label as networkActivityLabel } from "@/features/system-monitor/network-activity-shared";
import { networkMessages } from "@/features/system-monitor/network-activity.messages";

import { AirgapCapsule } from "./airgap-capsule";
import {
  AIRGAP_CLOUD_MODEL_BLOCKED_CODE,
  AirgapCloudBlockedCard,
  isAirgapCloudModelBlockedFailure,
} from "./airgap-cloud-blocked-card";
import {
  AirgapProvider,
  type AirgapEnforcementSnapshot,
  type AirgapRuntimeState,
} from "./airgap-context";

function renderWithAirgap(
  ui: React.ReactElement,
  initialState: Partial<AirgapRuntimeState>,
) {
  return render(
    <MemoryRouter>
      <AirgapProvider initialState={initialState}>{ui}</AirgapProvider>
    </MemoryRouter>,
  );
}

describe("Air-Gapped Mode Web UI", () => {
  it("renders capsule, blocked count, honest boundary, unreachable warning, and toggles cleanly", async () => {
    const setEnabled = vi.fn(async () => {});
    renderWithAirgap(<AirgapCapsule tenantId="tenant_1" />, {
      available: true,
      enabled: true,
      blockedCount: 4,
      enforcement: {
        desktop: "active",
        daemon: "unreachable",
        teamhub: "active",
        nodeServices: "active",
      },
      setEnabled,
    });

    const trigger = screen.getByTestId("airgap-capsule-trigger");
    expect(trigger).toHaveAttribute("data-airgap-active", "true");
    expect(trigger.textContent).toContain("4 blocked");

    fireEvent.click(trigger);

    expect(await screen.findByTestId("airgap-popover")).toBeInTheDocument();
    expect(
      screen.getByTestId("airgap-unreachable-warning"),
    ).toBeInTheDocument();
    expect(screen.getByTestId("airgap-honest-boundary")).toBeInTheDocument();
    expect(screen.getByText(/Not an OS kernel firewall/i)).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("airgap-popover-toggle"));
    expect(setEnabled).toHaveBeenCalledWith(false, "topbar");
  });

  it("matches only structured AIRGAP_CLOUD_MODEL_BLOCKED failure markers and renders recovery card", () => {
    expect(
      isAirgapCloudModelBlockedFailure({
        code: AIRGAP_CLOUD_MODEL_BLOCKED_CODE,
      }),
    ).toBe(true);
    expect(
      isAirgapCloudModelBlockedFailure({
        providerCode: "airgap_cloud_model_blocked",
      }),
    ).toBe(true);
    expect(
      isAirgapCloudModelBlockedFailure({
        code: "network_error",
        detail: "normal network timeout",
      }),
    ).toBe(false);

    const onSwitchLocalModel = vi.fn();
    renderWithAirgap(
      <AirgapCloudBlockedCard
        onSwitchLocalModel={onSwitchLocalModel}
        tenantId="tenant_1"
      />,
      { available: true, enabled: true },
    );

    expect(screen.getByTestId("airgap-cloud-blocked-card")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("airgap-switch-local-model"));
    expect(onSwitchLocalModel).toHaveBeenCalledTimes(1);
  });

  it("renders AirgapCloudBlockedCard inside RuntimeFailureDiagnosticsDetails for snake_case airgap_cloud_model_blocked (P0-7)", async () => {
    registerAirgapCloudBlockedCard(AirgapCloudBlockedCard);
    expect(
      isAirgapCloudModelBlockedFailure({
        detail: "provider refused: airgap_cloud_model_blocked",
      }),
    ).toBe(true);

    render(
      <MemoryRouter initialEntries={["/t/tenant_1/rooms/r1/chat"]}>
        <AirgapProvider initialState={{ available: true, enabled: true }}>
          <Routes>
            <Route
              element={
                <RuntimeFailureDiagnosticsDetails
                  failure={{
                    code: "airgap_cloud_model_blocked",
                    runtime_type: "pi",
                  }}
                />
              }
              path="/t/:tenantId/rooms/:roomId/chat"
            />
          </Routes>
        </AirgapProvider>
      </MemoryRouter>,
    );

    expect(
      await screen.findByTestId("airgap-cloud-blocked-card"),
    ).toBeInTheDocument();
  });

  it("omits desktop and daemon pills when unmanaged in browser-only mode (P0-8)", async () => {
    renderWithAirgap(<AirgapCapsule tenantId="tenant_1" />, {
      available: true,
      enabled: true,
      blockedCount: 1,
      enforcement: {
        teamhub: "active",
        nodeServices: "active",
      },
    });

    fireEvent.click(screen.getByTestId("airgap-capsule-trigger"));
    expect(await screen.findByTestId("airgap-popover")).toBeInTheDocument();
    expect(screen.queryByText("Desktop Shell")).not.toBeInTheDocument();
    expect(screen.queryByText("Local Daemon")).not.toBeInTheDocument();
    expect(screen.getByText("TeamHub")).toBeInTheDocument();
    expect(screen.getByText("Node Services")).toBeInTheDocument();
  });

  it("maps every Air-Gap source and kind to readable network activity labels (P2-1)", () => {
    const keys = [
      "browser",
      "mcp",
      "channel",
      "preview",
      "updater",
      "relay",
      "garden",
      "url_preview",
      "model_download",
      "app_update",
      "pinned_card",
      "diagnostics",
      "tool",
      "auth",
      "control",
      "data",
      "companion",
      "publish",
    ];
    for (const key of keys) {
      expect(networkActivityLabel(key)).not.toBe(networkMessages.unknown);
    }
  });

  it("shows organization lock badge and disables Air-Gapped toggle when org strict_airgap policy is locked", async () => {
    const setEnabled = vi.fn(async () => {});
    renderWithAirgap(<AirgapCapsule tenantId="tenant_1" />, {
      available: true,
      enabled: true,
      orgPolicyLocked: true,
      blockedCount: 3,
      enforcement: {
        teamhub: "active",
        nodeServices: "active",
      },
      setEnabled,
    });

    const trigger = screen.getByTestId("airgap-capsule-trigger");
    expect(trigger).toHaveAttribute("data-airgap-org-locked", "true");

    fireEvent.click(trigger);

    expect(await screen.findByTestId("airgap-popover")).toBeInTheDocument();
    expect(
      document.querySelector('[data-enterprise-airgap-lock-badge="true"]'),
    ).not.toBeNull();
    const toggleBtn = screen.getByTestId("airgap-popover-toggle");
    expect(toggleBtn).toBeDisabled();
    fireEvent.click(toggleBtn);
    expect(setEnabled).not.toHaveBeenCalled();
  });

  it("renders zero DOM footprint when Air-Gapped Mode is inactive and popover is closed (S1-07)", () => {
    const { container } = renderWithAirgap(
      <AirgapCapsule tenantId="tenant_1" />,
      {
        available: true,
        enabled: false,
        busy: false,
        error: null,
        blockedCount: 0,
        enforcement: {
          desktop: "inactive",
          daemon: "inactive",
          teamhub: "inactive",
          nodeServices: "inactive",
        },
      },
    );

    expect(container.firstChild).toBeNull();
    expect(screen.queryByTestId("airgap-capsule-trigger")).toBeNull();
  });

  it("portals AirgapPopover into document.body with no-drag guards and closes on Escape or outside click", () => {
    renderWithAirgap(
      <div className="overflow-hidden" data-testid="clipping-header">
        <AirgapCapsule tenantId="tenant_1" />
      </div>,
      {
        available: true,
        enabled: true,
        blockedCount: 0,
        enforcement: {
          desktop: "active",
          daemon: "active",
          teamhub: "active",
          nodeServices: "active",
        },
      },
    );

    const header = screen.getByTestId("clipping-header");
    const trigger = screen.getByTestId("airgap-capsule-trigger");
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(trigger).toHaveAttribute("data-desktop-no-drag");

    // Opens synchronously on click and portals outside the clipping ancestor.
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    const popover = screen.getByTestId("airgap-popover");
    expect(popover).toBeInTheDocument();
    expect(popover.parentElement).toBe(document.body);
    expect(header.contains(popover)).toBe(false);
    expect(popover).toHaveAttribute("data-desktop-no-drag");

    // Clicking inside the portaled popover keeps it open.
    fireEvent.mouseDown(popover);
    expect(screen.getByTestId("airgap-popover")).toBeInTheDocument();

    // Pressing Escape closes the popover and restores focus to the trigger.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("airgap-popover")).not.toBeInTheDocument();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(document.activeElement).toBe(trigger);

    // Re-open and verify outside pointerdown closes the popover.
    fireEvent.click(trigger);
    expect(screen.getByTestId("airgap-popover")).toBeInTheDocument();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByTestId("airgap-popover")).not.toBeInTheDocument();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
  });

  it("clamps portaled AirgapPopover coordinates within desktop (1156x820) and narrow (390x844) viewports (#1051)", () => {
    const prevWidth = window.innerWidth;
    const prevHeight = window.innerHeight;
    try {
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        value: 390,
      });
      Object.defineProperty(window, "innerHeight", {
        configurable: true,
        value: 844,
      });

      const { unmount } = renderWithAirgap(
        <AirgapCapsule tenantId="tenant_1" />,
        {
          available: true,
          enabled: true,
          blockedCount: 0,
          enforcement: {
            teamhub: "active",
            nodeServices: "active",
          },
        },
      );

      const trigger = screen.getByTestId("airgap-capsule-trigger");
      vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue({
        bottom: 40,
        height: 28,
        left: 310,
        right: 382,
        top: 12,
        width: 72,
        x: 310,
        y: 12,
        toJSON: () => ({}),
      });

      fireEvent.click(trigger);
      const popover = screen.getByTestId("airgap-popover");
      expect(Number.parseInt(popover.style.left, 10)).toBe(12);
      expect(Number.parseInt(popover.style.top, 10)).toBe(48);
      expect(Number.parseInt(popover.style.maxHeight, 10)).toBe(784);

      fireEvent.pointerDown(document.body);
      expect(screen.queryByTestId("airgap-popover")).not.toBeInTheDocument();
      unmount();

      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        value: 1156,
      });
      Object.defineProperty(window, "innerHeight", {
        configurable: true,
        value: 820,
      });

      renderWithAirgap(<AirgapCapsule tenantId="tenant_1" />, {
        available: true,
        enabled: true,
        blockedCount: 2,
        enforcement: {
          desktop: "active",
          daemon: "active",
          teamhub: "active",
          nodeServices: "active",
        },
      });

      const desktopTrigger = screen.getByTestId("airgap-capsule-trigger");
      vi.spyOn(desktopTrigger, "getBoundingClientRect").mockReturnValue({
        bottom: 36,
        height: 28,
        left: 980,
        right: 1100,
        top: 8,
        width: 120,
        x: 980,
        y: 8,
        toJSON: () => ({}),
      });

      fireEvent.click(desktopTrigger);
      const desktopPopover = screen.getByTestId("airgap-popover");
      expect(Number.parseInt(desktopPopover.style.left, 10)).toBe(680);
      expect(Number.parseInt(desktopPopover.style.top, 10)).toBe(44);
      expect(Number.parseInt(desktopPopover.style.maxHeight, 10)).toBe(764);
    } finally {
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        value: prevWidth,
      });
      Object.defineProperty(window, "innerHeight", {
        configurable: true,
        value: prevHeight,
      });
    }
  });

  it("hides the Engineering-only network activity link and collapses technical details in Everyday Mode", async () => {
    const everydayValue = {
      simple: true,
      mode: "simple" as const,
      choose: vi.fn(),
      ComposerTools: () => null,
      rooms: [],
      pending: 0,
      busy: false,
      openSearch: vi.fn(),
      openActions: vi.fn(),
      openSettings: vi.fn(),
      createRoom: vi.fn(),
      direct: false,
      inChat: false,
    } as unknown as NonNullable<React.ContextType<typeof InterfaceContext>>;

    const { unmount } = render(
      <MemoryRouter>
        <InterfaceContext.Provider value={everydayValue}>
          <AirgapProvider
            initialState={{
              available: true,
              enabled: true,
              blockedCount: 0,
              enforcement: {
                desktop: "active",
                daemon: "active",
                teamhub: "active",
                nodeServices: "active",
              },
            }}
          >
            <AirgapCapsule tenantId="tenant_1" />
          </AirgapProvider>
        </InterfaceContext.Provider>
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByTestId("airgap-capsule-trigger"));
    expect(await screen.findByTestId("airgap-popover")).toBeInTheDocument();
    expect(screen.queryByTestId("airgap-open-network-activity")).toBeNull();
    const details = screen.getByTestId<HTMLDetailsElement>(
      "airgap-tech-details",
    );
    expect(details.open).toBe(false);
    unmount();

    renderWithAirgap(<AirgapCapsule tenantId="tenant_1" />, {
      available: true,
      enabled: true,
      blockedCount: 0,
      enforcement: {
        desktop: "active",
        daemon: "active",
        teamhub: "active",
        nodeServices: "active",
      },
    });
    fireEvent.click(screen.getByTestId("airgap-capsule-trigger"));
    expect(await screen.findByTestId("airgap-popover")).toBeInTheDocument();
    expect(
      screen.getByTestId("airgap-open-network-activity"),
    ).toBeInTheDocument();
  });

  it("auto-expands technical details and surfaces a degraded badge under StrictMode when enabled with an inactive process", async () => {
    const everydayValue = {
      simple: true,
      mode: "simple" as const,
      choose: vi.fn(),
      ComposerTools: () => null,
      rooms: [],
      pending: 0,
      busy: false,
      openSearch: vi.fn(),
      openActions: vi.fn(),
      openSettings: vi.fn(),
      createRoom: vi.fn(),
      direct: false,
      inChat: false,
    } as unknown as NonNullable<React.ContextType<typeof InterfaceContext>>;

    render(
      <StrictMode>
        <MemoryRouter>
          <InterfaceContext.Provider value={everydayValue}>
            <AirgapProvider
              initialState={{
                available: true,
                enabled: true,
                blockedCount: 2,
                enforcement: {
                  desktop: "active",
                  daemon: "active",
                  teamhub: "active",
                  nodeServices: "inactive",
                },
              }}
            >
              <AirgapCapsule tenantId="tenant_1" />
            </AirgapProvider>
          </InterfaceContext.Provider>
        </MemoryRouter>
      </StrictMode>,
    );

    fireEvent.click(screen.getByTestId("airgap-capsule-trigger"));
    expect(await screen.findByTestId("airgap-popover")).toBeInTheDocument();

    // Reachable-but-inactive process does not trigger unreachable warning, so
    // technical details must auto-expand to expose the enforcement gap.
    expect(screen.queryByTestId("airgap-unreachable-warning")).toBeNull();
    const details = screen.getByTestId<HTMLDetailsElement>(
      "airgap-tech-details",
    );
    expect(details.open).toBe(true);
    expect(screen.getByTestId("airgap-degraded-badge")).toHaveTextContent(
      "1 process not locked",
    );
    const grid = screen.getByTestId("airgap-enforcement-grid");
    expect(grid).toBeVisible();
    expect(grid).toHaveTextContent("Node Services");
    expect(grid).toHaveTextContent("Normal");

    // User can still collapse details manually without React fighting the toggle.
    details.open = false;
    fireEvent(details, new Event("toggle"));
    expect(details.open).toBe(false);
  });

  it("keeps technical details collapsed by default under StrictMode when all processes are active, then auto-expands on live degradation", async () => {
    let pushState:
      | ((payload: {
          enabled: boolean;
          blockedCount: number;
          enforcement: {
            desktop: "active" | "inactive" | "unreachable";
            daemon: "active" | "inactive" | "unreachable";
            teamhub: "active" | "inactive" | "unreachable";
            nodeServices: "active" | "inactive" | "unreachable";
          };
        }) => void)
      | undefined;

    const initialPayload = {
      enabled: true,
      blockedCount: 5,
      enforcement: {
        desktop: "active" as const,
        daemon: "active" as const,
        teamhub: "active" as const,
        nodeServices: "active" as const,
      },
    };

    const windowWithDesktop = window as Window & {
      lingerDesktop?: {
        airgap?: {
          getState: () => Promise<typeof initialPayload>;
          setEnabled: () => Promise<typeof initialPayload>;
          onState: (cb: NonNullable<typeof pushState>) => () => void;
        };
      };
    };
    const prevLingerDesktop = windowWithDesktop.lingerDesktop;
    windowWithDesktop.lingerDesktop = {
      airgap: {
        getState: vi.fn(async () => initialPayload),
        setEnabled: vi.fn(async () => initialPayload),
        onState: vi.fn((cb) => {
          pushState = cb;
          return () => {
            if (pushState === cb) pushState = undefined;
          };
        }),
      },
    };

    try {
      render(
        <StrictMode>
          <MemoryRouter>
            <AirgapProvider tenantId="tenant_1">
              <AirgapCapsule tenantId="tenant_1" />
            </AirgapProvider>
          </MemoryRouter>
        </StrictMode>,
      );

      const trigger = await screen.findByTestId("airgap-capsule-trigger");
      fireEvent.click(trigger);
      expect(await screen.findByTestId("airgap-popover")).toBeInTheDocument();

      const details = screen.getByTestId<HTMLDetailsElement>(
        "airgap-tech-details",
      );
      expect(details.open).toBe(false);
      expect(screen.queryByTestId("airgap-degraded-badge")).toBeNull();

      // Hot-switch one process from active -> inactive while popover is open.
      await waitFor(() => expect(pushState).toBeDefined());
      act(() => {
        pushState?.({
          enabled: true,
          blockedCount: 5,
          enforcement: {
            desktop: "active",
            daemon: "active",
            teamhub: "active",
            nodeServices: "inactive",
          },
        });
      });

      await waitFor(() => expect(details.open).toBe(true));
      expect(screen.getByTestId("airgap-degraded-badge")).toHaveTextContent(
        "1 process not locked",
      );
      expect(screen.getByTestId("airgap-enforcement-grid")).toBeVisible();
    } finally {
      windowWithDesktop.lingerDesktop = prevLingerDesktop;
    }
  });

  it("normalizes null or partially invalid initialState enforcement in AirgapProvider without throwing", async () => {
    renderWithAirgap(<AirgapCapsule tenantId="tenant_1" />, {
      available: true,
      enabled: true,
      blockedCount: 2,
      enforcement: null as unknown as AirgapEnforcementSnapshot,
    });

    const trigger = screen.getByTestId("airgap-capsule-trigger");
    expect(trigger).toHaveAttribute("data-airgap-active", "true");

    fireEvent.click(trigger);

    expect(await screen.findByTestId("airgap-popover")).toBeInTheDocument();
    expect(
      screen.getByTestId("airgap-unreachable-warning"),
    ).toBeInTheDocument();
    expect(screen.getByText("TeamHub")).toBeInTheDocument();
    expect(screen.getByText("Node Services")).toBeInTheDocument();
  });
});
