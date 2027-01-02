import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { channelForState } from "@/features/agent-tower-lingerx/screens";
import { TowerAgentScreenPreview } from "@/features/agent-tower-lingerx/tower-agent-screen-preview";
import type { Slot, State } from "@/features/agent-tower-lingerx/plan";

import {
  computeHandoffLaneGeometry,
  evalQuadBezier,
  routeHandoffLaneAroundCards,
} from "./handoff-lanes";
import { StudioHandoffOverlay } from "./studio-handoff-overlay";
import { StudioViewSwitcher } from "./studio-view-switcher";
import type { LiveStudioHandoffEdge } from "./types";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Live Studio Track B (Aha UX & P2 polish)", () => {
  it("renders unified [ 3D | Canvas | 2D ] spatial order across StudioViewSwitcher (B1)", () => {
    render(
      <MemoryRouter>
        <StudioViewSwitcher
          activeView="canvas"
          canvasHref="/t/t1/studio#canvas"
          cardsHref="/t/t1/studio"
          towerHref="/t/t1/studio#tower"
        />
      </MemoryRouter>,
    );
    const nav = screen.getByTestId("studio-view-switcher");
    const items = Array.from(nav.children).map((el) => el.textContent?.trim());
    expect(items).toEqual(["3D", "Canvas", "2D"]);
    expect(nav.children[1]).toHaveAttribute("aria-current", "page");
  });

  it("maps every structured Slot state deterministically to its semantic monitor channel (B2)", () => {
    const states: State[] = [
      "working",
      "needs_you",
      "idle",
      "done",
      "waiting_quota",
      "look_around",
      "conference",
      "error",
    ];
    const mapped = states.map((s) => channelForState(s, 0));
    expect(new Set(mapped).size).toBe(states.length);
    // Working rotates across channels 0..3 so adjacent working desks look distinct.
    expect([0, 1, 2, 3].map((i) => channelForState("working", i))).toEqual([
      0, 1, 2, 3,
    ]);
  });

  it("renders live telemetry strip in Studio mode and hides raw prose/tokens in Everyday mode (B2)", () => {
    const slot: Slot = {
      floor: 2,
      id: "agent-codex",
      key: "k1",
      label: "Codex",
      name: "Codex",
      outfit: "codex",
      room: "room-1",
      siblings: ["k1"],
      state: "working",
      x: 0,
      z: 0,
    };

    const { rerender } = render(
      <TowerAgentScreenPreview
        activityLabel="Indexing retrieval chunks"
        actor={slot}
        contextOccupancyPct={48}
        contextWindow={200_000}
        onCanvasRef={vi.fn()}
        roomTitle="Search & RAG"
        simple={false}
      />,
    );
    expect(screen.getByTestId("tower-agent-screen-meta")).toHaveTextContent(
      "Indexing retrieval chunks",
    );
    expect(screen.getByTestId("tower-agent-screen-meta")).toHaveTextContent(
      "48% ctx",
    );

    rerender(
      <TowerAgentScreenPreview
        activityLabel="Indexing retrieval chunks"
        actor={slot}
        contextOccupancyPct={48}
        contextWindow={200_000}
        onCanvasRef={vi.fn()}
        roomTitle="Search & RAG"
        simple
      />,
    );
    expect(screen.getByTestId("tower-agent-screen-meta")).not.toHaveTextContent(
      "Indexing retrieval chunks",
    );
    expect(screen.getByTestId("tower-agent-screen-meta")).not.toHaveTextContent(
      "48% ctx",
    );
    expect(screen.getByTestId("tower-agent-screen-meta")).toHaveTextContent(
      "Search & RAG",
    );
  });

  it("reroutes multi-row 2D Cards handoff arcs around intervening card bodies (B5)", () => {
    const fromBounds = { height: 120, left: 320, top: 0, width: 280 };
    const midCard = { height: 120, left: 320, top: 150, width: 280 };
    const toBounds = { height: 120, left: 20, top: 300, width: 280 };
    const start = { x: 460, y: 118 };
    const end = { x: 160, y: 302 };
    const baseGeo = computeHandoffLaneGeometry(start, end, {
      aerialLift: 12,
      anchorOffsetY: 0,
      lateralOffset: 20,
    });
    const routed = routeHandoffLaneAroundCards(
      baseGeo,
      fromBounds,
      toBounds,
      [midCard],
      640,
      460,
    );

    // Every interior sample along the rerouted curve stays clear of midCard's body.
    for (let i = 1; i < 14; i++) {
      const pt = evalQuadBezier(
        routed.start,
        routed.control,
        routed.end,
        i / 14,
      );
      const insideMid =
        pt.x >= midCard.left + 8 &&
        pt.x <= midCard.left + midCard.width - 8 &&
        pt.y >= midCard.top + 6 &&
        pt.y <= midCard.top + midCard.height - 6;
      expect(insideMid).toBe(false);
    }
  });

  it("keeps paper-plane and tail dots phase-locked on hover/select without restarting WAAPI animations (PR1 R2 P2-2)", () => {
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
          occurred_at: new Date().toISOString(),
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

      expect(animateSpy).toHaveBeenCalledTimes(4);
      // Hovering the lane slows playbackRate in place and scales only the inner <svg>.
      fireEvent.mouseEnter(screen.getByTestId("handoff-lane-btn-0"));
      expect(animateSpy).toHaveBeenCalledTimes(4);
      expect(cancel).not.toHaveBeenCalled();
      const planeSvg = screen
        .getByTestId("handoff-paper-plane")
        .querySelector("svg");
      expect(planeSvg?.style.transform).toBe("scale(1.2)");
    } finally {
      Object.defineProperty(HTMLElement.prototype, "animate", {
        configurable: true,
        value: origAnimate,
        writable: true,
      });
    }
  });
});
