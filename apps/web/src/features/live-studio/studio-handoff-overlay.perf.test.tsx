import { act, render, screen } from "@testing-library/react";
import { Profiler } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  StudioHandoffOverlay,
  type HandoffActorAnchor,
} from "./studio-handoff-overlay";
import type { LiveStudioHandoffEdge } from "./types";

function setDocumentHidden(hidden: boolean) {
  Object.defineProperty(document, "hidden", {
    configurable: true,
    value: hidden,
  });
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: hidden ? "hidden" : "visible",
  });
  document.dispatchEvent(new Event("visibilitychange"));
}

describe("StudioHandoffOverlay CSS motion-path efficiency (C-26)", () => {
  const anchors = new Map<string, HandoffActorAnchor>([
    [
      "actor-a",
      {
        accentColor: "#3b6969",
        bounds: { height: 120, left: 40, top: 80, width: 200 },
        displayName: "Architect",
        point: { x: 140, y: 140 },
      },
    ],
    [
      "actor-b",
      {
        accentColor: "#ba4734",
        bounds: { height: 120, left: 360, top: 80, width: 200 },
        displayName: "Builder",
        point: { x: 460, y: 140 },
      },
    ],
  ]);

  const liveEdges: readonly LiveStudioHandoffEdge[] = [
    {
      from_actor_id: "actor-a",
      kind: "recent_handoff",
      label: "Handed off build",
      occurred_at: new Date().toISOString(),
      room_id: "room-1",
      to_actor_id: "actor-b",
    },
  ];

  beforeEach(() => {
    vi.useFakeTimers();
    setDocumentHidden(false);
  });

  afterEach(() => {
    setDocumentHidden(false);
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("drives paper planes with compositor CSS motion-path, 0 40ms intervals, 0 rAF loops, and 0 React re-renders", () => {
    const intervalSpy = vi.spyOn(window, "setInterval");
    const rafSpy = vi.spyOn(window, "requestAnimationFrame");
    let commitCount = 0;

    const view = render(
      <MemoryRouter>
        <Profiler
          id="handoff-overlay"
          onRender={() => {
            commitCount += 1;
          }}
        >
          <StudioHandoffOverlay
            activeLaneIndex={null}
            anchorsByActor={anchors}
            connectedEdgeIndices={new Set()}
            edges={liveEdges}
            laneMode="smart"
            onActiveLaneChange={vi.fn()}
            redact={false}
            reducedMotion={false}
            spotlightActive={false}
            stageHeight={480}
            stageWidth={720}
            tenantId="tenant-1"
            visible
          />
        </Profiler>
      </MemoryRouter>,
    );

    // Zero 25 Hz (40ms) intervals and zero rAF contention with the timelapse canvas.
    expect(
      intervalSpy.mock.calls.filter(([, delay]) => delay === 40),
    ).toHaveLength(0);
    expect(rafSpy).not.toHaveBeenCalled();
    expect(commitCount).toBe(1);

    const overlay = screen.getByTestId("handoff-arcs-overlay");
    expect(overlay).toHaveAttribute("data-paused", "false");

    const plane = screen.getByTestId("handoff-paper-plane");
    expect(plane).toHaveClass("live-studio-paper-plane-motion");
    expect(plane.style.getPropertyValue("--handoff-flight-dur")).toMatch(
      /^\d+\.\d+s$/u,
    );

    // Advance 5 full seconds: zero React state ticks / re-renders.
    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    expect(commitCount).toBe(1);

    // Pausing when document becomes hidden sets data-paused="true".
    act(() => {
      setDocumentHidden(true);
    });
    expect(overlay).toHaveAttribute("data-paused", "true");

    // Becoming visible resumes CSS animations cleanly.
    act(() => {
      setDocumentHidden(false);
    });
    expect(overlay).toHaveAttribute("data-paused", "false");

    view.unmount();
  });

  it("omits paper planes under reducedMotion and pauses animations when visible is false", () => {
    const view = render(
      <MemoryRouter>
        <StudioHandoffOverlay
          activeLaneIndex={null}
          anchorsByActor={anchors}
          connectedEdgeIndices={new Set()}
          edges={liveEdges}
          laneMode="smart"
          onActiveLaneChange={vi.fn()}
          redact={false}
          reducedMotion
          spotlightActive={false}
          stageHeight={480}
          stageWidth={720}
          tenantId="tenant-1"
          visible
        />
      </MemoryRouter>,
    );

    expect(screen.queryByTestId("handoff-paper-plane")).toBeNull();
    expect(screen.getByTestId("handoff-arcs-overlay")).toHaveAttribute(
      "data-paused",
      "true",
    );

    view.rerender(
      <MemoryRouter>
        <StudioHandoffOverlay
          activeLaneIndex={null}
          anchorsByActor={anchors}
          connectedEdgeIndices={new Set()}
          edges={liveEdges}
          laneMode="smart"
          onActiveLaneChange={vi.fn()}
          redact={false}
          reducedMotion={false}
          spotlightActive={false}
          stageHeight={480}
          stageWidth={720}
          tenantId="tenant-1"
          visible={false}
        />
      </MemoryRouter>,
    );
    expect(screen.getByTestId("handoff-arcs-overlay")).toHaveAttribute(
      "data-paused",
      "true",
    );
    view.unmount();
  });
});
