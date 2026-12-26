import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LiveStudioPage } from "@/features/live-studio/live-studio-page";
import type { LiveStudioSnapshotResponse } from "@/features/live-studio/types";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { AgentTowerView } from "./agent-tower-view";
import {
  AGENT_TOWER_SCALE_KEY,
  AGENT_TOWER_THEME_KEY,
  AGENT_TOWER_VIEW_MODE_KEY,
  clearAgentTowerPreferences,
  readAgentTowerViewMode,
  writeAgentTowerViewMode,
} from "./preferences";
import { containsDeveloperJargon } from "./tower-data-adapter";

// Mock StageController so jsdom integration tests can inspect HUD, badges,
// quick cards, B1 cards, approval drawer wiring, and voice attributes cleanly.
const mockStageCallbacks: {
  onBadgesChange?: (
    badges: readonly {
      actorId: string;
      floorId: string;
      x: number;
      y: number;
      visible: boolean;
      dimmed: boolean;
    }[],
  ) => void;
  onSelect?: (sel: unknown) => void;
} = {};

let throwOnStageConstruct = false;

vi.mock("./stage-controller", () => {
  return {
    isWebGL2Available: vi.fn(() => true),
    AgentTowerStageController: class MockStageController {
      constructor(
        _container: HTMLElement,
        callbacks: {
          onBadgesChange: typeof mockStageCallbacks.onBadgesChange;
          onSelect: typeof mockStageCallbacks.onSelect;
        },
      ) {
        if (throwOnStageConstruct) {
          throw new Error("Simulated WebGLRenderer context error");
        }
        mockStageCallbacks.onBadgesChange = callbacks.onBadgesChange;
        mockStageCallbacks.onSelect = callbacks.onSelect;
      }
      updateScene(input: {
        viewModel: { agents: readonly { actorId: string }[] };
      }) {
        mockStageCallbacks.onBadgesChange?.(
          input.viewModel.agents.map((a, idx) => ({
            actorId: a.actorId,
            floorId: "2F",
            x: 120 + idx * 140,
            y: 160,
            visible: true,
            dimmed: false,
          })),
        );
      }
      setSelection() {}
      setFocusFloor() {}
      resetCamera() {}
      dispose() {}
    },
  };
});

function makeSnapshot(withAgents = true): LiveStudioSnapshotResponse {
  return {
    agents: withAgents
      ? [
          {
            actor_id: "actor-nova",
            avatar_key: "figure:pelican:3D618B",
            compacting: false,
            context_occupancy_pct: 62,
            context_window: 200000,
            decision_id: "dec-1",
            display_name: "Nova",
            error_streak: 0,
            role: "Coordinator",
            room_id: "room-design",
            state: "needs_you",
            activity_label: "Running git worktree check for repo",
            updated_at: "2026-12-26T00:00:00Z",
          },
          {
            actor_id: "actor-milo",
            avatar_key: "figure:band_04:698470",
            compacting: false,
            display_name: "Milo",
            error_streak: 0,
            role: "Builder",
            room_id: "room-design",
            state: "working",
            activity_label: "Polishing warm studio lighting",
            updated_at: "2026-12-26T00:00:00Z",
          },
        ]
      : [],
    generated_at: "2026-12-26T00:00:00Z",
    handoff_edges: [],
    studio_lighting: "day",
  };
}

function makeInterfaceContextValue(simple: boolean) {
  return {
    simple,
    mode: simple ? ("simple" as const) : ("expert" as const),
    ComposerTools: () => null,
    rooms: [],
    pending: 0,
    busy: false,
    openSearch: () => undefined,
    openActions: () => undefined,
    openSettings: () => undefined,
    createRoom: () => undefined,
    direct: false,
    inChat: false,
    setMode: () => undefined,
    invitation: null,
    dismissInvitation: () => undefined,
    recordAction: () => undefined,
  } as unknown as React.ContextType<typeof InterfaceContext>;
}

