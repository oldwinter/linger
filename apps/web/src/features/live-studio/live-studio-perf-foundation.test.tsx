import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { diffStats } from "@/features/rooms/cards/diff-stats";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import {
  StudioStageKeepaliveProvider,
  useStudioStageKeepalive,
  type ParkableTowerStage,
} from "./studio-stage-keepalive";
import { StudioHandoffOverlay } from "./studio-handoff-overlay";
import { StudioMicroOffice } from "./studio-micro-office";
import type { LiveStudioAgentEntry, LiveStudioHandoffEdge } from "./types";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Live Studio Track A foundation (diffStats, keepalive pool, Cards layout signature)", () => {
  it("computes patch diff stats cleanly from the standalone rooms/cards/diff-stats module", () => {
    const patch = [
      "--- a/file.ts",
      "+++ b/file.ts",
      "@@ -1,2 +1,3 @@",
      " const a = 1;",
      "-const b = 2;",
      "+const b = 3;",
      "+const c = 4;",
    ].join("\n");
    expect(diffStats(patch)).toEqual({
      added: 2,
      lines: patch.split("\n"),
      removed: 1,
    });
  });

  it("parks a 3D stage across in-studio tab changes, reclaims it on return, and disposes on route leave", () => {
    const dispose = vi.fn<() => void>();
    const park = vi.fn<() => void>();
    const stage: ParkableTowerStage & {
      park: typeof park;
      dispose: typeof dispose;
    } = {
      dispose,
      park,
    };
    const claimed: Array<ParkableTowerStage | null> = [];

    function Harness({ active }: { active: boolean }) {
      const pool = useStudioStageKeepalive();
      if (!active) return null;
      return (
        <div>
          <button
            data-testid="park-stage"
            onClick={() => pool?.park("tenant-a", stage)}
            type="button"
          >
            Park
          </button>
          <button
            data-testid="claim-stage"
            onClick={() => {
              claimed.push(pool?.claim("tenant-a") ?? null);
            }}
            type="button"
          >
            Claim
          </button>
        </div>
      );
    }

    const { rerender, unmount } = render(
      <StudioStageKeepaliveProvider tenantId="tenant-a">
        <Harness active />
      </StudioStageKeepaliveProvider>,
    );

    screen.getByTestId("park-stage").click();
    expect(stage.park).toHaveBeenCalledTimes(1);
    expect(stage.dispose).toHaveBeenCalledTimes(0);

    // Reclaiming returns exact warm stage without disposing.
    screen.getByTestId("claim-stage").click();
    expect(claimed[0]).toBe(stage);
    expect(stage.dispose).toHaveBeenCalledTimes(0);

    // Park again, then switch tenant -> old tenant stage disposed immediately.
    screen.getByTestId("park-stage").click();
    expect(stage.park).toHaveBeenCalledTimes(2);
    rerender(
      <StudioStageKeepaliveProvider tenantId="tenant-b">
        <Harness active />
      </StudioStageKeepaliveProvider>,
    );
    expect(stage.dispose).toHaveBeenCalledTimes(1);

    // Park again on tenant-b, then unmount provider (leaving /studio) -> disposed synchronously.
    stage.dispose.mockClear();
    screen.getByTestId("park-stage").click();
    unmount();
    expect(stage.dispose).toHaveBeenCalledTimes(1);
  });

  it("avoids re-measuring card DOM rects when SSE snapshots only update agent activity/state", async () => {
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect");

    const baseAgents: LiveStudioAgentEntry[] = [
      {
        actor_id: "actor-1",
        avatar_key: "figure:band_01:3D618B",
        compacting: false,
        display_name: "Codex",
        error_streak: 0,
        role: "Engineer",
        state: "working",
        activity_label: "Step 1",
        updated_at: "2027-01-02T00:00:00Z",
      },
      {
        actor_id: "actor-2",
        avatar_key: "figure:beat_12:698470",
        compacting: false,
        display_name: "Nova",
        error_streak: 0,
        role: "Reviewer",
        state: "idle",
        activity_label: "Waiting",
        updated_at: "2027-01-02T00:00:00Z",
      },
    ];

    const renderOffice = (agents: LiveStudioAgentEntry[]) => (
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/t1/studio"]}>
            <Routes>
              <Route
                element={
                  <StudioMicroOffice
                    agents={agents}
                    handoffEdges={[]}
                    lighting="day"
                    onSelectAgent={vi.fn()}
                    redact={false}
                    reducedMotion
                    tenantId="t1"
                    visible
                  />
                }
                path="/t/:tenantId/studio"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    );

    const { rerender } = render(renderOffice(baseAgents));
    await waitFor(() => {
      expect(screen.getByText("Codex")).toBeInTheDocument();
    });

    const initialCalls = rectSpy.mock.calls.length;
    // Simulate 5 rapid SSE snapshot updates changing only status/activity text.
    for (let i = 2; i <= 6; i++) {
      rerender(
        renderOffice([
          { ...baseAgents[0]!, activity_label: `Step ${i}` },
          { ...baseAgents[1]!, state: i % 2 === 0 ? "working" : "idle" },
        ]),
      );
    }
    expect(rectSpy.mock.calls.length).toBe(initialCalls);

    // Adding a new actor DOES change card layout signature and re-measures.
    rerender(
      renderOffice([
        ...baseAgents,
        {
          actor_id: "actor-3",
          avatar_key: "figure:note_01:4A644E",
          compacting: false,
          display_name: "Atlas",
          error_streak: 0,
          role: "Architect",
          state: "done",
          updated_at: "2027-01-02T00:01:00Z",
        },
      ]),
    );
    expect(rectSpy.mock.calls.length).toBeGreaterThan(initialCalls);
  });

  it("observes individual card nodes via ResizeObserver to catch cross-row height swaps without polling SSE updates (P2-1)", async () => {
    const observed = new Set<Element>();
    const observerState: { cb: ResizeObserverCallback | null } = { cb: null };
    class TrackingResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        observerState.cb = cb;
      }
      observe(target: Element) {
        observed.add(target);
      }
      unobserve(target: Element) {
        observed.delete(target);
      }
      disconnect() {
        observed.clear();
      }
    }
    vi.stubGlobal("ResizeObserver", TrackingResizeObserver);

    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect");

    const agents: LiveStudioAgentEntry[] = [
      {
        actor_id: "actor-1",
        avatar_key: "figure:band_01:3D618B",
        compacting: false,
        display_name: "Codex",
        error_streak: 0,
        role: "Engineer",
        state: "working",
        updated_at: "2027-01-02T00:00:00Z",
      },
      {
        actor_id: "actor-2",
        avatar_key: "figure:beat_12:698470",
        compacting: false,
        display_name: "Nova",
        error_streak: 0,
        role: "Reviewer",
        state: "idle",
        updated_at: "2027-01-02T00:00:00Z",
      },
    ];

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter initialEntries={["/t/t1/studio"]}>
            <Routes>
              <Route
                element={
                  <StudioMicroOffice
                    agents={agents}
                    handoffEdges={[]}
                    lighting="day"
                    onSelectAgent={vi.fn()}
                    redact={false}
                    reducedMotion
                    tenantId="t1"
                    visible
                  />
                }
                path="/t/:tenantId/studio"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("studio-desk-actor-1")).toBeInTheDocument();
    });
    expect(observed.has(screen.getByTestId("studio-desk-actor-1"))).toBe(true);
    expect(observed.has(screen.getByTestId("studio-desk-actor-2"))).toBe(true);

    // Triggering a card-only ResizeObserver notification schedules a single rAF re-measure.
    const before = rectSpy.mock.calls.length;
    observerState.cb?.([], {} as ResizeObserver);
    await waitFor(() => {
      expect(rectSpy.mock.calls.length).toBeGreaterThan(before);
    });
    vi.unstubAllGlobals();
  });

  it("updates WAAPI paper-plane playbackRate in place across 15s heat ticks without cancelling/restarting animations (P2-2)", () => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    const pause = vi.fn();
    const play = vi.fn();
    const updatePlaybackRate = vi.fn();
    const animateSpy = vi.fn(() => ({
      cancel,
      pause,
      play,
      playbackRate: 1,
      updatePlaybackRate,
    }));
    const origAnimate = HTMLElement.prototype.animate;
    Object.defineProperty(HTMLElement.prototype, "animate", {
      configurable: true,
      value: animateSpy,
      writable: true,
    });

    try {
      const anchors = new Map([
        [
          "a1",
          {
            accentColor: "#38bdf8",
            bounds: { height: 120, left: 0, top: 0, width: 240 },
            displayName: "Codex",
            point: { x: 120, y: 60 },
          },
        ],
        [
          "a2",
          {
            accentColor: "#10b981",
            bounds: { height: 120, left: 300, top: 0, width: 240 },
            displayName: "Nova",
            point: { x: 420, y: 60 },
          },
        ],
      ]);
      const edges: LiveStudioHandoffEdge[] = [
        {
          from_actor_id: "a1",
          kind: "recent_handoff",
          occurred_at: new Date(Date.now() - 10 * 60_000).toISOString(),
          room_id: "room-1",
          to_actor_id: "a2",
        },
      ];

      render(
        <MemoryRouter>
          <StudioHandoffOverlay
            activeLaneIndex={null}
            anchorsByActor={anchors}
            connectedEdgeIndices={new Set()}
            edges={edges}
            laneMode="smart"
            onActiveLaneChange={vi.fn()}
            redact={false}
            reducedMotion={false}
            spotlightActive={false}
            stageHeight={400}
            stageWidth={800}
            tenantId="t1"
            visible
          />
        </MemoryRouter>,
      );

      // 1 plane + 3 tail dots = 4 WAAPI animations created once.
      const initialCalls = animateSpy.mock.calls.length;
      expect(initialCalls).toBe(4);
      expect(cancel).not.toHaveBeenCalled();

      // Advance past multiple 15s heat-decay ticks so heat decays visibly:
      // must update playbackRate in place, never recreate/cancel animations.
      act(() => {
        vi.advanceTimersByTime(6 * 60_000);
      });
      expect(animateSpy.mock.calls.length).toBe(initialCalls);
      expect(cancel).not.toHaveBeenCalled();
      expect(updatePlaybackRate.mock.calls.length).toBeGreaterThan(
        initialCalls,
      );
    } finally {
      Object.defineProperty(HTMLElement.prototype, "animate", {
        configurable: true,
        value: origAnimate,
        writable: true,
      });
      vi.useRealTimers();
    }
  });
});
