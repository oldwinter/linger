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
  prepareLayoutUpdatePayload,
} from "./ops-canvas-model";
import { opsCanvasSnapshotQueryKey } from "./ops-canvas-queries";
import type {
  OpsCanvasGroupGeometry,
  OpsCanvasNodeGeometry,
  OpsCanvasSnapshotResponse,
} from "./ops-canvas-types";
import OpsCanvasView from "./ops-canvas-view";
import {
  OPS_CANVAS_ORDINARY_GROUP_MIN_HEIGHT,
  OPS_CANVAS_ORDINARY_GROUP_MIN_WIDTH,
  OPS_CANVAS_UI_ZOOM_MIN,
  OPS_CANVAS_ZONE_MIN_RESIZE_HEIGHT,
  OPS_CANVAS_ZONE_MIN_RESIZE_WIDTH,
  classifyWheelGesture,
  resolveSemanticZoomCompact,
  zoomViewportAroundPoint,
} from "./ops-canvas-viewport";
import { nodeToZoneMember } from "./ops-canvas-zone-model";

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
    const zoneResizeHandle = await screen.findByTestId(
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

  it("[P1-1] persists moved member coordinates synchronously on group drag without snapping back on PUT success", async () => {
    const runtime = createTestTeamHubRuntime();
    const savedLayouts: OpsCanvasSnapshotResponse["layout"][] = [];

    runtime.server.on("GET", "/v0/tenants/{tenantId}/ops-canvas/snapshot", () =>
      makePerfSnapshot(),
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/ops-canvas/layout",
      ({ body }) => {
        const layout = body as OpsCanvasSnapshotResponse["layout"];
        savedLayouts.push(layout);
        return {
          ...layout,
          updatedAt: "2026-12-28T10:06:00Z",
          version: 1,
        };
      },
    );

    renderPerfCanvas(runtime);
    const stage = await screen.findByTestId("ops-canvas-stage");
    const zoneEl = screen.getByTestId("ops-canvas-zone-pzone_alpha");
    const zoneHeader = zoneEl.querySelector("header")!;

    fireEvent.pointerDown(zoneHeader, {
      button: 0,
      clientX: 100,
      clientY: 60,
      pointerId: 41,
    });
    fireEvent.pointerMove(stage, { clientX: 200, clientY: 110, pointerId: 41 });
    fireEvent.pointerUp(stage, { clientX: 200, clientY: 110, pointerId: 41 });

    await waitFor(() => {
      expect(savedLayouts.length).toBe(1);
    });
    const saved = savedLayouts[0]!;
    const savedZone = saved.groups?.find((g) => g.id === "pzone_alpha");
    expect(savedZone?.x).toBe(140);
    expect(savedZone?.y).toBe(90);
    // Member agent:a1 started at (420, 80) and must persist at (520, 130)
    expect(saved.nodes?.["agent:a1"]?.x).toBe(520);
    expect(saved.nodes?.["agent:a1"]?.y).toBe(130);
    await waitFor(() => {
      expect(
        screen.getByTestId("ops-canvas-node-agent:a1").style.transform,
      ).toContain("translate3d(520px, 130px, 0)");
    });
  });

  it("[P1-2] unifies rendered detail tier during 62% hysteresis so drop zone membership matches hover preview", async () => {
    const runtime = createTestTeamHubRuntime();
    let addMemberCalls = 0;
    const base = makePerfSnapshot();
    const snapshot: OpsCanvasSnapshotResponse = {
      ...base,
      layout: {
        ...base.layout,
        nodes: {
          ...base.layout.nodes,
          // Place room:r2 inside zone X range, below zone bottom (400)
          "room:r2": { height: 144, width: 300, x: 100, y: 460 },
        },
        viewport: { x: 0, y: 0, zoom: 0.7 },
      },
    };
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () => snapshot,
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/ops-canvas/layout",
      ({ body }) => ({
        ...(body as OpsCanvasSnapshotResponse["layout"]),
        updatedAt: "2026-12-28T10:07:00Z",
        version: 1,
      }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/members",
      () => {
        addMemberCalls += 1;
        return { mountedRefCount: 1, revokedRefCount: 0 };
      },
    );

    renderPerfCanvas(runtime);
    const stage = await screen.findByTestId("ops-canvas-stage");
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

    // Zoom from 0.70 -> ~0.62 (inside hysteresis band: stays in detail tier!)
    act(() => {
      stage.dispatchEvent(
        new WheelEvent("wheel", {
          bubbles: true,
          cancelable: true,
          clientX: 400,
          clientY: 300,
          ctrlKey: true,
          deltaMode: 0,
          deltaY: 15,
        }),
      );
    });
    await waitFor(() => {
      const z = Number(stage.getAttribute("data-ops-zoom"));
      expect(z).toBeGreaterThan(0.6);
      expect(z).toBeLessThan(0.65);
    });
    const room2 = screen.getByTestId("ops-canvas-node-room:r2");
    expect(room2).toHaveAttribute("data-ops-node-tier", "detail");

    // Drag room:r2 up so its detail center (y + 72 = 427.5) stays OUTSIDE zone
    // bottom (400), whereas compact center (y + 28 = 383.5) would falsely enter.
    const liveZoom = Number(stage.getAttribute("data-ops-zoom"));
    const deltaWorldY = 355.5 - 460;
    fireEvent.pointerDown(room2, {
      button: 0,
      clientX: 200,
      clientY: 400,
      pointerId: 42,
    });
    fireEvent.pointerMove(stage, {
      clientX: 200,
      clientY: 400 + deltaWorldY * liveZoom,
      pointerId: 42,
    });
    expect(
      screen.queryByTestId("ops-canvas-zone-drop-enter-pzone_alpha"),
    ).toBeNull();
    fireEvent.pointerUp(stage, {
      clientX: 200,
      clientY: 400 + deltaWorldY * liveZoom,
      pointerId: 42,
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(addMemberCalls).toBe(0);
  });

  it("[P1-3] rebases resize saves onto concurrent SSE updates and ignores out-of-order PUT responses", async () => {
    const runtime = createTestTeamHubRuntime();
    const resolvers: Array<
      (layout: OpsCanvasSnapshotResponse["layout"]) => void
    > = [];
    const savedBodies: OpsCanvasSnapshotResponse["layout"][] = [];

    runtime.server.on("GET", "/v0/tenants/{tenantId}/ops-canvas/snapshot", () =>
      makePerfSnapshot(),
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/ops-canvas/layout",
      ({ body }) => {
        const layout = body as OpsCanvasSnapshotResponse["layout"];
        savedBodies.push(layout);
        return new Promise((resolve) => {
          resolvers.push((resolved) => resolve(resolved));
        });
      },
    );

    const { queryClient, tenantId } = renderPerfCanvas(runtime);
    const stage = await screen.findByTestId("ops-canvas-stage");
    const plainHandle = screen.getByTestId("ops-canvas-group-resize-grp_plain");

    // Start resizing grp_plain (440 -> 540)
    fireEvent.pointerDown(plainHandle, {
      button: 0,
      clientX: 460,
      clientY: 320,
      pointerId: 43,
    });
    fireEvent.pointerMove(stage, { clientX: 560, clientY: 320, pointerId: 43 });

    // Concurrent SSE snapshot moves agent:a1 to X=525 and pzone_alpha to X=61 mid-resize
    act(() => {
      queryClient.setQueryData<OpsCanvasSnapshotResponse>(
        opsCanvasSnapshotQueryKey(tenantId),
        (prev) => {
          if (!prev) return prev;
          return {
            ...prev,
            layout: {
              ...prev.layout,
              groups: prev.layout.groups.map((g) =>
                g.id === "pzone_alpha" ? { ...g, x: 61 } : g,
              ),
              nodes: {
                ...prev.layout.nodes,
                "agent:a1": {
                  ...prev.layout.nodes["agent:a1"]!,
                  x: 525,
                },
              },
            },
          };
        },
      );
    });

    // Finish resize #1 (540): must rebase onto SSE 525 & 61!
    fireEvent.pointerUp(stage, { clientX: 560, clientY: 320, pointerId: 43 });
    await waitFor(() => {
      expect(savedBodies.length).toBe(1);
    });
    expect(savedBodies[0]!.nodes["agent:a1"]?.x).toBe(525);
    expect(savedBodies[0]!.groups.find((g) => g.id === "pzone_alpha")?.x).toBe(
      61,
    );
    expect(
      savedBodies[0]!.groups.find((g) => g.id === "grp_plain")?.width,
    ).toBe(540);

    // Rapid resize #2 (540 -> 640) before PUT #1 settles
    fireEvent.pointerDown(plainHandle, {
      button: 0,
      clientX: 560,
      clientY: 320,
      pointerId: 44,
    });
    fireEvent.pointerMove(stage, { clientX: 660, clientY: 320, pointerId: 44 });
    fireEvent.pointerUp(stage, { clientX: 660, clientY: 320, pointerId: 44 });
    await waitFor(() => {
      expect(savedBodies.length).toBe(2);
    });
    expect(
      savedBodies[1]!.groups.find((g) => g.id === "grp_plain")?.width,
    ).toBe(640);

    // Resolve PUT #2 FIRST, then stale PUT #1 SECOND -> width MUST stay 640!
    act(() => {
      resolvers[1]!({
        ...savedBodies[1]!,
        updatedAt: "2026-12-28T10:08:01Z",
      });
    });
    act(() => {
      resolvers[0]!({
        ...savedBodies[0]!,
        updatedAt: "2026-12-28T10:08:00Z",
      });
    });

    await waitFor(() => {
      const cached = queryClient.getQueryData<OpsCanvasSnapshotResponse>(
        opsCanvasSnapshotQueryKey(tenantId),
      );
      expect(
        cached?.layout.groups.find((g) => g.id === "grp_plain")?.width,
      ).toBe(640);
    });
    expect(screen.getByTestId("ops-canvas-group-grp_plain").style.width).toBe(
      "640px",
    );
  });

  it("[P2-6 & P2-10] accumulates micro-pinch zoom at 25% minimum and normalizes malformed numeric IDs safely", () => {
    // 60 tiny Ctrl-wheel deltaY=-2 steps at 0.25 must climb smoothly (never stuck at 0.25)
    let vp = { x: 0, y: 0, zoom: OPS_CANVAS_UI_ZOOM_MIN };
    for (let i = 0; i < 60; i += 1) {
      const gesture = classifyWheelGesture({
        ctrlKey: true,
        deltaMode: 0,
        deltaX: 0,
        deltaY: -2,
        metaKey: false,
      });
      expect(gesture.kind).toBe("zoom");
      if (gesture.kind === "zoom") {
        vp = zoomViewportAroundPoint(vp, vp.zoom * gesture.factor, 400, 300);
      }
    }
    expect(vp.zoom).toBeGreaterThan(0.6);

    // Malformed numeric roomId and null group.nodeIds elements never crash .trim()
    const member = nodeToZoneMember({
      blockedBy: [],
      id: "room:42",
      kind: "room",
      roomId: 42 as unknown as string,
      status: "working",
      summary: "Numeric room",
      title: "Numeric Room",
      triggers: [],
      updatedAt: "2026-12-28T10:00:00Z",
    });
    expect(member).toEqual({ id: "42", kind: "room" });

    const prepared = prepareLayoutUpdatePayload(
      new Map([["room:42", { height: 144, width: 300, x: 10, y: 10 }]]),
      [
        {
          height: 200,
          id: "grp_bad",
          label: "Bad Members",
          nodeIds: [null as unknown as string, "room:42"],
          width: 300,
          x: 0,
          y: 0,
        },
      ],
      { x: 0, y: 0, zoom: 1 },
      "topology",
    );
    expect(prepared.ok).toBe(true);
    if (prepared.ok) {
      expect(prepared.payload.groups?.[0]?.nodeIds).toEqual(["room:42"]);
    }
  });

  it("[P2-1, P2-2, P2-3, P2-4, P2-5, P2-8, P2-9, P2-11, P3] covers interrupted flights, overscan pan, blur/capture abort, sub-threshold restore, world-coord resize, wire drop, spotlight cleanup, overlay resize handles, keyboard resize, copy, and focus continuity", async () => {
    const runtime = createTestTeamHubRuntime();
    const base = makePerfSnapshot();
    const snapshotWithFarNode: OpsCanvasSnapshotResponse = {
      ...base,
      edges: [
        ...base.edges,
        // Long edge crossing the viewport whose endpoints both sit outside initial viewport
        {
          fromNodeId: "task:far-left",
          id: "edge-crossing",
          kind: "blocks",
          toNodeId: "task:far-right",
        },
      ],
      handoffWires: [
        ...(base.handoffWires ?? []),
        {
          createdAt: "2026-12-28T10:00:00Z",
          enabled: true,
          handoffPromptTemplate: "Approve release",
          lastRunReceipt: null,
          maxHops: 5,
          pendingRuns: [
            {
              approvalRequestId: "hwapr_live",
              hopCount: 1,
              operationId: "op-apr",
              status: "awaiting_approval",
              updatedAt: "2026-12-28T10:00:00Z",
            },
          ],
          requireOwnerApproval: true,
          source: { id: "t1", kind: "task" },
          target: { id: "r2", kind: "room" },
          trigger: "on_complete",
          updatedAt: "2026-12-28T10:00:00Z",
          wireId: "hw-approval",
        },
      ],
      layout: {
        ...base.layout,
        nodes: {
          ...base.layout.nodes,
          "task:far-left": { height: 144, width: 300, x: -700, y: 200 },
          "task:far-right": { height: 144, width: 300, x: 1650, y: 200 },
        },
      },
      nodes: [
        ...base.nodes,
        {
          blockedBy: [],
          id: "task:far-left",
          kind: "task",
          status: "waiting",
          summary: "Offscreen left",
          title: "Far Left",
          triggers: [],
          updatedAt: "2026-12-28T10:00:00Z",
        },
        {
          blockedBy: [],
          id: "task:far-right",
          kind: "task",
          status: "waiting",
          summary: "Offscreen right",
          title: "Far Right",
          triggers: [],
          updatedAt: "2026-12-28T10:00:00Z",
        },
      ],
    };

    const savedLayouts: OpsCanvasSnapshotResponse["layout"][] = [];
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () => snapshotWithFarNode,
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/ops-canvas/layout",
      ({ body }) => {
        const layout = body as OpsCanvasSnapshotResponse["layout"];
        savedLayouts.push(layout);
        return { ...layout, updatedAt: "2026-12-28T10:10:00Z", version: 1 };
      },
    );

    const { queryClient, tenantId, view } = renderPerfCanvas(runtime);
    const stage = await screen.findByTestId("ops-canvas-stage");
    vi.spyOn(stage, "getBoundingClientRect").mockReturnValue({
      bottom: 800,
      height: 800,
      left: 0,
      right: 900,
      toJSON: () => ({}),
      top: 0,
      width: 900,
      x: 0,
      y: 0,
    });

    // [P3-Copy] Gesture hint reflects two-finger scroll = pan, pinch/Ctrl+scroll = zoom
    expect(screen.getByText(/scroll to pan/)).toBeInTheDocument();
    expect(
      screen.getByText(/Pinch or Ctrl\+scroll to zoom/),
    ).toBeInTheDocument();

    // [P2-2] Crossing regular edge with both endpoints outside viewport stays rendered
    expect(
      view.container.querySelectorAll('[data-ops-edge-kind="blocks"]').length,
    ).toBeGreaterThanOrEqual(1);

    // [P2-2] Continuous pan beyond overscan materializes incoming offscreen card mid-pan
    expect(screen.queryByTestId("ops-canvas-node-task:far-right")).toBeNull();
    fireEvent.pointerDown(stage, {
      button: 0,
      clientX: 850,
      clientY: 400,
      pointerId: 50,
    });
    fireEvent.pointerMove(stage, { clientX: 50, clientY: 400, pointerId: 50 });
    await waitFor(() => {
      expect(
        screen.getByTestId("ops-canvas-node-task:far-right"),
      ).toBeInTheDocument();
    });
    // Pan back so main cards remain visible
    fireEvent.pointerMove(stage, { clientX: 850, clientY: 400, pointerId: 50 });
    fireEvent.pointerUp(stage, { clientX: 850, clientY: 400, pointerId: 50 });

    // [P2-11] Resize handles live in dedicated top-level z-[25] overlay outside section frames
    const resizeOverlay = screen.getByTestId("ops-canvas-group-resize-overlay");
    expect(resizeOverlay.className).toContain("z-[25]");
    expect(
      resizeOverlay.contains(
        screen.getByTestId("ops-canvas-group-resize-pzone_alpha"),
      ),
    ).toBe(true);

    // [P3-Visual] Selected healthy card uses neutral ink border (never coral ring-ring)
    // and actionable approval pill stays softly visible & clickable while spotlighting room:r1
    const room1 = screen.getByTestId("ops-canvas-node-room:r1");
    fireEvent.pointerDown(room1, {
      button: 0,
      clientX: 120,
      clientY: 120,
      pointerId: 51,
    });
    fireEvent.pointerUp(stage, { clientX: 120, clientY: 120, pointerId: 51 });
    expect(room1.className).toContain("border-app-ink/60");
    expect(room1.className).not.toContain("ring-ring");
    const approvalPill = screen.getByTestId(
      "ops-canvas-handoff-pill-hw-approval",
    );
    expect(approvalPill.className).toContain("pointer-events-auto");
    expect(approvalPill.className).toContain("opacity-80");

    // [P2-9] Hover spotlight clears on Escape and when hovered node is removed
    const task1 = screen.getByTestId("ops-canvas-node-task:t1");
    fireEvent.pointerEnter(task1);
    expect(task1).toHaveAttribute("data-ops-node-spotlight", "active");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(task1).toHaveAttribute("data-ops-node-spotlight", "normal");

    // [P2-3 & P2-4] Sub-threshold resize release (1px) restores unsaved DOM dimensions
    // and window.blur aborts an active resize without saving or trapping SSE
    const plainHandle = screen.getByTestId("ops-canvas-group-resize-grp_plain");
    const plainGroupEl = screen.getByTestId("ops-canvas-group-grp_plain");
    const savesBefore = savedLayouts.length;
    fireEvent.pointerDown(plainHandle, {
      button: 0,
      clientX: 460,
      clientY: 320,
      pointerId: 52,
    });
    fireEvent.pointerMove(stage, { clientX: 461, clientY: 321, pointerId: 52 });
    fireEvent.pointerUp(stage, { clientX: 461, clientY: 321, pointerId: 52 });
    expect(plainGroupEl.style.width).toBe("440px");
    expect(plainGroupEl.style.height).toBe("300px");
    expect(savedLayouts.length).toBe(savesBefore);

    // Start resize and trigger window.blur -> aborts & restores cleanly
    fireEvent.pointerDown(plainHandle, {
      button: 0,
      clientX: 460,
      clientY: 320,
      pointerId: 53,
    });
    fireEvent.pointerMove(stage, { clientX: 600, clientY: 420, pointerId: 53 });
    // Secondary pointer must be ignored (single-pointer ownership)
    fireEvent.pointerMove(stage, { clientX: 700, clientY: 520, pointerId: 99 });
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    expect(plainGroupEl.style.width).toBe("440px");
    expect(savedLayouts.length).toBe(savesBefore);

    // [P3-Code-3] Keyboard ArrowRight on resize handle grows width by 24px without panning
    plainHandle.focus();
    fireEvent.keyDown(plainHandle, { key: "ArrowRight" });
    await waitFor(() => {
      expect(savedLayouts.length).toBe(savesBefore + 1);
    });
    expect(
      savedLayouts[savedLayouts.length - 1]!.groups.find(
        (g) => g.id === "grp_plain",
      )?.width,
    ).toBe(464);

    // [P3-Code-2] Capture-phase Space+drag starting on a wire port pans without starting a wire
    const portBtn = screen.getByTestId("ops-canvas-port-agent:a1");
    fireEvent.keyDown(window, { code: "Space", key: " " });
    fireEvent.pointerDown(portBtn, {
      button: 0,
      clientX: 450,
      clientY: 160,
      pointerId: 54,
    });
    expect(screen.queryByTestId("ops-canvas-wire-preview")).toBeNull();
    fireEvent.pointerUp(stage, { clientX: 490, clientY: 180, pointerId: 54 });
    fireEvent.keyUp(window, { code: "Space", key: " " });

    // [P2-8] Wire drag released in blank space after hovering a target does NOT open handoff draft
    fireEvent.pointerDown(portBtn, {
      button: 0,
      clientX: 720,
      clientY: 160,
      pointerId: 55,
    });
    fireEvent.pointerMove(stage, { clientX: 160, clientY: 480, pointerId: 55 });
    // Release far in blank space where hit-test returns null
    fireEvent.pointerUp(stage, { clientX: 10, clientY: 790, pointerId: 55 });
    expect(
      screen.queryByTestId("ops-canvas-handoff-config-popover"),
    ).toBeNull();

    // [P3-Code-3] Focus continuity across detail -> compact semantic zoom tier flip
    portBtn.focus();
    expect(document.activeElement).toBe(portBtn);
    act(() => {
      stage.dispatchEvent(
        new WheelEvent("wheel", {
          bubbles: true,
          cancelable: true,
          clientX: 400,
          clientY: 300,
          ctrlKey: true,
          deltaMode: 0,
          deltaY: 110,
        }),
      );
    });
    await waitFor(() => {
      expect(screen.getByTestId("ops-canvas-node-agent:a1")).toHaveAttribute(
        "data-ops-node-tier",
        "compact",
      );
    });
    // Focus must stay inside the agent:a1 card instead of dropping to document.body
    expect(
      screen
        .getByTestId("ops-canvas-node-agent:a1")
        .contains(document.activeElement),
    ).toBe(true);

    // [P2-9] Removing hovered node via SSE never leaves remaining cards dimmed
    const agentCard = screen.getByTestId("ops-canvas-node-agent:a1");
    fireEvent.pointerEnter(agentCard);
    act(() => {
      queryClient.setQueryData<OpsCanvasSnapshotResponse>(
        opsCanvasSnapshotQueryKey(tenantId),
        (prev) => {
          if (!prev) return prev;
          return {
            ...prev,
            nodes: prev.nodes.filter((n) => n.id !== "agent:a1"),
          };
        },
      );
    });
    await waitFor(() => {
      expect(screen.queryByTestId("ops-canvas-node-agent:a1")).toBeNull();
    });
    expect(screen.getByTestId("ops-canvas-node-room:r1")).toHaveAttribute(
      "data-ops-node-spotlight",
      "normal",
    );
  });

  it("[P2-1, P2-5, P2-7] syncs HUD on interrupted camera flight, cancels wheel debounce on Fit, keeps world-coord resize stable across pinch zoom, and uses borderBoxSize outer height", async () => {
    const runtime = createTestTeamHubRuntime();
    const savedLayouts: OpsCanvasSnapshotResponse["layout"][] = [];

    // Mock ResizeObserver to emit borderBoxSize=180 vs contentRect=150
    let observedCallback: ResizeObserverCallback | null = null;
    const originalRO = globalThis.ResizeObserver;
    class MockBorderBoxResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        observedCallback = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    defineGlobalProperty(globalThis, "ResizeObserver", {
      configurable: true,
      value: MockBorderBoxResizeObserver,
    });

    try {
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/ops-canvas/snapshot",
        () => makePerfSnapshot(),
      );
      runtime.server.on(
        "PUT",
        "/v0/tenants/{tenantId}/ops-canvas/layout",
        ({ body }) => {
          const layout = body as OpsCanvasSnapshotResponse["layout"];
          savedLayouts.push(layout);
          return { ...layout, updatedAt: "2026-12-28T10:12:00Z", version: 1 };
        },
      );

      renderPerfCanvas(runtime);
      const stage = await screen.findByTestId("ops-canvas-stage");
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

      // [P2-7] Emit ResizeObserver entry where borderBoxSize=180 and contentRect=150
      const room1 = screen.getByTestId("ops-canvas-node-room:r1");
      if (observedCallback) {
        act(() => {
          observedCallback!(
            [
              {
                borderBoxSize: [{ blockSize: 180, inlineSize: 300 }],
                contentBoxSize: [{ blockSize: 150, inlineSize: 270 }],
                contentRect: {
                  bottom: 150,
                  height: 150,
                  left: 0,
                  right: 270,
                  toJSON: () => ({}),
                  top: 0,
                  width: 270,
                  x: 0,
                  y: 0,
                },
                devicePixelContentBoxSize: [],
                target: room1,
              },
            ],
            {} as ResizeObserver,
          );
        });
      }
      // Edge from room:r1 (x=60, w=300, y=80, outer height=180) must anchor at (360, 170) (not 155)
      await waitFor(() => {
        const edgePath = stage.querySelector(
          '[data-testid="ops-canvas-edges"] g[data-ops-edge-kind="contains"] path',
        );
        expect(edgePath?.getAttribute("d")).toContain("M 360 170 ");
      });

      // [P2-5] Start resizing grp_plain (440 -> 540), pinch zoom mid-resize, then move 1px -> no width jump
      const plainHandle = screen.getByTestId(
        "ops-canvas-group-resize-grp_plain",
      );
      fireEvent.pointerDown(plainHandle, {
        button: 0,
        clientX: 480,
        clientY: 340,
        pointerId: 61,
      });
      fireEvent.pointerMove(stage, {
        clientX: 580,
        clientY: 340,
        pointerId: 61,
      });
      act(() => {
        stage.dispatchEvent(
          new WheelEvent("wheel", {
            bubbles: true,
            cancelable: true,
            clientX: 580,
            clientY: 340,
            ctrlKey: true,
            deltaMode: 0,
            deltaY: -60,
          }),
        );
      });
      fireEvent.pointerMove(stage, {
        clientX: 581,
        clientY: 340,
        pointerId: 61,
      });
      fireEvent.pointerUp(stage, { clientX: 581, clientY: 340, pointerId: 61 });

      await waitFor(() => {
        expect(savedLayouts.length).toBe(1);
      });
      const widthAfterPinchResize = savedLayouts[0]!.groups.find(
        (g) => g.id === "grp_plain",
      )?.width;
      // Moving 1 CSS px at ~1.6x zoom adds ~0.62 world px (540 -> ~540.6), never jumping back to 502
      expect(widthAfterPinchResize).toBeGreaterThan(539);
      expect(widthAfterPinchResize).toBeLessThan(543);

      // [P2-1] Interrupting a Zoom+ camera flight mid-animation on a visible card
      // commits the actual live DOM viewport so HUD % and DOM never drift.
      const zoomBadge = screen.getByTestId("ops-canvas-zoom-readout");
      const zoomInBtn = screen.getByTestId("ops-canvas-zoom-in");
      fireEvent.click(zoomInBtn);
      await new Promise((r) => setTimeout(r, 45));
      fireEvent.pointerDown(room1, {
        button: 0,
        clientX: 120,
        clientY: 120,
        pointerId: 62,
      });
      fireEvent.pointerUp(stage, { clientX: 120, clientY: 120, pointerId: 62 });
      const interruptedZoom = Number(stage.getAttribute("data-ops-zoom"));
      expect(zoomBadge.textContent).toContain(
        `${Math.round(interruptedZoom * 100)}%`,
      );

      // [P2-1] Pending wheel debounce followed immediately by Fit must stay at Fit zoom (not revert!)
      act(() => {
        stage.dispatchEvent(
          new WheelEvent("wheel", {
            bubbles: true,
            cancelable: true,
            clientX: 400,
            clientY: 300,
            ctrlKey: true,
            deltaMode: 0,
            deltaY: -100,
          }),
        );
      });
      const fitBtn = screen.getByTestId("ops-canvas-fit-all");
      fireEvent.click(fitBtn);
      await new Promise((r) => setTimeout(r, 260));
      const domZoom = Number(stage.getAttribute("data-ops-zoom"));
      expect(zoomBadge.textContent).toContain(`${Math.round(domZoom * 100)}%`);
    } finally {
      defineGlobalProperty(globalThis, "ResizeObserver", {
        configurable: true,
        value: originalRO,
      });
    }
  });
});
