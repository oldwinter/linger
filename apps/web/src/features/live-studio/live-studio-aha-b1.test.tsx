import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { routeHandoffLaneAroundCards } from "./handoff-lane-routing";
import { computeHandoffLaneGeometry, evalQuadBezier } from "./handoff-lanes";
import { StudioHandoffOverlay } from "./studio-handoff-overlay";
import { StudioViewSwitcher } from "./studio-view-switcher";
import type { LiveStudioHandoffEdge } from "./types";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Live Studio Slice B-1 (Navigation, 2D Cards Handoff Routing & P2-2)", () => {
  it("renders unified [ 3D | Canvas | 2D ] spatial order inside a <nav> landmark (B1)", () => {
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
    const switcher = screen.getByTestId("studio-view-switcher");
    expect(switcher.tagName).toBe("NAV");
    expect(switcher).toHaveAttribute("aria-label", "Switch studio view");
    const items = Array.from(switcher.children).map((el) =>
      el.textContent?.trim(),
    );
    expect(items).toEqual(["3D", "Canvas", "2D"]);
    expect(switcher.children[1]).toHaveAttribute("aria-current", "page");
  });

  it("splits reciprocal A->B / B->A and parallel rerouted 2D Cards lanes without collapsing paths (P1-2)", () => {
    const aBounds = { height: 120, left: 320, top: 0, width: 280 };
    const midCard = { height: 120, left: 320, top: 150, width: 280 };
    const bBounds = { height: 120, left: 320, top: 300, width: 280 };
    const leftCol = { height: 120, left: 16, top: 150, width: 280 };
    const rightCol = { height: 120, left: 624, top: 150, width: 280 };
    const obstacles = [midCard, leftCol, rightCol];

    const baseAB = computeHandoffLaneGeometry(
      { x: 460, y: 120 },
      { x: 460, y: 300 },
      { aerialLift: 12, anchorOffsetY: 0, lateralOffset: 16 },
    );
    const baseBA = computeHandoffLaneGeometry(
      { x: 460, y: 300 },
      { x: 460, y: 120 },
      { aerialLift: 12, anchorOffsetY: 0, lateralOffset: 16 },
    );

    const routedAB = routeHandoffLaneAroundCards(
      baseAB,
      aBounds,
      bBounds,
      obstacles,
      920,
      460,
      { parallelIndex: 0 },
    );
    const routedBA = routeHandoffLaneAroundCards(
      baseBA,
      bBounds,
      aBounds,
      obstacles,
      920,
      460,
      { parallelIndex: 0 },
    );
    const routedAB2 = routeHandoffLaneAroundCards(
      baseAB,
      aBounds,
      bBounds,
      obstacles,
      920,
      460,
      { parallelIndex: 1 },
    );

    expect(routedAB.control.x).not.toBe(routedBA.control.x);
    expect(routedAB.pathD).not.toBe(routedBA.pathD);
    expect(routedAB.control.x).not.toBe(routedAB2.control.x);

    for (const lane of [routedAB, routedBA]) {
      for (let i = 1; i < 14; i++) {
        const pt = evalQuadBezier(lane.start, lane.control, lane.end, i / 14);
        const insideMid =
          pt.x >= midCard.left + 8 &&
          pt.x <= midCard.left + midCard.width - 8 &&
          pt.y >= midCard.top + 6 &&
          pt.y <= midCard.top + midCard.height - 6;
        expect(insideMid).toBe(false);
      }
    }
  });

  it("keeps baseGeo on full-width blockers and 375px single-column mobile, and clamps outer-right to stageWidth (P2-1..3)", () => {
    const fullWidthBlocker = { height: 120, left: 0, top: 150, width: 640 };
    const topCard = { height: 120, left: 180, top: 0, width: 280 };
    const botCard = { height: 120, left: 180, top: 300, width: 280 };
    const baseBlocked = computeHandoffLaneGeometry(
      { x: 320, y: 120 },
      { x: 320, y: 300 },
      { aerialLift: 12, anchorOffsetY: 0, lateralOffset: 16 },
    );
    const keptBlocked = routeHandoffLaneAroundCards(
      baseBlocked,
      topCard,
      botCard,
      [fullWidthBlocker],
      640,
      460,
    );
    expect(keptBlocked).toBe(baseBlocked);

    const mTop = { height: 120, left: 0, top: 0, width: 375 };
    const mMid = { height: 120, left: 0, top: 140, width: 375 };
    const mBot = { height: 120, left: 0, top: 280, width: 375 };
    const baseMobile = computeHandoffLaneGeometry(
      { x: 187, y: 120 },
      { x: 187, y: 280 },
      { aerialLift: 12, anchorOffsetY: 0, lateralOffset: 16 },
    );
    const routedMobile = routeHandoffLaneAroundCards(
      baseMobile,
      mTop,
      mBot,
      [mMid],
      375,
      440,
    );
    expect(routedMobile).toBe(baseMobile);

    const stageWidth = 340;
    const rTop = { height: 100, left: 20, top: 0, width: 296 };
    const rMid = { height: 100, left: 20, top: 130, width: 296 };
    const rBot = { height: 100, left: 20, top: 260, width: 296 };
    const baseTight = computeHandoffLaneGeometry(
      { x: 168, y: 100 },
      { x: 168, y: 260 },
      { aerialLift: 12, anchorOffsetY: 0, lateralOffset: 16 },
    );
    const routedTight = routeHandoffLaneAroundCards(
      baseTight,
      rTop,
      rBot,
      [rMid],
      stageWidth,
      400,
    );
    expect(routedTight.start.x).toBeGreaterThanOrEqual(2);
    expect(routedTight.start.x).toBeLessThanOrEqual(stageWidth - 2);
    expect(routedTight.end.x).toBeGreaterThanOrEqual(2);
    expect(routedTight.end.x).toBeLessThanOrEqual(stageWidth - 2);
    expect(routedTight.control.x).toBeLessThanOrEqual(stageWidth - 2);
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
