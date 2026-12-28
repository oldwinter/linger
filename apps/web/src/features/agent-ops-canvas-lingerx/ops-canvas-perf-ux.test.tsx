import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ComponentProps } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { StudioApprovalDrawer } from "@/features/live-studio/studio-approval-drawer";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { defineGlobalProperty } from "@/test/global-properties";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import {
  areGroupGeometriesEqual,
  areNodeGeometriesEqual,
} from "./ops-canvas-model";
import type {
  OpsCanvasGroupGeometry,
  OpsCanvasNodeGeometry,
  OpsCanvasSnapshotResponse,
} from "./ops-canvas-types";
import OpsCanvasView from "./ops-canvas-view";
import {
  OPS_CANVAS_ORDINARY_GROUP_MIN_HEIGHT,
  OPS_CANVAS_ORDINARY_GROUP_MIN_WIDTH,
  OPS_CANVAS_ZONE_MIN_RESIZE_HEIGHT,
  OPS_CANVAS_ZONE_MIN_RESIZE_WIDTH,
  classifyWheelGesture,
  resolveSemanticZoomCompact,
} from "./ops-canvas-viewport";

function mockMatchMedia(reducedMotion = false) {
  defineGlobalProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn((query: string) => ({
      addEventListener: vi.fn(),
      addListener: vi.fn(),
      dispatchEvent: vi.fn(),
      matches: query.includes("prefers-reduced-motion") ? reducedMotion : false,
      media: query,
      onchange: null,
      removeEventListener: vi.fn(),
      removeListener: vi.fn(),
    })),
  });
}

function StubApprovalDrawer({
  onClose,
}: ComponentProps<typeof StudioApprovalDrawer>) {
  return (
    <div data-testid="stub-approval-drawer" role="dialog">
      <button onClick={onClose} type="button">
        Close
      </button>
    </div>
  );
}

function makePerfSnapshot(
  overrides: Partial<OpsCanvasSnapshotResponse> = {},
): OpsCanvasSnapshotResponse {
  const now = "2026-12-28T10:00:00Z";
  return {
    conflicts: [],
    edges: [
      {
        fromNodeId: "room:r1",
        id: "edge-r1-a1",
        kind: "contains",
        toNodeId: "agent:a1",
      },
      {
        fromNodeId: "agent:a1",
        id: "edge-a1-t1",
        kind: "queued_after",
        toNodeId: "task:t1",
      },
    ],
    generatedAt: now,
    handoffWires: [
      {
        createdAt: now,
        enabled: true,
        handoffPromptTemplate: "Pass checklist",
        lastRunReceipt: {
          hopCount: 1,
          operationId: "op-1",
          status: "dispatched",
          updatedAt: now,
        },
        maxHops: 5,
        pendingRuns: [],
        requireOwnerApproval: false,
        source: { id: "a1", kind: "agent" },
        target: { id: "r2", kind: "room" },
        trigger: "on_complete",
        updatedAt: now,
        wireId: "hw-visible",
      },
      {
        createdAt: now,
        enabled: true,
        handoffPromptTemplate: "Far offscreen wire",
        lastRunReceipt: null,
        maxHops: 5,
        pendingRuns: [],
        requireOwnerApproval: false,
        source: { id: "far1", kind: "task" },
        target: { id: "r_far", kind: "room" },
        trigger: "on_complete",
        updatedAt: now,
        wireId: "hw-offscreen",
      },
    ],
    layout: {
      groups: [
        {
          height: 300,
          id: "grp_plain",
          label: "Plain Group",
          nodeIds: [],
          width: 440,
          x: 20,
          y: 20,
        },
        {
          color: "#2563EB",
          height: 360,
          id: "pzone_alpha",
          label: "Alpha Zone",
          nodeIds: ["room:r1", "agent:a1"],
          width: 720,
          x: 40,
          y: 40,
        },
      ],
      nodes: {
        "agent:a1": { height: 144, width: 300, x: 420, y: 80 },
        "room:r1": { height: 144, width: 300, x: 60, y: 80 },
        "room:r2": { height: 144, width: 300, x: 60, y: 320 },
        "room:r_far": { height: 144, width: 300, x: 9500, y: 9500 },
        "task:far1": { height: 144, width: 300, x: 9000, y: 9500 },
        "task:t1": { height: 144, width: 300, x: 800, y: 80 },
      },
      updatedAt: now,
      version: 1,
      viewMode: "topology",
      viewport: { x: 40, y: 40, zoom: 1 },
    },
    nodes: [
      {
        blockedBy: [],
        id: "room:r1",
        kind: "room",
        roomId: "r1",
        status: "working",
        summary: "Room 1 summary",
        title: "Alpha Room",
        triggers: [],
        updatedAt: now,
      },
      {
        agentId: "a1",
        blockedBy: [],
        id: "agent:a1",
        kind: "agent",
        roomId: "r1",
        status: "working",
        summary: "Working on build",
        title: "Builder Milo",
        triggers: [],
        updatedAt: now,
      },
      {
        agentId: "a1",
        blockedBy: [],
        id: "task:t1",
        kind: "task",
        roomId: "r1",
        status: "working",
        summary: "Checking budgets",
        taskId: "t1",
        title: "Verify Budget",
        triggers: [],
        updatedAt: now,
      },
      {
        blockedBy: [],
        id: "room:r2",
        kind: "room",
        roomId: "r2",
        status: "waiting",
        summary: "Unrelated room",
        title: "Docs Room",
        triggers: [],
        updatedAt: now,
      },
      {
        blockedBy: [],
        id: "task:far1",
        kind: "task",
        status: "waiting",
        summary: "Offscreen task",
        taskId: "far1",
        title: "Far Task",
        triggers: [],
        updatedAt: now,
      },
      {
        blockedBy: [],
        id: "room:r_far",
        kind: "room",
        roomId: "r_far",
        status: "waiting",
        summary: "Offscreen room",
        title: "Far Room",
        triggers: [],
        updatedAt: now,
      },
    ],
    queueRules: [],
    revision: "rev_1",
    zones: [
      {
        color: "#2563EB",
        createdAt: now,
        memberAgentIds: ["a1"],
        memberRoomIds: ["r1"],
        mountedSlotCount: 2,
        paused: false,
        sharedWikiRefs: [
          {
            kind: "wiki_page",
            readOnly: true,
            refId: "ref-1",
            title: "guide.md",
            wikiPageKey: "guide.md",
          },
        ],
        title: "Alpha Zone",
        updatedAt: now,
        zoneId: "pzone_alpha",
      },
    ],
    ...overrides,
  };
}