describe("AgentTowerView and LiveStudioPage integration", () => {
  beforeEach(() => {
    throwOnStageConstruct = false;
    clearAgentTowerPreferences();
    localStorage.clear();
  });

  afterEach(() => {
    throwOnStageConstruct = false;
    clearAgentTowerPreferences();
  });

  it("renders a graceful WebGL2 fallback with one-click switch back to 2D Cards", () => {
    const onSwitchTo2d = vi.fn();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <AgentTowerView
            onOpenApprovalDrawer={vi.fn()}
            onSwitchTo2d={onSwitchTo2d}
            reducedMotion={false}
            selectedActorId={null}
            snapshot={makeSnapshot(true)}
            tenantId="tenant-1"
            visible={true}
            webglSupportedOverride={false}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(
      screen.getByTestId("agent-tower-webgl-fallback"),
    ).toBeInTheDocument();
    expect(
      containsDeveloperJargon(
        screen.getByTestId("agent-tower-webgl-fallback").textContent,
      ),
    ).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Switch to 2D Cards" }));
    expect(onSwitchTo2d).toHaveBeenCalledTimes(1);
  });

  it("catches WebGLRenderer runtime constructor errors cleanly and renders the fallback", async () => {
    throwOnStageConstruct = true;
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <AgentTowerView
            onOpenApprovalDrawer={vi.fn()}
            onSwitchTo2d={vi.fn()}
            reducedMotion={false}
            selectedActorId={null}
            snapshot={makeSnapshot(true)}
            tenantId="tenant-1"
            visible={true}
            webglSupportedOverride={true}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByTestId("agent-tower-webgl-fallback"),
    ).toBeInTheDocument();
  });

  it("closes active floating cards with Escape, hides cameraHint while open, and cycles themes on mobile", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <AgentTowerView
            onOpenApprovalDrawer={vi.fn()}
            onSwitchTo2d={vi.fn()}
            reducedMotion={false}
            selectedActorId={null}
            snapshot={makeSnapshot(true)}
            tenantId="tenant-1"
            visible={true}
            webglSupportedOverride={true}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(screen.getByTestId("agent-tower-camera-hint")).toBeInTheDocument();

    // Mobile theme cycle button rotates Warm Brick -> Sunlit Oak -> Midnight
    const mobileThemeBtn = screen.getByTestId("agent-tower-theme-mobile-cycle");
    expect(screen.getByTestId("agent-tower-stage")).toHaveAttribute(
      "data-theme-arch",
      "loft",
    );
    fireEvent.click(mobileThemeBtn);
    expect(screen.getByTestId("agent-tower-stage")).toHaveAttribute(
      "data-theme-arch",
      "oak",
    );
    fireEvent.click(mobileThemeBtn);
    expect(screen.getByTestId("agent-tower-stage")).toHaveAttribute(
      "data-theme-arch",
      "midnight",
    );

    // Opening a floating card hides cameraHint; defaultPrevented Escape is ignored;
    // unprevented Escape dismisses the card
    fireEvent.click(screen.getByTestId("agent-tower-zone-conference"));
    expect(
      await screen.findByTestId("agent-tower-conference-card"),
    ).toBeInTheDocument();
    expect(
      screen.queryByTestId("agent-tower-camera-hint"),
    ).not.toBeInTheDocument();

    const preventedEscape = new KeyboardEvent("keydown", {
      key: "Escape",
      cancelable: true,
    });
    preventedEscape.preventDefault();
    window.dispatchEvent(preventedEscape);
    expect(
      screen.getByTestId("agent-tower-conference-card"),
    ).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(
        screen.queryByTestId("agent-tower-conference-card"),
      ).not.toBeInTheDocument();
    });
    expect(screen.getByTestId("agent-tower-camera-hint")).toBeInTheDocument();

    // Elevator strip buttons carry shrink-0 so tall towers never squash button heights
    expect(screen.getByTestId("agent-tower-floor-ALL")).toHaveClass("shrink-0");
    expect(screen.getByTestId("agent-tower-floor-2F")).toHaveClass("shrink-0");
  });

  it("persists 3D/2D view mode across LiveStudioPage switches and opens StudioApprovalDrawer in place", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/studio/snapshot", () =>
        makeSnapshot(true),
      )
      .on("GET", "/v0/tenants/{tenantId}/studio/timelapse", () => ({
        events: [],
        generated_at: "2026-12-26T00:00:00Z",
        summary: {
          active_duration_sec: 0,
          completed_work_items: 0,
          local_savings_usd: 0,
          look_around_sweeps: 0,
          merged_prs: 0,
          quota_waits: 0,
          tokens_processed: 0,
        },
      }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={[`/t/${tenantId}/studio`]}>
            <Routes>
              <Route element={<LiveStudioPage />} path="/t/:tenantId/studio" />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await screen.findByTestId("live-studio-view-toggle");
    expect(readAgentTowerViewMode("2d")).toBe("2d");

    // Switch to 3D Tower and confirm localStorage persistence
    fireEvent.click(screen.getByTestId("live-studio-view-3d"));
    expect(localStorage.getItem(AGENT_TOWER_VIEW_MODE_KEY)).toBe("3d");

    await screen.findByTestId("agent-tower-stage");
    const novaBadge = await screen.findByTestId("agent-tower-badge-actor-nova");
    fireEvent.click(novaBadge);

    const card = await screen.findByTestId("agent-tower-quick-card");
    expect(card).toHaveTextContent("Nova");

    // Voice accessibility: close button carries data-voice-close="" and read-only controls omit data-voice-risk="never"
    const closeBtn = card.querySelector("[data-voice-close]");
    expect(closeBtn).not.toBeNull();
    expect(
      screen.getByTestId("live-studio-view-3d").getAttribute("data-voice-risk"),
    ).toBeNull();
    expect(
      screen
        .getByTestId("agent-tower-floor-ALL")
        .getAttribute("data-voice-risk"),
    ).toBeNull();

    // Clicking Handle now opens the existing StudioApprovalDrawer in place
    fireEvent.click(screen.getByTestId("agent-tower-handle-now-cta"));
    await screen.findByTestId("live-studio-approval-drawer");

    // Clear preferences wipes all 3 keys cleanly
    writeAgentTowerViewMode("3d");
    localStorage.setItem(AGENT_TOWER_THEME_KEY, "midnight");
    localStorage.setItem(AGENT_TOWER_SCALE_KEY, "tower");
    clearAgentTowerPreferences();
    expect(localStorage.getItem(AGENT_TOWER_VIEW_MODE_KEY)).toBeNull();
    expect(localStorage.getItem(AGENT_TOWER_THEME_KEY)).toBeNull();
    expect(localStorage.getItem(AGENT_TOWER_SCALE_KEY)).toBeNull();
  });

  it("isolates Everyday Mode B1 Energy Room copy from Engineering Mode Compute telemetry", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    // 1. Everyday Mode
    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <InterfaceContext.Provider value={makeInterfaceContextValue(true)}>
          <MemoryRouter>
            <AgentTowerView
              onOpenApprovalDrawer={vi.fn()}
              onSwitchTo2d={vi.fn()}
              reducedMotion={false}
              selectedActorId={null}
              snapshot={makeSnapshot(true)}
              tenantId="tenant-1"
              visible={true}
              webglSupportedOverride={true}
            />
          </MemoryRouter>
        </InterfaceContext.Provider>
      </QueryClientProvider>,
    );

    // Switch to Tower so B1 is shown
    fireEvent.click(screen.getByTestId("agent-tower-scale-tower"));
    fireEvent.click(screen.getByTestId("agent-tower-zone-basement"));
    const everydayCard = await screen.findByTestId("agent-tower-basement-card");
    expect(everydayCard).toHaveAttribute("data-mode", "everyday");
    expect(everydayCard).toHaveTextContent("B1 Energy Room");
    expect(containsDeveloperJargon(everydayCard.textContent)).toBe(false);

    // Clicking Nova in Everyday Mode also strips jargon from her activity label
    fireEvent.click(await screen.findByTestId("agent-tower-badge-actor-nova"));
    const everydayAgentCard = await screen.findByTestId(
      "agent-tower-quick-card",
    );
    expect(containsDeveloperJargon(everydayAgentCard.textContent)).toBe(false);
    expect(
      screen.queryByTestId("agent-tower-engineering-meta"),
    ).not.toBeInTheDocument();

    unmount();

    // 2. Engineering Mode
    render(
      <QueryClientProvider client={queryClient}>
        <InterfaceContext.Provider value={makeInterfaceContextValue(false)}>
          <MemoryRouter>
            <AgentTowerView
              onOpenApprovalDrawer={vi.fn()}
              onSwitchTo2d={vi.fn()}
              reducedMotion={false}
              selectedActorId={null}
              snapshot={makeSnapshot(true)}
              tenantId="tenant-1"
              visible={true}
              webglSupportedOverride={true}
            />
          </MemoryRouter>
        </InterfaceContext.Provider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByTestId("agent-tower-zone-basement"));
    const engCard = await screen.findByTestId("agent-tower-basement-card");
    expect(engCard).toHaveAttribute("data-mode", "engineering");
    expect(engCard).toHaveTextContent("B1 Compute Room");
    expect(engCard).toHaveTextContent("KV Cache");
    expect(
      screen.getByTestId("agent-tower-open-system-monitor"),
    ).toBeInTheDocument();
  });

  it("displays the inviting sample Loft diorama and empty guidance strip when 0 agents exist", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <AgentTowerView
            onOpenApprovalDrawer={vi.fn()}
            onSwitchTo2d={vi.fn()}
            reducedMotion={false}
            selectedActorId={null}
            snapshot={makeSnapshot(false)}
            tenantId="tenant-1"
            visible={true}
            webglSupportedOverride={true}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("agent-tower-stage")).toBeInTheDocument();
    });
    expect(screen.getByTestId("agent-tower-stage")).toHaveAttribute(
      "data-scale",
      "loft",
    );
    expect(
      screen.getByTestId("agent-tower-empty-guidance"),
    ).toBeInTheDocument();
  });
  it("clears stale selections when the last actor or the basement disappears", () => {
    const client = new QueryClient();
    const scene = (full: boolean) => (
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <AgentTowerView
            onOpenApprovalDrawer={vi.fn()}
            onSwitchTo2d={vi.fn()}
            reducedMotion
            selectedActorId={null}
            snapshot={makeSnapshot(full)}
            tenantId="tenant-1"
            visible
            webglSupportedOverride
          />
        </MemoryRouter>
      </QueryClientProvider>
    );
    const view = render(scene(true));
    fireEvent.click(screen.getByTestId("agent-tower-badge-actor-nova"));
    expect(screen.getByTestId("agent-tower-quick-card")).toBeVisible();
    view.rerender(scene(false));
    expect(screen.getByTestId("agent-tower-empty-guidance")).toBeVisible();
    view.rerender(scene(true));
    expect(screen.queryByTestId("agent-tower-quick-card")).toBeNull();
    fireEvent.click(screen.getByTestId("agent-tower-scale-tower"));
    fireEvent.click(screen.getByTestId("agent-tower-zone-basement"));
    expect(screen.getByTestId("agent-tower-basement-card")).toBeVisible();
    fireEvent.click(screen.getByTestId("agent-tower-scale-loft"));
    expect(screen.queryByTestId("agent-tower-basement-card")).toBeNull();
  });
});