function renderPerfCanvas(runtime = createTestTeamHubRuntime()) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const tenantId = runtime.seed.tenant.id;
  const view = render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <InterfaceContext.Provider
          value={
            { simple: true } as unknown as NonNullable<
              React.ContextType<typeof InterfaceContext>
            >
          }
        >
          <MemoryRouter initialEntries={[`/t/${tenantId}/studio#canvas`]}>
            <Routes>
              <Route
                element={
                  <OpsCanvasView StudioApprovalDrawer={StubApprovalDrawer} />
                }
                path="/t/:tenantId/studio"
              />
            </Routes>
          </MemoryRouter>
        </InterfaceContext.Provider>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return { queryClient, runtime, tenantId, view };
}

describe("Ops Canvas PR 1 — 60fps Viewport Engine, Trackpad & Spatial Ergonomics", () => {
  beforeEach(() => {
    mockMatchMedia(false);
    defineGlobalProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("classifies trackpad pinch, trackpad 2D pan, pan-streak flicks, and discrete mouse wheel ticks", () => {
    // 1. Pinch-to-zoom (ctrlKey or metaKey)
    const pinchIn = classifyWheelGesture({
      ctrlKey: true,
      deltaMode: 0,
      deltaX: 0,
      deltaY: -10,
      metaKey: false,
    });
    expect(pinchIn.kind).toBe("zoom");
    if (pinchIn.kind === "zoom") expect(pinchIn.factor).toBeGreaterThan(1);

    const pinchOut = classifyWheelGesture({
      ctrlKey: false,
      deltaMode: 0,
      deltaX: 0,
      deltaY: 15,
      metaKey: true,
    });
    expect(pinchOut.kind).toBe("zoom");
    if (pinchOut.kind === "zoom") expect(pinchOut.factor).toBeLessThan(1);

    // 2. Two-finger trackpad scroll (pixel deltas) -> pan
    const trackpadPan = classifyWheelGesture({
      ctrlKey: false,
      deltaMode: 0,
      deltaX: 14,
      deltaY: 22,
      metaKey: false,
    });
    expect(trackpadPan).toEqual({ dx: -14, dy: -22, kind: "pan" });

    // 3. Fast vertical flick during active trackpad pan streak stays pan
    const streakFlick = classifyWheelGesture(
      {
        ctrlKey: false,
        deltaMode: 0,
        deltaX: 0,
        deltaY: 120,
        metaKey: false,
      },
      true,
    );
    expect(streakFlick).toEqual({ dx: -0, dy: -120, kind: "pan" });

    // 4. Discrete mouse wheel (±120px or deltaMode === 1) -> zoom
    const mouseWheelPx = classifyWheelGesture(
      {
        ctrlKey: false,
        deltaMode: 0,
        deltaX: 0,
        deltaY: -120,
        metaKey: false,
      },
      false,
    );
    expect(mouseWheelPx.kind).toBe("zoom");
    if (mouseWheelPx.kind === "zoom") {
      expect(mouseWheelPx.factor).toBeGreaterThan(1);
    }

    const mouseWheelLines = classifyWheelGesture({
      ctrlKey: false,
      deltaMode: 1,
      deltaX: 0,
      deltaY: 3,
      metaKey: false,
    });
    expect(mouseWheelLines.kind).toBe("zoom");
    if (mouseWheelLines.kind === "zoom") {
      expect(mouseWheelLines.factor).toBeLessThan(1);
    }
  });

  it("enforces semantic zoom hysteresis (<0.60 compact / >0.68 detail) without threshold flicker", () => {
    // Starting in detail mode: stays detail at 0.65 and 0.61, enters compact below 0.60
    expect(resolveSemanticZoomCompact(0.65, false)).toBe(false);
    expect(resolveSemanticZoomCompact(0.6, false)).toBe(false);
    expect(resolveSemanticZoomCompact(0.59, false)).toBe(true);

    // Starting in compact mode: stays compact at 0.65 and 0.68, exits above 0.68
    expect(resolveSemanticZoomCompact(0.62, true)).toBe(true);
    expect(resolveSemanticZoomCompact(0.68, true)).toBe(true);
    expect(resolveSemanticZoomCompact(0.69, true)).toBe(false);
  });

  it("checks structural equality of node and group geometries to avoid SSE layout churn", () => {
    const a = new Map<string, OpsCanvasNodeGeometry>([
      ["n1", { height: 144, width: 300, x: 10, y: 20 }],
    ]);
    const b = new Map<string, OpsCanvasNodeGeometry>([
      ["n1", { height: 144, width: 300, x: 10, y: 20 }],
    ]);
    const c = new Map<string, OpsCanvasNodeGeometry>([
      ["n1", { height: 144, width: 300, x: 12, y: 20 }],
    ]);
    expect(areNodeGeometriesEqual(a, b)).toBe(true);
    expect(areNodeGeometriesEqual(a, c)).toBe(false);

    const gA: OpsCanvasGroupGeometry[] = [
      {
        color: "#2563EB",
        height: 300,
        id: "pzone_1",
        label: "Zone",
        nodeIds: ["n1"],
        width: 440,
        x: 0,
        y: 0,
      },
    ];
    const gB: OpsCanvasGroupGeometry[] = [
      {
        color: "#2563EB",
        height: 300,
        id: "pzone_1",
        label: "Zone",
        nodeIds: ["n1"],
        width: 440,
        x: 0,
        y: 0,
      },
    ];
    const gC: OpsCanvasGroupGeometry[] = [{ ...gA[0]!, width: 520 }];
    expect(areGroupGeometriesEqual(gA, gB)).toBe(true);
    expect(areGroupGeometriesEqual(gA, gC)).toBe(false);
  });

  it("handles trackpad pan, pinch zoom, Space+drag, and middle-mouse pan over cards via SVG dot grid", async () => {
    const runtime = createTestTeamHubRuntime();
    let layoutPutCalls = 0;
    runtime.server.on("GET", "/v0/tenants/{tenantId}/ops-canvas/snapshot", () =>
      makePerfSnapshot(),
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/ops-canvas/layout",
      ({ body }) => {
        layoutPutCalls += 1;
        return body;
      },
    );

    renderPerfCanvas(runtime);
    const stage = await screen.findByTestId("ops-canvas-stage");
    const world = screen.getByTestId("ops-canvas-world");

    vi.spyOn(stage, "getBoundingClientRect").mockReturnValue({
      bottom: 800,
      height: 800,
      left: 0,
      right: 1200,
      toJSON: () => ({}),
      top: 0,
      width: 1200,
      x: 0,
      y: 0,
    });

    // Compositor SVG dot grid replaces stage root background-position mutations
    expect(screen.getByTestId("ops-canvas-dot-grid")).toBeInTheDocument();
    expect(stage.style.backgroundPosition).toBe("");

    // 1. Trackpad 2D pan via native wheel event (non-pinch pixel deltas)
    const wheelPan = new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      clientX: 400,
      clientY: 300,
      ctrlKey: false,
      deltaMode: 0,
      deltaX: 25,
      deltaY: 15,
    });
    act(() => {
      stage.dispatchEvent(wheelPan);
    });
    expect(wheelPan.defaultPrevented).toBe(true);
    await waitFor(() => {
      expect(world.style.transform).toContain("translate3d(15px, 25px, 0)");
    });
    expect(stage).toHaveAttribute("data-ops-zoom", "1.00");

    // 2. Trackpad pinch zoom (ctrlKey: true) zooms smoothly
    const wheelPinch = new WheelEvent("wheel", {
      bubbles: true,
      cancelable: true,
      clientX: 400,
      clientY: 300,
      ctrlKey: true,
      deltaMode: 0,
      deltaY: -40,
    });
    act(() => {
      stage.dispatchEvent(wheelPinch);
    });
    expect(wheelPinch.defaultPrevented).toBe(true);
    await waitFor(() => {
      expect(Number(stage.getAttribute("data-ops-zoom"))).toBeGreaterThan(1.1);
    });

    // 3. Space+drag starting on top of a node pans canvas without moving node
    const nodeEl = screen.getByTestId("ops-canvas-node-agent:a1");
    const initialNodeTransform = nodeEl.style.transform;
    fireEvent.keyDown(window, { code: "Space", key: " " });
    expect(stage).toHaveAttribute("data-ops-space-pan", "true");
    fireEvent.pointerDown(nodeEl, {
      button: 0,
      clientX: 200,
      clientY: 200,
      pointerId: 5,
    });
    fireEvent.pointerMove(stage, { clientX: 260, clientY: 240, pointerId: 5 });
    fireEvent.pointerUp(stage, { clientX: 260, clientY: 240, pointerId: 5 });
    fireEvent.keyUp(window, { code: "Space", key: " " });
    expect(stage).toHaveAttribute("data-ops-space-pan", "false");
    expect(nodeEl.style.transform).toBe(initialNodeTransform);
    expect(layoutPutCalls).toBe(0);

    // 4. Middle-mouse button (button === 1) pans cleanly over cards
    fireEvent.pointerDown(nodeEl, {
      button: 1,
      clientX: 300,
      clientY: 300,
      pointerId: 6,
    });
    fireEvent.pointerMove(stage, { clientX: 340, clientY: 320, pointerId: 6 });
    fireEvent.pointerUp(stage, { clientX: 340, clientY: 320, pointerId: 6 });
    expect(nodeEl.style.transform).toBe(initialNodeTransform);
    expect(layoutPutCalls).toBe(0);
  });

  it("spotlights connected edges, wires, and neighbor nodes on hover and culls offscreen handoff wires without backdrop-blur pills", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/ops-canvas/snapshot", () =>
      makePerfSnapshot(),
    );

    const { view } = renderPerfCanvas(runtime);
    await screen.findByTestId("ops-canvas-stage");

    // Visible handoff wire renders without backdrop-blur-sm and positioned with translate3d
    const visiblePill = screen.getByTestId(
      "ops-canvas-handoff-pill-hw-visible",
    );
    expect(visiblePill.className).not.toContain("backdrop-blur");
    expect(visiblePill.style.transform).toContain("translate3d(");

    // Offscreen handoff wire (9000, 9500) is viewport-culled
    expect(
      screen.queryByTestId("ops-canvas-handoff-pill-hw-offscreen"),
    ).toBeNull();

    // Hovering room:r1 spotlights room:r1 (active) & agent:a1 (connected) and dims task:t1 & room:r2
    const room1 = screen.getByTestId("ops-canvas-node-room:r1");
    const agent1 = screen.getByTestId("ops-canvas-node-agent:a1");
    const task1 = screen.getByTestId("ops-canvas-node-task:t1");

    fireEvent.pointerEnter(room1);
    expect(room1).toHaveAttribute("data-ops-node-spotlight", "active");
    expect(agent1).toHaveAttribute("data-ops-node-spotlight", "connected");
    expect(task1).toHaveAttribute("data-ops-node-spotlight", "dimmed");
    expect(
      view.container.querySelector('[data-ops-handoff-wire-id="hw-visible"]'),
    ).toHaveAttribute("data-ops-handoff-wire-spotlight", "dimmed");

    // Pointer leave restores normal spotlight state
    fireEvent.pointerLeave(room1);
    expect(room1).toHaveAttribute("data-ops-node-spotlight", "normal");
    expect(task1).toHaveAttribute("data-ops-node-spotlight", "normal");
  });

  it("supports resizing Project Zones and ordinary Groups with clamping, PUT persistence, and pointercancel rollback", async () => {
    const runtime = createTestTeamHubRuntime();
    const savedGroupsHistory: OpsCanvasGroupGeometry[][] = [];

    runtime.server.on("GET", "/v0/tenants/{tenantId}/ops-canvas/snapshot", () =>
      makePerfSnapshot(),
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/ops-canvas/layout",
      ({ body }) => {
        const layout = body as OpsCanvasSnapshotResponse["layout"];
        savedGroupsHistory.push(layout.groups ?? []);
        return {
          ...layout,
          updatedAt: "2026-12-28T10:05:00Z",
          version: 1,
        };
      },
    );

    renderPerfCanvas(runtime);
    const stage = await screen.findByTestId("ops-canvas-stage");

    // 1. Resize Project Zone (pzone_alpha: 720x360 -> +120x+80 => 840x440)
    const zoneResizeHandle = screen.getByTestId(
      "ops-canvas-group-resize-pzone_alpha",
    );
    fireEvent.pointerDown(zoneResizeHandle, {
      button: 0,
      clientX: 760,
      clientY: 400,
      pointerId: 31,
    });
    fireEvent.pointerMove(stage, { clientX: 880, clientY: 480, pointerId: 31 });
    fireEvent.pointerUp(stage, { clientX: 880, clientY: 480, pointerId: 31 });

    await waitFor(() => {
      expect(savedGroupsHistory.length).toBe(1);
    });
    const resizedZone = savedGroupsHistory[0]!.find(
      (g) => g.id === "pzone_alpha",
    );
    expect(resizedZone?.width).toBe(840);
    expect(resizedZone?.height).toBe(440);

    // 2. Clamp Project Zone below minimum size (320x220)
    fireEvent.pointerDown(zoneResizeHandle, {
      button: 0,
      clientX: 880,
      clientY: 480,
      pointerId: 32,
    });
    fireEvent.pointerMove(stage, { clientX: 100, clientY: 50, pointerId: 32 });
    fireEvent.pointerUp(stage, { clientX: 100, clientY: 50, pointerId: 32 });

    await waitFor(() => {
      expect(savedGroupsHistory.length).toBe(2);
    });
    const clampedZone = savedGroupsHistory[1]!.find(
      (g) => g.id === "pzone_alpha",
    );
    expect(clampedZone?.width).toBe(OPS_CANVAS_ZONE_MIN_RESIZE_WIDTH);
    expect(clampedZone?.height).toBe(OPS_CANVAS_ZONE_MIN_RESIZE_HEIGHT);

    // 3. Ordinary Group resize cancel rolls back with 0 PUT calls
    const plainHandle = screen.getByTestId("ops-canvas-group-resize-grp_plain");
    const plainGroupEl = screen.getByTestId("ops-canvas-group-grp_plain");
    fireEvent.pointerDown(plainHandle, {
      button: 0,
      clientX: 460,
      clientY: 320,
      pointerId: 33,
    });
    fireEvent.pointerMove(stage, { clientX: 10, clientY: 10, pointerId: 33 });
    expect(plainGroupEl.style.width).toBe(
      `${OPS_CANVAS_ORDINARY_GROUP_MIN_WIDTH}px`,
    );
    expect(plainGroupEl.style.height).toBe(
      `${OPS_CANVAS_ORDINARY_GROUP_MIN_HEIGHT}px`,
    );
    fireEvent.pointerCancel(stage, { clientX: 10, clientY: 10, pointerId: 33 });
    expect(plainGroupEl.style.width).toBe("440px");
    expect(plainGroupEl.style.height).toBe("300px");
    expect(savedGroupsHistory.length).toBe(2);
  });
});
