import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { StrictMode, type ComponentProps } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { StudioApprovalDrawer } from "@/features/live-studio/studio-approval-drawer";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { defineGlobalProperty } from "@/test/global-properties";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import {
  findClearWirePillPosition,
  nodeToHandoffSource,
  nodeToHandoffTarget,
} from "./ops-canvas-handoff-model";
import {
  areGroupGeometriesEqual,
  areNodeGeometriesEqual,
  prepareLayoutUpdatePayload,
  safeStringArray,
} from "./ops-canvas-model";
import {
  getActiveLayoutWriteSeqTenantCount,
  opsCanvasSnapshotQueryKey,
  useSaveOpsCanvasLayout,
} from "./ops-canvas-queries";
import {
  commitPublicSaveOpsCanvasLayoutAck,
  getOpsCanvasTenantSyncStore,
  peekOpsCanvasTenantSyncStore,
  readQuerySnapshotTokenProvenance,
  recordQuerySnapshotTokenProvenance,
} from "./ops-canvas-sync-store";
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
  clampViewportForApi,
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

  it("spotlights connected edges, wires, and neighbor nodes on hover and culls offscreen handoff wires without blur-backdrop pills", async () => {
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
    expect(visiblePill.className).not.toContain(["backdrop", "blur"].join("-"));
    expect(visiblePill.style.transform).toContain("translate3d(");
    // [R13-04] motion-reduce:transition-none must never be overridden by inline transitionProperty
    expect(visiblePill.className).toContain("motion-reduce:transition-none");
    expect(visiblePill.style.transitionProperty).toBe("");

    // Offscreen handoff wire (9000, 9500) is viewport-culled
    expect(
      screen.queryByTestId("ops-canvas-handoff-pill-hw-offscreen"),
    ).toBeNull();

    // Hovering room:r1 spotlights room:r1 (active) & agent:a1 (connected) and dims task:t1 & room:r2
    const room1 = screen.getByTestId("ops-canvas-node-room:r1");
    expect(room1.className).toContain("motion-reduce:transition-none");
    expect(room1.style.transitionProperty).toBe("");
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

    // [R14-02 & R15-04] Selected detail & compact handoff wire buttons retain
    // distinct selection styling (ring-2 + inline --tw-ring-color on the proper
    // container/button) AND non-colliding focus-visible outline classes.
    const detailWireContainer = screen.getByTestId(
      "ops-canvas-handoff-pill-hw-visible",
    );
    const detailWireButton = screen.getByTestId(
      "ops-canvas-handoff-pill-body-hw-visible",
    );
    // Unselected detail container has no selection ring or inline --tw-ring-color
    expect(detailWireContainer.className).not.toContain("ring-2");
    expect(detailWireContainer.style.getPropertyValue("--tw-ring-color")).toBe(
      "",
    );

    fireEvent.click(detailWireButton);
    expect(detailWireContainer.className).toContain("ring-2");
    expect(
      detailWireContainer.style.getPropertyValue("--tw-ring-color"),
    ).not.toBe("");
    expect(detailWireButton.className).toContain("focus-visible:outline-2");
    expect(detailWireButton.className).toContain(
      "focus-visible:outline-offset-2",
    );
    expect(detailWireButton.className).toContain("focus-visible:outline-ring");
    expect(detailWireButton.className).not.toContain(
      "focus-visible:outline-none",
    );
    expect(detailWireButton.style.getPropertyValue("--tw-ring-color")).toBe("");

    // Zoom out to compact mode (< 0.60) and verify compact selected pill button
    // has both selection ring styling AND non-colliding focus-visible outline.
    const zoomOutBtn = screen.getByTestId("ops-canvas-zoom-out");
    for (let i = 0; i < 4; i += 1) {
      fireEvent.click(zoomOutBtn);
    }
    const compactSelectedPill = screen.getByTestId(
      "ops-canvas-handoff-pill-hw-visible",
    );
    expect(compactSelectedPill.tagName).toBe("BUTTON");
    expect(compactSelectedPill.className).toContain("ring-2");
    expect(
      compactSelectedPill.style.getPropertyValue("--tw-ring-color"),
    ).not.toBe("");
    expect(compactSelectedPill.className).toContain("focus-visible:outline-2");
    expect(compactSelectedPill.className).toContain(
      "focus-visible:outline-offset-2",
    );
    expect(compactSelectedPill.className).toContain(
      "focus-visible:outline-ring",
    );
    expect(compactSelectedPill.className).not.toContain(
      "focus-visible:outline-none",
    );

    // Clearing selection via Escape removes selection ring & inline color on compact pill
    fireEvent.keyDown(window, { key: "Escape" });
    const compactUnselectedPill = screen.getByTestId(
      "ops-canvas-handoff-pill-hw-visible",
    );
    expect(compactUnselectedPill.className).not.toContain("ring-2");
    expect(
      compactUnselectedPill.style.getPropertyValue("--tw-ring-color"),
    ).toBe("");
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

    // Rapid resize #2 (540 -> 640) before PUT #1 settles: serialized queue holds PUT #2 until PUT #1 settles
    fireEvent.pointerDown(plainHandle, {
      button: 0,
      clientX: 560,
      clientY: 320,
      pointerId: 44,
    });
    fireEvent.pointerMove(stage, { clientX: 660, clientY: 320, pointerId: 44 });
    fireEvent.pointerUp(stage, { clientX: 660, clientY: 320, pointerId: 44 });
    expect(savedBodies.length).toBe(1);
    expect(screen.getByTestId("ops-canvas-group-grp_plain").style.width).toBe(
      "640px",
    );

    // Resolve PUT #1 (540): UI MUST stay at 640px (unconfirmed delta) and serialized PUT #2 (640) launches!
    act(() => {
      resolvers[0]!({
        ...savedBodies[0]!,
        updatedAt: "2026-12-28T10:08:00Z",
      });
    });
    await waitFor(() => {
      expect(savedBodies.length).toBe(2);
    });
    expect(
      savedBodies[1]!.groups.find((g) => g.id === "grp_plain")?.width,
    ).toBe(640);
    expect(screen.getByTestId("ops-canvas-group-grp_plain").style.width).toBe(
      "640px",
    );

    act(() => {
      resolvers[1]!({
        ...savedBodies[1]!,
        updatedAt: "2026-12-28T10:08:01Z",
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

    // [P3-Copy / F18] Gesture hint clearly distinguishes trackpad pan vs pinch/wheel/Ctrl/Cmd+scroll zoom
    expect(screen.getByText(/trackpad scroll to pan/)).toBeInTheDocument();
    expect(
      screen.getByText(/Pinch, wheel, or Ctrl\/Cmd\+scroll to zoom/),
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

    // [P2-11] Resize handles live in dedicated top-level zIndex 25 overlay outside section frames
    const resizeOverlay = screen.getByTestId("ops-canvas-group-resize-overlay");
    expect(resizeOverlay.style.zIndex).toBe("25");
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
    expect(approvalPill.style.zIndex).toBe("26");
    expect(approvalPill.className).toContain("opacity-90");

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

  it("[F01] derives zone drop preview reactively across mid-drag density change and SSE zone expansion", async () => {
    const runtime = createTestTeamHubRuntime();
    let addMemberCalls = 0;
    runtime.server.on("GET", "/v0/tenants/{tenantId}/ops-canvas/snapshot", () =>
      makePerfSnapshot(),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/members",
      ({ body }) => {
        addMemberCalls += 1;
        const member = body as { id: string; kind: string };
        return {
          mountedRefCount: 1,
          revokedRefCount: 0,
          zone: {
            ...makePerfSnapshot().zones![0]!,
            memberRoomIds: ["r1", member.id],
          },
        };
      },
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/ops-canvas/layout",
      ({ body }) => ({
        ...(body as OpsCanvasSnapshotResponse["layout"]),
        updatedAt: "2026-12-28T10:15:00Z",
        version: 2,
      }),
    );

    const { queryClient, tenantId } = renderPerfCanvas(runtime);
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

    // Drag room:r2 (y=320) to y=355: detail center=427 (> zone bottom 400 -> no join preview)
    const room2 = screen.getByTestId("ops-canvas-node-room:r2");
    fireEvent.pointerDown(room2, {
      button: 0,
      clientX: 200,
      clientY: 340,
      pointerId: 71,
    });
    fireEvent.pointerMove(stage, {
      clientX: 200,
      clientY: 340 + 35,
      pointerId: 71,
    });
    expect(
      screen.queryByTestId("ops-canvas-zone-drop-enter-pzone_alpha"),
    ).toBeNull();

    // Mid-drag without moving pointer: Ctrl-wheel into compact mode -> compact center=383 (<= 400)!
    act(() => {
      stage.dispatchEvent(
        new WheelEvent("wheel", {
          bubbles: true,
          cancelable: true,
          clientX: 200,
          clientY: 375,
          ctrlKey: true,
          deltaMode: 0,
          deltaY: 95,
        }),
      );
    });
    // Reactive preview MUST turn on immediately before release!
    await waitFor(() => {
      expect(
        screen.getByTestId("ops-canvas-zone-drop-enter-pzone_alpha"),
      ).toBeInTheDocument();
    });
    fireEvent.pointerUp(stage, {
      clientX: 200,
      clientY: 340 + 35,
      pointerId: 71,
    });
    await waitFor(() => {
      expect(addMemberCalls).toBe(1);
    });

    // Also verify mid-drag SSE zone height expansion turns on reactive preview
    // Reset zoom first so zone is clearly framed, drag room:r2 to y=410 (outside height 360), then expand zone to 500
    fireEvent.click(screen.getByTestId("ops-canvas-zoom-readout"));
    await new Promise((r) => setTimeout(r, 260));
    fireEvent.pointerDown(room2, {
      button: 0,
      clientX: 200,
      clientY: 375,
      pointerId: 710,
    });
    fireEvent.pointerMove(stage, {
      clientX: 200,
      clientY: 430,
      pointerId: 710,
    });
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
                g.id === "pzone_alpha" ? { ...g, height: 500 } : g,
              ),
            },
          };
        },
      );
    });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(
      screen.getByTestId("ops-canvas-zone-pzone_alpha"),
    ).toBeInTheDocument();
  });

  it("[F02, F03, F04] preserves unconfirmed deltas across status SSE, adopts remote viewport/lens, blocks deleted-node resurrection and removed-member overwrites, and protects newer SSE layouts from stale PUTs", async () => {
    const runtime = createTestTeamHubRuntime();
    const putBodies: OpsCanvasSnapshotResponse["layout"][] = [];
    const putResolvers: Array<{
      readonly resolve: (layout: OpsCanvasSnapshotResponse["layout"]) => void;
      readonly reject: (err: Error) => void;
    }> = [];

    runtime.server.on("GET", "/v0/tenants/{tenantId}/ops-canvas/snapshot", () =>
      makePerfSnapshot(),
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/ops-canvas/layout",
      ({ body }) => {
        const layout = body as OpsCanvasSnapshotResponse["layout"];
        putBodies.push(layout);
        return new Promise((resolve, reject) => {
          putResolvers.push({ reject, resolve });
        });
      },
    );

    const { queryClient, tenantId } = renderPerfCanvas(runtime);
    const stage = await screen.findByTestId("ops-canvas-stage");
    const plainHandle = screen.getByTestId("ops-canvas-group-resize-grp_plain");

    // [F02] Resize grp_plain 440 -> 540 (PUT #1 in flight)
    fireEvent.pointerDown(plainHandle, {
      button: 0,
      clientX: 460,
      clientY: 320,
      pointerId: 72,
    });
    fireEvent.pointerMove(stage, { clientX: 560, clientY: 320, pointerId: 72 });
    fireEvent.pointerUp(stage, { clientX: 560, clientY: 320, pointerId: 72 });
    await waitFor(() => expect(putBodies.length).toBe(1));
    expect(putBodies[0]!.groups.find((g) => g.id === "grp_plain")?.width).toBe(
      540,
    );

    // Status-only SSE arrives carrying old width 440 + NEW remote viewport/viewMode
    act(() => {
      const syncStore = getOpsCanvasTenantSyncStore(queryClient, tenantId);
      const prev = queryClient.getQueryData<OpsCanvasSnapshotResponse>(
        opsCanvasSnapshotQueryKey(tenantId),
      );
      if (!prev) return;
      const tSse = syncStore.beginAuthoritativeSnapshotFetch();
      const nextSnap = syncStore.ingestAuthoritativeSnapshot(
        {
          ...prev,
          layout: {
            ...prev.layout,
            viewMode: "lanes",
            viewport: { x: 24, y: 12, zoom: 1 },
          },
          nodes: prev.nodes.map((n) =>
            n.id === "task:t1" ? { ...n, status: "working" as const } : n,
          ),
          revision: "rev-status-only",
        },
        tSse,
      );
      syncStore.endAuthoritativeSnapshotFetch(tSse.fetchEpoch);
      queryClient.setQueryData<OpsCanvasSnapshotResponse>(
        opsCanvasSnapshotQueryKey(tenantId),
        nextSnap,
      );
    });
    // UI keeps unconfirmed 540px despite status-only SSE still having 440!
    expect(screen.getByTestId("ops-canvas-group-grp_plain").style.width).toBe(
      "540px",
    );

    // Drag task:t1 -> X=900 while PUT #1 is still in flight
    const task1 = screen.getByTestId("ops-canvas-node-task:t1");
    fireEvent.pointerDown(task1, {
      button: 0,
      clientX: 800,
      clientY: 120,
      pointerId: 73,
    });
    fireEvent.pointerMove(stage, { clientX: 920, clientY: 120, pointerId: 73 });
    fireEvent.pointerUp(stage, { clientX: 920, clientY: 120, pointerId: 73 });

    // Resolve PUT #1 (540) -> serialized PUT #2 MUST preserve BOTH 540 width AND remote viewport/viewMode AND task:t1 move!
    act(() => {
      putResolvers[0]!.resolve({
        ...putBodies[0]!,
        updatedAt: "2026-12-28T10:15:01Z",
      });
    });
    await waitFor(() => expect(putBodies.length).toBe(2));
    expect(putBodies[1]!.groups.find((g) => g.id === "grp_plain")?.width).toBe(
      540,
    );
    expect(putBodies[1]!.nodes["task:t1"]?.x).toBe(920);
    expect(putBodies[1]!.viewMode).toBe("lanes");
    expect(putBodies[1]!.viewport).toEqual({ x: 24, y: 12, zoom: 1 });

    // [F04] While PUT #2 is in flight, a newer SSE layout arrives changing grp_plain width to 910!
    act(() => {
      const syncStore = getOpsCanvasTenantSyncStore(queryClient, tenantId);
      const prev = queryClient.getQueryData<OpsCanvasSnapshotResponse>(
        opsCanvasSnapshotQueryKey(tenantId),
      );
      if (!prev) return;
      const tSse2 = syncStore.beginAuthoritativeSnapshotFetch();
      const nextSnap2 = syncStore.ingestAuthoritativeSnapshot(
        {
          ...prev,
          layout: {
            ...prev.layout,
            groups: prev.layout.groups.map((g) =>
              g.id === "grp_plain" ? { ...g, width: 910 } : g,
            ),
          },
          revision: "rev-remote-910",
        },
        tSse2,
      );
      syncStore.endAuthoritativeSnapshotFetch(tSse2.fetchEpoch);
      queryClient.setQueryData<OpsCanvasSnapshotResponse>(
        opsCanvasSnapshotQueryKey(tenantId),
        nextSnap2,
      );
    });
    // Now PUT #2 (carrying older 540) resolves -> cache & UI MUST stay at 910!
    act(() => {
      putResolvers[1]!.resolve({
        ...putBodies[1]!,
        updatedAt: "2026-12-28T10:15:02Z",
      });
    });
    await waitFor(() => {
      const cached = queryClient.getQueryData<OpsCanvasSnapshotResponse>(
        opsCanvasSnapshotQueryKey(tenantId),
      );
      expect(
        cached?.layout.groups.find((g) => g.id === "grp_plain")?.width,
      ).toBe(910);
    });
    expect(screen.getByTestId("ops-canvas-group-grp_plain").style.width).toBe(
      "910px",
    );

    // [F03-a] Drag task:t1 while SSE deletes task:t1 -> releasing must NOT resurrect it or send a PUT!
    const putsBeforeDeleteDrag = putBodies.length;
    fireEvent.pointerDown(task1, {
      button: 0,
      clientX: 900,
      clientY: 120,
      pointerId: 74,
    });
    fireEvent.pointerMove(stage, { clientX: 940, clientY: 120, pointerId: 74 });
    act(() => {
      queryClient.setQueryData<OpsCanvasSnapshotResponse>(
        opsCanvasSnapshotQueryKey(tenantId),
        (prev) => {
          if (!prev) return prev;
          const nextNodes = { ...prev.layout.nodes };
          delete nextNodes["task:t1"];
          return {
            ...prev,
            layout: { ...prev.layout, nodes: nextNodes },
            nodes: prev.nodes.filter((n) => n.id !== "task:t1"),
            revision: "rev-deleted-t1",
          };
        },
      );
    });
    fireEvent.pointerUp(stage, { clientX: 940, clientY: 120, pointerId: 74 });
    expect(putBodies.length).toBe(putsBeforeDeleteDrag);
    expect(screen.queryByTestId("ops-canvas-node-task:t1")).toBeNull();

    // [F03-b] Drag pzone_alpha while SSE removes agent:a1 from pzone_alpha and moves agent:a1 to X=820
    const alphaHeader = screen
      .getByTestId("ops-canvas-zone-pzone_alpha")
      .querySelector("header")!;
    fireEvent.pointerDown(alphaHeader, {
      button: 0,
      clientX: 120,
      clientY: 50,
      pointerId: 75,
    });
    fireEvent.pointerMove(stage, { clientX: 220, clientY: 50, pointerId: 75 });
    act(() => {
      queryClient.setQueryData<OpsCanvasSnapshotResponse>(
        opsCanvasSnapshotQueryKey(tenantId),
        (prev) => {
          if (!prev) return prev;
          return {
            ...prev,
            layout: {
              ...prev.layout,
              nodes: {
                ...prev.layout.nodes,
                "agent:a1": { ...prev.layout.nodes["agent:a1"]!, x: 820 },
              },
            },
            revision: "rev-removed-a1",
            zones: (prev.zones ?? []).map((z) =>
              z.zoneId === "pzone_alpha" ? { ...z, memberAgentIds: [] } : z,
            ),
          };
        },
      );
    });
    fireEvent.pointerUp(stage, { clientX: 220, clientY: 50, pointerId: 75 });
    await waitFor(() =>
      expect(putBodies.length).toBe(putsBeforeDeleteDrag + 1),
    );
    // agent:a1 was removed from pzone_alpha mid-drag -> MUST remain at SSE's X=820!
    expect(putBodies[putBodies.length - 1]!.nodes["agent:a1"]?.x).toBe(820);
    // Resolve that PUT so queue is clean
    act(() => {
      putResolvers[putResolvers.length - 1]!.resolve({
        ...putBodies[putBodies.length - 1]!,
        updatedAt: "2026-12-28T10:15:03Z",
      });
    });

    // [F04-b] Serialized PUT queue: PUT #N fails -> cache retains previous valid server state (never drops prior valid commit)
    fireEvent.pointerDown(plainHandle, {
      button: 0,
      clientX: 910,
      clientY: 320,
      pointerId: 76,
    });
    fireEvent.pointerMove(stage, { clientX: 950, clientY: 320, pointerId: 76 });
    fireEvent.pointerUp(stage, { clientX: 950, clientY: 320, pointerId: 76 });
    await waitFor(() =>
      expect(putBodies.length).toBe(putsBeforeDeleteDrag + 2),
    );
    act(() => {
      putResolvers[putResolvers.length - 1]!.reject(
        new Error("network failed"),
      );
    });
    await waitFor(() => {
      const cached = queryClient.getQueryData<OpsCanvasSnapshotResponse>(
        opsCanvasSnapshotQueryKey(tenantId),
      );
      expect(
        cached?.layout.groups.find((g) => g.id === "grp_plain")?.width,
      ).toBe(910);
    });
  });

  it("[F05] guards superseded zone membership callbacks with per-node generation tokens and scopes optimistic rollback", async () => {
    const runtime = createTestTeamHubRuntime();
    let resolveAdd!: (val: unknown) => void;
    let rejectAdd!: (err: Error) => void;
    let addCallCount = 0;
    let removeCallCount = 0;
    const savedLayouts: OpsCanvasSnapshotResponse["layout"][] = [];

    const serverState = makePerfSnapshot();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/ops-canvas/snapshot", () =>
      structuredClone(serverState),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/members",
      () => {
        addCallCount += 1;
        return new Promise((resolve, reject) => {
          resolveAdd = resolve;
          rejectAdd = reject;
        });
      },
    );
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/members/{memberKind}/{memberId}",
      () => {
        removeCallCount += 1;
        return {
          mountedRefCount: 0,
          revokedRefCount: 1,
          zone: {
            ...serverState.zones![0]!,
            memberRoomIds: ["r1"],
          },
        };
      },
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/ops-canvas/layout",
      ({ body }) => {
        const layout = body as OpsCanvasSnapshotResponse["layout"];
        savedLayouts.push(layout);
        serverState.layout = {
          ...serverState.layout,
          ...layout,
          updatedAt: "2026-12-28T10:20:00Z",
          version: (serverState.layout.version ?? 1) + 1,
        };
        return structuredClone(serverState.layout);
      },
    );

    const { queryClient, tenantId } = renderPerfCanvas(runtime);
    const stage = await screen.findByTestId("ops-canvas-stage");
    const room2 = screen.getByTestId("ops-canvas-node-room:r2");

    // 1. Drag room:r2 (y=320) into pzone_alpha (y=220 -> pending add-member)
    fireEvent.pointerDown(room2, {
      button: 0,
      clientX: 120,
      clientY: 340,
      pointerId: 80,
    });
    fireEvent.pointerMove(stage, {
      clientX: 120,
      clientY: 240,
      pointerId: 80,
    });
    fireEvent.pointerUp(stage, { clientX: 120, clientY: 240, pointerId: 80 });
    await waitFor(() => expect(addCallCount).toBe(1));

    // 2. Immediately drag room:r2 back OUT to y=500 (220 + 280) before add-member settles.
    // Per R4-08, y=500 remains speculative (0 premature PUTs) until the in-flight membership
    // transition settles, while UI displays room:r2 speculatively at 500px!
    fireEvent.pointerDown(room2, {
      button: 0,
      clientX: 120,
      clientY: 240,
      pointerId: 81,
    });
    fireEvent.pointerMove(stage, {
      clientX: 120,
      clientY: 520,
      pointerId: 81,
    });
    fireEvent.pointerUp(stage, { clientX: 120, clientY: 520, pointerId: 81 });
    expect(savedLayouts.length).toBe(0);
    expect(room2.style.transform).toContain("500px");

    // Meanwhile SSE moves task:t1 to X=940 (server state also reflects it)
    serverState.layout.nodes["task:t1"] = {
      ...serverState.layout.nodes["task:t1"]!,
      x: 940,
    };
    act(() => {
      queryClient.setQueryData<OpsCanvasSnapshotResponse>(
        opsCanvasSnapshotQueryKey(tenantId),
        (prev) => {
          if (!prev) return prev;
          return {
            ...prev,
            layout: {
              ...prev.layout,
              nodes: {
                ...prev.layout.nodes,
                "task:t1": { ...prev.layout.nodes["task:t1"]!, x: 940 },
              },
            },
          };
        },
      );
    });

    // 3. Now superseded add-member REJECTS -> actual server state (absent) already matches
    // user's final desired state (outside Alpha), so y=500 promotes & persists cleanly,
    // room:r2 stays at 500px, and task:t1's SSE X=940 is never clobbered!
    act(() => {
      rejectAdd(new Error("zone rejected"));
    });
    await waitFor(() => expect(savedLayouts.length).toBe(1));
    expect(savedLayouts[0]!.nodes["room:r2"]?.y).toBe(500);
    expect(room2.style.transform).toContain("500px");
    const cachedAfterReject =
      queryClient.getQueryData<OpsCanvasSnapshotResponse>(
        opsCanvasSnapshotQueryKey(tenantId),
      );
    expect(cachedAfterReject?.layout.nodes["task:t1"]?.x).toBe(940);

    // Also verify superseded add-member RESOLVING never overwrites a newer drag!
    fireEvent.pointerDown(room2, {
      button: 0,
      clientX: 120,
      clientY: 520,
      pointerId: 82,
    });
    fireEvent.pointerMove(stage, {
      clientX: 120,
      clientY: 240,
      pointerId: 82,
    });
    fireEvent.pointerUp(stage, { clientX: 120, clientY: 240, pointerId: 82 });
    await waitFor(() => expect(addCallCount).toBe(2));

    fireEvent.pointerDown(room2, {
      button: 0,
      clientX: 120,
      clientY: 240,
      pointerId: 83,
    });
    fireEvent.pointerMove(stage, {
      clientX: 120,
      clientY: 560,
      pointerId: 83,
    });
    fireEvent.pointerUp(stage, { clientX: 120, clientY: 560, pointerId: 83 });
    // Per R4-08, y=540 stays speculative until add-member + inverse remove-member settle
    expect(savedLayouts.length).toBe(1);
    expect(room2.style.transform).toContain("540px");

    act(() => {
      resolveAdd({
        mountedRefCount: 1,
        revokedRefCount: 0,
        zone: {
          ...makePerfSnapshot().zones![0]!,
          memberRoomIds: ["r1", "r2"],
        },
      });
    });
    // [P1-07 & R4-08] Because room:r2 was dragged out while add-member was in flight,
    // resolving add-member MUST automatically fire the inverse remove-member call
    // AND then promote Y=540 cleanly without ever firing a stale Y=220 layout PUT!
    await waitFor(() => expect(removeCallCount).toBe(1));
    await waitFor(() => expect(savedLayouts.length).toBe(2));
    expect(savedLayouts[1]!.nodes["room:r2"]?.y).toBe(540);
    expect(room2.style.transform).toContain("540px");
  });

  it("[F06, F07, F08, F09, F10, F11, F12, F13, F14, F15, F17, F19] covers viewport flush, zoom-out culling, visibility abort, 2nd-pointer select block, zero-displacement DOM reset, float zoom floor, stage-bounds wire drop, boundary normalization, unoccluded clickable approval pill, active-pointer keyboard guard, mid-drag mounted group member offset, hover re-add, and modifier keys", async () => {
    // [F10] 60 micro-pinches spaced across API/React commits at 0.25 climb smoothly with <0.5px cursor anchor drift
    let vp = { x: -10000, y: 0, zoom: OPS_CANVAS_UI_ZOOM_MIN };
    const anchorScreenX = 400;
    const anchorWorldX = (anchorScreenX - vp.x) / vp.zoom;
    for (let i = 0; i < 60; i += 1) {
      const gesture = classifyWheelGesture({
        ctrlKey: true,
        deltaMode: 0,
        deltaX: 0,
        deltaY: -2,
        metaKey: false,
      });
      if (gesture.kind === "zoom") {
        vp = zoomViewportAroundPoint(
          vp,
          vp.zoom * gesture.factor,
          anchorScreenX,
          300,
        );
        const persisted = clampViewportForApi(vp);
        expect(persisted.zoom).toBeGreaterThan(OPS_CANVAS_UI_ZOOM_MIN);
      }
    }
    expect(vp.zoom).toBeGreaterThan(0.6);
    const driftedScreenX = anchorWorldX * vp.zoom + vp.x;
    expect(Math.abs(driftedScreenX - anchorScreenX)).toBeLessThan(0.5);

    // [F12] Boundary normalization: non-array nodeIds never throw or split strings, numeric handoff roomId never crashes
    expect(safeStringArray(42)).toEqual([]);
    expect(safeStringArray({})).toEqual([]);
    expect(safeStringArray("room:42")).toEqual([]);
    expect(safeStringArray([42, "room:1", null, "room:1"])).toEqual([
      "42",
      "room:1",
    ]);
    const numericRoomNode = {
      blockedBy: [],
      id: "room:42",
      kind: "room" as const,
      roomId: 42 as unknown as string,
      status: "working" as const,
      summary: "Numeric",
      title: "Numeric",
      triggers: [],
      updatedAt: "2026-12-28T10:00:00Z",
    };
    expect(nodeToHandoffSource(numericRoomNode)).toEqual({
      id: "42",
      kind: "room",
    });
    expect(nodeToHandoffTarget(numericRoomNode)).toEqual({
      id: "42",
      kind: "room",
    });

    // [F13] Pure collision-avoidant pill placement shifts off an overlapping card at t=0.5
    const clearPos = findClearWirePillPosition(
      {
        d: "M 100 100 C 350 100, 650 500, 900 500",
        fromX: 100,
        fromY: 100,
        maxX: 900,
        maxY: 500,
        midX: 500,
        midY: 300,
        minX: 100,
        minY: 100,
        p1x: 350,
        p1y: 100,
        p2x: 650,
        p2y: 500,
        toX: 900,
        toY: 500,
        wireId: "hw-clear-test",
      },
      [{ bottom: 374, left: 380, right: 680, top: 230 }],
      88,
      18,
    );
    expect(
      Math.abs(clearPos.x - 500) + Math.abs(clearPos.y - 300),
    ).toBeGreaterThan(60);

    // Integration checks on full OpsCanvasView
    const runtime = createTestTeamHubRuntime();
    const base = makePerfSnapshot();
    const richSnapshot: OpsCanvasSnapshotResponse = {
      ...base,
      handoffWires: [
        ...(base.handoffWires ?? []),
        {
          createdAt: "2026-12-28T10:00:00Z",
          enabled: true,
          handoffPromptTemplate: "Approve deploy",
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
        groups: base.layout.groups.map((g) =>
          g.id === "grp_plain" ? { ...g, nodeIds: ["task:culled-member"] } : g,
        ),
        nodes: {
          ...base.layout.nodes,
          "task:culled-member": { height: 144, width: 300, x: 1520, y: 120 },
          "task:edge-zoom": { height: 144, width: 300, x: 1360, y: 120 },
        },
      },
      nodes: [
        ...base.nodes,
        {
          blockedBy: [],
          id: "task:culled-member",
          kind: "task",
          status: "waiting",
          summary: "Culled member",
          title: "Culled Member",
          triggers: [],
          updatedAt: "2026-12-28T10:00:00Z",
        },
        {
          blockedBy: [],
          id: "task:edge-zoom",
          kind: "task",
          status: "waiting",
          summary: "Edge zoom card",
          title: "Edge Zoom Card",
          triggers: [],
          updatedAt: "2026-12-28T10:00:00Z",
        },
      ],
    };

    const savedLayouts: OpsCanvasSnapshotResponse["layout"][] = [];
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () => richSnapshot,
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/ops-canvas/layout",
      ({ body }) => {
        const layout = body as OpsCanvasSnapshotResponse["layout"];
        savedLayouts.push(layout);
        return { ...layout, updatedAt: "2026-12-28T10:25:00Z", version: 1 };
      },
    );

    const { queryClient, tenantId } = renderPerfCanvas(runtime);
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

    // [F13] Actionable approval pill is elevated (zIndex 26) and directly clickable even while another card is selected
    const room1 = screen.getByTestId("ops-canvas-node-room:r1");
    fireEvent.pointerDown(room1, {
      button: 0,
      clientX: 120,
      clientY: 120,
      pointerId: 90,
    });
    fireEvent.pointerUp(stage, { clientX: 120, clientY: 120, pointerId: 90 });
    const approvalReviewBtn = screen.getByTestId(
      "ops-canvas-handoff-review-hw-approval",
    );
    fireEvent.click(approvalReviewBtn);
    await waitFor(() => {
      expect(
        screen.getByTestId("ops-canvas-handoff-approval-card"),
      ).toBeInTheDocument();
    });
    fireEvent.keyDown(window, { key: "Escape" });

    // [F06] Ctrl-wheel -40 then click/release card 20ms later -> HUD % and live DOM zoom stay in sync!
    const zoomBadge = screen.getByTestId("ops-canvas-zoom-readout");
    act(() => {
      stage.dispatchEvent(
        new WheelEvent("wheel", {
          bubbles: true,
          cancelable: true,
          clientX: 400,
          clientY: 300,
          ctrlKey: true,
          deltaMode: 0,
          deltaY: -40,
        }),
      );
    });
    await new Promise((r) => setTimeout(r, 20));
    fireEvent.pointerDown(room1, {
      button: 0,
      clientX: 120,
      clientY: 120,
      pointerId: 91,
    });
    fireEvent.pointerUp(stage, { clientX: 120, clientY: 120, pointerId: 91 });
    const syncedZoom = Number(stage.getAttribute("data-ops-zoom"));
    expect(zoomBadge.textContent).toContain(`${Math.round(syncedZoom * 100)}%`);

    // Reset zoom to 100% cleanly via center button
    fireEvent.click(screen.getByTestId("ops-canvas-zoom-readout"));
    await new Promise((r) => setTimeout(r, 260));

    // [F08] While pointer 1 drags agent:a1, pressing pointer 2 on task:t1 MUST NOT select task:t1
    const agent1 = screen.getByTestId("ops-canvas-node-agent:a1");
    const task1 = screen.getByTestId("ops-canvas-node-task:t1");
    fireEvent.pointerDown(agent1, {
      button: 0,
      clientX: 480,
      clientY: 120,
      pointerId: 92,
    });
    fireEvent.pointerMove(stage, {
      clientX: 510,
      clientY: 120,
      pointerId: 92,
    });
    fireEvent.pointerDown(task1, {
      button: 0,
      clientX: 820,
      clientY: 120,
      pointerId: 93,
    });
    expect(task1.className).not.toContain("border-app-ink/60");
    // Abort drag cleanly
    fireEvent.keyDown(window, { key: "Escape" });

    // [F08] visibilitychange(hidden) aborts active resize without persisting
    const plainHandle = screen.getByTestId("ops-canvas-group-resize-grp_plain");
    const plainGroupEl = screen.getByTestId("ops-canvas-group-grp_plain");
    const savesBeforeVis = savedLayouts.length;
    fireEvent.pointerDown(plainHandle, {
      button: 0,
      clientX: 460,
      clientY: 320,
      pointerId: 94,
    });
    fireEvent.pointerMove(stage, { clientX: 560, clientY: 320, pointerId: 94 });
    // [F14] Keyboard ArrowRight during active pointer resize is ignored
    fireEvent.keyDown(plainHandle, { key: "ArrowRight" });
    expect(savedLayouts.length).toBe(savesBeforeVis);

    const origHidden = Object.getOwnPropertyDescriptor(document, "hidden");
    Object.defineProperty(document, "hidden", {
      configurable: true,
      value: true,
    });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    if (origHidden) {
      Object.defineProperty(document, "hidden", origHidden);
    } else {
      Object.defineProperty(document, "hidden", {
        configurable: true,
        value: false,
      });
    }
    fireEvent.pointerUp(stage, { clientX: 560, clientY: 320, pointerId: 94 });
    expect(plainGroupEl.style.width).toBe("440px");
    expect(savedLayouts.length).toBe(savesBeforeVis);

    // [F19] Modifier shortcuts (Meta+ArrowLeft) are ignored; assistive click (detail=0) resizes
    plainHandle.focus();
    fireEvent.keyDown(plainHandle, { key: "ArrowLeft", metaKey: true });
    expect(savedLayouts.length).toBe(savesBeforeVis);
    fireEvent.click(plainHandle, { detail: 0 });
    await waitFor(() => expect(savedLayouts.length).toBe(savesBeforeVis + 1));

    // [F09] Dragging group out and returning to origin (0,0) resets DOM synchronously & fires 0 PUTs
    const savesBeforeZero = savedLayouts.length;
    const plainHeader = plainGroupEl.querySelector("header")!;
    fireEvent.pointerDown(plainHeader, {
      button: 0,
      clientX: 440,
      clientY: 500,
      pointerId: 95,
    });
    fireEvent.pointerMove(stage, { clientX: 550, clientY: 560, pointerId: 95 });
    await new Promise((r) => setTimeout(r, 25));
    fireEvent.pointerMove(stage, { clientX: 440, clientY: 500, pointerId: 95 });
    fireEvent.pointerUp(stage, { clientX: 440, clientY: 500, pointerId: 95 });
    expect(plainGroupEl.style.transform).toContain("20px");
    expect(savedLayouts.length).toBe(savesBeforeZero);

    // [F15] Dragging grp_plain left brings previously culled member task:culled-member into view
    // with active imperative offset applied immediately upon mounting!
    expect(
      screen.queryByTestId("ops-canvas-node-task:culled-member"),
    ).toBeNull();
    fireEvent.pointerDown(plainHeader, {
      button: 0,
      clientX: 600,
      clientY: 500,
      pointerId: 96,
    });
    fireEvent.pointerMove(stage, { clientX: 140, clientY: 500, pointerId: 96 });
    await waitFor(() => {
      expect(
        screen.getByTestId("ops-canvas-node-task:culled-member"),
      ).toBeInTheDocument();
    });
    const newlyMountedMember = screen.getByTestId(
      "ops-canvas-node-task:culled-member",
    );
    // Offset is -460px -> 1520 - 460 = 1060px (NOT lagging at pre-drag 1520px!)
    expect(newlyMountedMember.style.transform).toContain("1060px");
    fireEvent.keyDown(window, { key: "Escape" });

    // [F07] Small zoom-out (1.0 -> ~0.85) brings card at X=1360 inside the 1280px stage immediately mid-gesture
    expect(screen.queryByTestId("ops-canvas-node-task:edge-zoom")).toBeNull();
    act(() => {
      stage.dispatchEvent(
        new WheelEvent("wheel", {
          bubbles: true,
          cancelable: true,
          clientX: 0,
          clientY: 0,
          ctrlKey: true,
          deltaMode: 0,
          deltaY: 20,
        }),
      );
    });
    await waitFor(() => {
      expect(
        screen.getByTestId("ops-canvas-node-task:edge-zoom"),
      ).toBeInTheDocument();
    });

    // [F11] Releasing wire drag outside clipped stage rect with empty elementsFromPoint creates 0 wires
    const origElementsFromPoint = document.elementsFromPoint;
    Object.defineProperty(document, "elementsFromPoint", {
      configurable: true,
      value: vi.fn(() => []),
    });
    try {
      const portBtn = screen.getByTestId("ops-canvas-port-agent:a1");
      fireEvent.pointerDown(portBtn, {
        button: 0,
        clientX: 720,
        clientY: 160,
        pointerId: 97,
      });
      fireEvent.pointerMove(stage, {
        clientX: 1500,
        clientY: 160,
        pointerId: 97,
      });
      fireEvent.pointerUp(stage, {
        clientX: 1500,
        clientY: 160,
        pointerId: 97,
      });
      expect(
        screen.queryByTestId("ops-canvas-handoff-config-popover"),
      ).toBeNull();
    } finally {
      Object.defineProperty(document, "elementsFromPoint", {
        configurable: true,
        value: origElementsFromPoint,
      });
    }

    // [F17] Removing hovered node via SSE and re-adding the same ID never revives stale spotlight
    const savedAgentNode = richSnapshot.nodes.find((n) => n.id === "agent:a1")!;
    fireEvent.pointerEnter(agent1);
    expect(agent1).toHaveAttribute("data-ops-node-spotlight", "active");
    act(() => {
      queryClient.setQueryData<OpsCanvasSnapshotResponse>(
        opsCanvasSnapshotQueryKey(tenantId),
        (prev) =>
          prev
            ? { ...prev, nodes: prev.nodes.filter((n) => n.id !== "agent:a1") }
            : prev,
      );
    });
    await waitFor(() =>
      expect(screen.queryByTestId("ops-canvas-node-agent:a1")).toBeNull(),
    );
    act(() => {
      queryClient.setQueryData<OpsCanvasSnapshotResponse>(
        opsCanvasSnapshotQueryKey(tenantId),
        (prev) =>
          prev ? { ...prev, nodes: [...prev.nodes, savedAgentNode] } : prev,
      );
    });
    await waitFor(() => {
      expect(screen.getByTestId("ops-canvas-node-agent:a1")).toHaveAttribute(
        "data-ops-node-spotlight",
        "normal",
      );
    });
  });

  it("[P1-01, P1-05, P2-01, P2-04, P2-05, P2-06, P2-07, P2-08, P2-11, P3-01] covers live SSE zone expansion preview, remount-safe PUT queue, rejected member DOM restore, HUD live-zoom flush, mid-pan pinch continuity, unmeasured tall SSE culling, compact 2nd-pointer click guard, float zoom hydration, off-curve dense pill fallback, and Ctrl+click resize guard", async () => {
    // [P2-11] Dense 20px card gap blocks all on-curve points -> off-curve normal offset finds zero-overlap placement!
    const denseCurve = {
      d: "M 100 200 C 260 200, 440 200, 600 200",
      fromX: 100,
      fromY: 200,
      maxX: 600,
      maxY: 200,
      midX: 350,
      midY: 200,
      minX: 100,
      minY: 200,
      p1x: 260,
      p1y: 200,
      p2x: 440,
      p2y: 200,
      toX: 600,
      toY: 200,
      wireId: "hw-dense",
    };
    const denseObstacles = [
      { bottom: 260, left: 100, right: 340, top: 140 },
      { bottom: 260, left: 360, right: 600, top: 140 },
    ];
    const clearDensePos = findClearWirePillPosition(
      denseCurve,
      denseObstacles,
      78,
      16,
    );
    expect(Math.abs(clearDensePos.y - 200)).toBeGreaterThanOrEqual(48);

    const runtime = createTestTeamHubRuntime();
    const putBodies: OpsCanvasSnapshotResponse["layout"][] = [];
    const putResolvers: Array<
      (layout: OpsCanvasSnapshotResponse["layout"]) => void
    > = [];
    let addMemberCalls = 0;

    const base = makePerfSnapshot();
    const initialSnap: OpsCanvasSnapshotResponse = {
      ...base,
      layout: {
        ...base.layout,
        nodes: {
          ...base.layout.nodes,
          // [P2-06] Unmeasured tall SSE card (height=240, Y=-225 at 2x zoom -> 30px visible!)
          "task:tall-top": { height: 240, width: 300, x: 100, y: -225 },
        },
        viewport: { x: 40, y: 40, zoom: 2 },
      },
      nodes: [
        ...base.nodes,
        {
          blockedBy: [],
          id: "task:tall-top",
          kind: "task",
          status: "waiting",
          summary: "Tall top card",
          title: "Tall Top Card",
          triggers: [],
          updatedAt: "2026-12-28T10:00:00Z",
        },
      ],
    };

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () => initialSnap,
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/ops-canvas/layout",
      ({ body }) => {
        const layout = body as OpsCanvasSnapshotResponse["layout"];
        putBodies.push(layout);
        return new Promise((resolve) => {
          putResolvers.push(resolve);
        });
      },
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/members",
      ({ body }) => {
        addMemberCalls += 1;
        const member = body as { id: string; kind: string };
        return {
          mountedRefCount: 1,
          revokedRefCount: 0,
          zone: {
            ...initialSnap.zones![0]!,
            memberRoomIds: ["r1", member.id],
          },
        };
      },
    );

    const { queryClient, tenantId, view } = renderPerfCanvas(runtime);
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

    // [P2-06] Unmeasured tall SSE card at Y=-225 stays mounted at actual 2x zoom!
    expect(
      screen.getByTestId("ops-canvas-node-task:tall-top"),
    ).toBeInTheDocument();

    // Reset viewport to 1x for subsequent drag assertions
    act(() => {
      queryClient.setQueryData<OpsCanvasSnapshotResponse>(
        opsCanvasSnapshotQueryKey(tenantId),
        (prev) =>
          prev
            ? {
                ...prev,
                layout: {
                  ...prev.layout,
                  viewport: { x: 40, y: 40, zoom: 1 },
                },
              }
            : prev,
      );
    });
    await waitFor(() => {
      expect(screen.getByTestId("ops-canvas-world").style.transform).toContain(
        "scale(1)",
      );
    });

    // [P1-01 & R4-15] Drag room:r2 (y=320) to y=355 (outside Alpha height=360 -> no preview),
    // then SSE expands Alpha Zone height 360 -> 460 mid-drag -> BOTH preview AND rendered zone frame update IMMEDIATELY!
    const room2 = screen.getByTestId("ops-canvas-node-room:r2");
    fireEvent.pointerDown(room2, {
      button: 0,
      clientX: 200,
      clientY: 340,
      pointerId: 101,
    });
    fireEvent.pointerMove(stage, {
      clientX: 200,
      clientY: 375,
      pointerId: 101,
    });
    expect(
      screen.queryByTestId("ops-canvas-zone-drop-enter-pzone_alpha"),
    ).toBeNull();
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
                g.id === "pzone_alpha" ? { ...g, height: 460 } : g,
              ),
            },
          };
        },
      );
    });
    await waitFor(() => {
      expect(
        screen.getByTestId("ops-canvas-zone-drop-enter-pzone_alpha"),
      ).toBeInTheDocument();
      expect(
        screen.getByTestId("ops-canvas-zone-pzone_alpha").style.height,
      ).toBe("460px");
    });
    fireEvent.pointerUp(stage, { clientX: 200, clientY: 375, pointerId: 101 });
    await waitFor(() => expect(addMemberCalls).toBe(1));
    await waitFor(() => expect(putBodies.length).toBe(1));
    act(() => {
      putResolvers[0]!({ ...putBodies[0]!, updatedAt: "2026-12-28T10:30:01Z" });
    });

    // [P2-01] Drag pzone_alpha right +100px while SSE removes agent:a1 (keeping X=420 unchanged)
    // -> releasing MUST synchronously restore agent:a1's DOM transform back to 420px!
    const alphaHeader = screen
      .getByTestId("ops-canvas-zone-pzone_alpha")
      .querySelector("header")!;
    const agent1 = screen.getByTestId("ops-canvas-node-agent:a1");
    fireEvent.pointerDown(alphaHeader, {
      button: 0,
      clientX: 120,
      clientY: 60,
      pointerId: 102,
    });
    fireEvent.pointerMove(stage, { clientX: 220, clientY: 60, pointerId: 102 });
    act(() => {
      queryClient.setQueryData<OpsCanvasSnapshotResponse>(
        opsCanvasSnapshotQueryKey(tenantId),
        (prev) =>
          prev
            ? {
                ...prev,
                zones: (prev.zones ?? []).map((z) =>
                  z.zoneId === "pzone_alpha" ? { ...z, memberAgentIds: [] } : z,
                ),
              }
            : prev,
      );
    });
    fireEvent.pointerUp(stage, { clientX: 220, clientY: 60, pointerId: 102 });
    expect(agent1.style.transform).toContain("420px");
    await waitFor(() => expect(putBodies.length).toBe(2));
    act(() => {
      putResolvers[1]!({ ...putBodies[1]!, updatedAt: "2026-12-28T10:30:02Z" });
    });

    // [P2-05] Background pan + mid-pan pinch + 1px move MUST NOT jump back to pre-pinch pan origin!
    const world = screen.getByTestId("ops-canvas-world");
    fireEvent.pointerDown(stage, {
      button: 0,
      clientX: 1100,
      clientY: 700,
      pointerId: 103,
    });
    fireEvent.pointerMove(stage, {
      clientX: 1120,
      clientY: 720,
      pointerId: 103,
    });
    act(() => {
      stage.dispatchEvent(
        new WheelEvent("wheel", {
          bubbles: true,
          cancelable: true,
          clientX: 400,
          clientY: 300,
          ctrlKey: true,
          deltaMode: 0,
          deltaY: -40,
        }),
      );
    });
    await new Promise((r) => setTimeout(r, 20));
    const postPinchX = Number(
      /translate3d\(([-\d.]+)px/.exec(world.style.transform)?.[1] ?? "NaN",
    );
    fireEvent.pointerMove(stage, {
      clientX: 1121,
      clientY: 720,
      pointerId: 103,
    });
    await new Promise((r) => setTimeout(r, 20));
    const after1pxX = Number(
      /translate3d\(([-\d.]+)px/.exec(world.style.transform)?.[1] ?? "NaN",
    );
    expect(Math.abs(after1pxX - (postPinchX + 1))).toBeLessThan(2);
    fireEvent.pointerUp(stage, { clientX: 1121, clientY: 720, pointerId: 103 });

    // [P2-04] Ctrl-wheel then click HUD New Group 20ms later -> persists live zoom (NOT stale 1.0)!
    act(() => {
      stage.dispatchEvent(
        new WheelEvent("wheel", {
          bubbles: true,
          cancelable: true,
          clientX: 400,
          clientY: 300,
          ctrlKey: true,
          deltaMode: 0,
          deltaY: -25,
        }),
      );
    });
    await new Promise((r) => setTimeout(r, 20));
    const expectedZoom = Number(
      /scale\(([-\d.]+)\)/.exec(world.style.transform)?.[1] ?? "1",
    );
    const putsBeforeGroup = putBodies.length;
    fireEvent.click(screen.getByTestId("ops-canvas-new-group"));
    await waitFor(() => expect(putBodies.length).toBe(putsBeforeGroup + 1));
    expect(
      Math.abs(
        (putBodies[putBodies.length - 1]!.viewport?.zoom ?? 0) - expectedZoom,
      ),
    ).toBeLessThan(0.01);
    await act(async () => {
      putResolvers[putResolvers.length - 1]!({
        ...putBodies[putBodies.length - 1]!,
        updatedAt: "2026-12-28T10:30:03Z",
      });
    });

    // [P2-08 & F17] Hydrating 0.254032 + ArrowDown pan + rounded 0.254 PUT ACK preserves full 0.254032 in DOM!
    act(() => {
      queryClient.setQueryData<OpsCanvasSnapshotResponse>(
        opsCanvasSnapshotQueryKey(tenantId),
        (prev) =>
          prev
            ? {
                ...prev,
                layout: {
                  ...prev.layout,
                  viewport: { x: -10000, y: 0, zoom: 0.254032 },
                },
              }
            : prev,
      );
    });
    await waitFor(() => {
      expect(world.style.transform).toContain("scale(0.254032)");
    });
    fireEvent.keyDown(window, { key: "ArrowDown" });
    await waitFor(() => {
      expect(world.style.transform).toContain("-64px");
      expect(world.style.transform).toContain("scale(0.254032)");
    });
    // Trigger a layout PUT while at 0.254032 and resolve with 4-decimal rounded 0.254 ->
    // DOM transform MUST stay at scale(0.254032) with 0px drift!
    const putsBeforeFloatAck = putBodies.length;
    fireEvent.keyDown(screen.getByTestId("ops-canvas-group-resize-grp_plain"), {
      key: "ArrowRight",
    });
    await waitFor(() => expect(putBodies.length).toBe(putsBeforeFloatAck + 1));
    expect(putBodies[putBodies.length - 1]!.viewport?.zoom).toBe(0.254);
    act(() => {
      putResolvers[putResolvers.length - 1]!({
        ...putBodies[putBodies.length - 1]!,
        updatedAt: "2026-12-28T10:30:03.5Z",
      });
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(world.style.transform).toContain("-64px");
    expect(world.style.transform).toContain("scale(0.254032)");

    // [P3-01] Ctrl-modified zero-detail click on resize handle is ignored (0 PUTs)
    const plainHandle = screen.getByTestId("ops-canvas-group-resize-grp_plain");
    const putsBeforeCtrlClick = putBodies.length;
    fireEvent.click(plainHandle, { ctrlKey: true, detail: 0 });
    expect(putBodies.length).toBe(putsBeforeCtrlClick);

    // [P2-07] Compact mode: pan cards back into view at compact zoom (0.5) so 2nd-pointer click guard runs on visible compact cards!
    act(() => {
      queryClient.setQueryData<OpsCanvasSnapshotResponse>(
        opsCanvasSnapshotQueryKey(tenantId),
        (prev) =>
          prev
            ? {
                ...prev,
                layout: {
                  ...prev.layout,
                  viewport: { x: 40, y: 40, zoom: 0.5 },
                },
              }
            : prev,
      );
    });
    await waitFor(() =>
      expect(screen.getByTestId("ops-canvas-node-agent:a1")).toHaveAttribute(
        "data-ops-node-tier",
        "compact",
      ),
    );
    const compactAgent = screen.getByTestId("ops-canvas-node-agent:a1");
    const compactTask = screen.getByTestId("ops-canvas-node-task:t1");
    fireEvent.pointerDown(compactAgent, {
      button: 0,
      clientX: 450,
      clientY: 120,
      pointerId: 104,
    });
    fireEvent.pointerMove(stage, {
      clientX: 470,
      clientY: 120,
      pointerId: 104,
    });
    const compactTaskBtn = compactTask.querySelector("button")!;
    fireEvent.pointerDown(compactTaskBtn, {
      button: 0,
      clientX: 820,
      clientY: 120,
      pointerId: 105,
    });
    fireEvent.click(compactTaskBtn, { detail: 1 });
    expect(compactTask.className).not.toContain("border-app-ink/60");
    fireEvent.keyDown(window, { key: "Escape" });

    // [P1-05] Remount Tenant A while PUT #1 + queued ArrowRight resize are in flight:
    // ZERO concurrent 2nd PUT, remounted UI preserves pending edits, PUT #1 ack drains PUT #2 with exact width!
    const putsBeforeRemount = putBodies.length;
    const widthBeforeRemountDrag =
      queryClient
        .getQueryData<OpsCanvasSnapshotResponse>(
          opsCanvasSnapshotQueryKey(tenantId),
        )
        ?.layout.groups.find((g) => g.id === "grp_plain")?.width ?? 440;
    fireEvent.pointerDown(plainHandle, {
      button: 0,
      clientX: 460,
      clientY: 320,
      pointerId: 106,
    });
    fireEvent.pointerMove(stage, {
      clientX: 560,
      clientY: 320,
      pointerId: 106,
    });
    fireEvent.pointerUp(stage, { clientX: 560, clientY: 320, pointerId: 106 });
    await waitFor(() => expect(putBodies.length).toBe(putsBeforeRemount + 1));
    const widthAfterDrag =
      putBodies[putBodies.length - 1]!.groups.find((g) => g.id === "grp_plain")
        ?.width ?? widthBeforeRemountDrag;
    expect(widthAfterDrag).toBeGreaterThan(widthBeforeRemountDrag);

    fireEvent.keyDown(plainHandle, { key: "ArrowRight" });
    expect(putBodies.length).toBe(putsBeforeRemount + 1);

    view.unmount();

    render(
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
    await screen.findByTestId("ops-canvas-stage");
    expect(putBodies.length).toBe(putsBeforeRemount + 1);

    act(() => {
      putResolvers[putResolvers.length - 1]!({
        ...putBodies[putBodies.length - 1]!,
        updatedAt: "2026-12-28T10:30:04Z",
      });
    });
    await waitFor(() => expect(putBodies.length).toBe(putsBeforeRemount + 2));
    // Verify second PUT actually carries the queued +24px ArrowRight resize!
    expect(
      putBodies[putBodies.length - 1]!.groups.find((g) => g.id === "grp_plain")
        ?.width,
    ).toBe(widthAfterDrag + 24);
    act(() => {
      putResolvers[putResolvers.length - 1]!({
        ...putBodies[putBodies.length - 1]!,
        updatedAt: "2026-12-28T10:30:05Z",
      });
    });
  });

  it("[R4-11, R4-14, R4-16, R4-17, R4-18, R4-20] covers scoped zone rollback, stream.resync preservation, rejected leave-only DOM restore, Auto-arrange wheel flush, cancelled 2nd-pointer assistive click, and dense vertical/tall pill clearance", async () => {
    // [R4-20] Vertically aligned 300x144 cards with 20px gap -> approval pill (78, 16) clears BOTH cards with 0 overlap!
    const vertCards = [
      { bottom: 144, left: 0, right: 300, top: 0 },
      { bottom: 308, left: 0, right: 300, top: 164 },
    ];
    const vertCurve = {
      d: "M 150 144 C 150 150, 150 158, 150 164",
      fromX: 150,
      fromY: 144,
      maxX: 150,
      maxY: 164,
      midX: 150,
      midY: 154,
      minX: 150,
      minY: 144,
      p1x: 150,
      p1y: 150,
      p2x: 150,
      p2y: 158,
      toX: 150,
      toY: 164,
      wireId: "hw_vert",
    };
    const vertPos = findClearWirePillPosition(vertCurve, vertCards, 78, 16);
    for (const card of vertCards) {
      const overlaps =
        vertPos.x - 78 < card.right &&
        vertPos.x + 78 > card.left &&
        vertPos.y - 16 < card.bottom &&
        vertPos.y + 16 > card.top;
      expect(overlaps).toBe(false);
    }

    // [R4-20] Tall horizontal 300x240 cards with 20px gap -> approval pill clears BOTH cards with 0 overlap!
    const tallCards = [
      { bottom: 240, left: 0, right: 300, top: 0 },
      { bottom: 240, left: 320, right: 620, top: 0 },
    ];
    const tallCurve = {
      d: "M 300 120 C 306 120, 314 120, 320 120",
      fromX: 300,
      fromY: 120,
      maxX: 320,
      maxY: 120,
      midX: 310,
      midY: 120,
      minX: 300,
      minY: 120,
      p1x: 306,
      p1y: 120,
      p2x: 314,
      p2y: 120,
      toX: 320,
      toY: 120,
      wireId: "hw_tall",
    };
    const tallPos = findClearWirePillPosition(tallCurve, tallCards, 78, 16);
    for (const card of tallCards) {
      const overlaps =
        tallPos.x - 78 < card.right &&
        tallPos.x + 78 > card.left &&
        tallPos.y - 16 < card.bottom &&
        tallPos.y + 16 > card.top;
      expect(overlaps).toBe(false);
    }

    // Interactive UI tests for R4-11, R4-14, R4-16, R4-17, R4-18
    const runtime = createTestTeamHubRuntime();
    let getCount = 0;
    const getResolvers: Array<(s: OpsCanvasSnapshotResponse) => void> = [];
    const putBodies: OpsCanvasSnapshotResponse["layout"][] = [];
    const putResolvers: Array<
      (l: OpsCanvasSnapshotResponse["layout"]) => void
    > = [];
    let rejectDeleteMember!: (err: Error) => void;
    let rejectRenameZone!: (err: Error) => void;

    const base = makePerfSnapshot();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () => {
        getCount += 1;
        if (getCount === 1) return base;
        return new Promise((resolve) => {
          getResolvers.push(resolve);
        });
      },
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/ops-canvas/layout",
      ({ body }) => {
        const layout = body as OpsCanvasSnapshotResponse["layout"];
        putBodies.push(layout);
        return new Promise((resolve) => {
          putResolvers.push(resolve);
        });
      },
    );
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/members/{memberKind}/{memberId}",
      () =>
        new Promise((_resolve, reject) => {
          rejectDeleteMember = reject;
        }),
    );
    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}",
      () =>
        new Promise((_resolve, reject) => {
          rejectRenameZone = reject;
        }),
    );

    const { queryClient, tenantId } = renderPerfCanvas(runtime);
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

    // [R4-16] Drag confirmed Alpha member room:r1 (Y=80) outside to Y=550, reject DELETE ->
    // DOM transform MUST revert cleanly back to 80px and emit 0 layout PUTs!
    const room1 = screen.getByTestId("ops-canvas-node-room:r1");
    expect(room1.style.transform).toContain("80px");
    fireEvent.pointerDown(room1, {
      button: 0,
      clientX: 120,
      clientY: 100,
      pointerId: 201,
    });
    fireEvent.pointerMove(stage, {
      clientX: 120,
      clientY: 570,
      pointerId: 201,
    });
    fireEvent.pointerUp(stage, { clientX: 120, clientY: 570, pointerId: 201 });
    await waitFor(() => expect(rejectDeleteMember).toBeDefined());
    expect(putBodies.length).toBe(0);
    act(() => {
      rejectDeleteMember(new Error("DELETE forbidden"));
    });
    await waitFor(() => {
      expect(room1.style.transform).toContain("80px");
    });
    expect(putBodies.length).toBe(0);

    // [R4-11] Optimistic zone rename rejected AFTER task:t1 800->900 layout PUT ACKs ->
    // zone title rolls back while task:t1 stays at 900 (NEVER reverted to 800)!
    const alphaRenameBtn = screen.getByTestId(
      "ops-canvas-zone-rename-pzone_alpha",
    );
    fireEvent.click(alphaRenameBtn);
    const renameInput = screen.getByDisplayValue("Alpha Zone");
    fireEvent.change(renameInput, {
      target: { value: "Alpha Failing Rename" },
    });
    fireEvent.keyDown(renameInput, { key: "Enter" });
    await waitFor(() => expect(rejectRenameZone).toBeDefined());

    const task1 = screen.getByTestId("ops-canvas-node-task:t1");
    fireEvent.pointerDown(task1, {
      button: 0,
      clientX: 840,
      clientY: 100,
      pointerId: 202,
    });
    fireEvent.pointerMove(stage, {
      clientX: 940,
      clientY: 100,
      pointerId: 202,
    });
    fireEvent.pointerUp(stage, { clientX: 940, clientY: 100, pointerId: 202 });
    await waitFor(() => expect(putBodies.length).toBe(1));
    expect(putBodies[0]!.nodes["task:t1"]?.x).toBe(900);
    act(() => {
      putResolvers[0]!({ ...putBodies[0]!, updatedAt: "2026-12-28T10:40:01Z" });
    });
    await new Promise((r) => setTimeout(r, 20));

    act(() => {
      rejectRenameZone(new Error("rename 500"));
    });
    await waitFor(() => {
      const cached = queryClient.getQueryData<OpsCanvasSnapshotResponse>(
        opsCanvasSnapshotQueryKey(tenantId),
      );
      expect(
        cached?.zones?.find((z) => z.zoneId === "pzone_alpha")?.title,
      ).toBe("Alpha Zone");
      expect(cached?.layout.nodes["task:t1"]?.x).toBe(900);
    });

    // Drain any held GETs from prior sub-scenarios before starting [R4-14]
    while (getResolvers.length > 0) {
      const r = getResolvers.shift()!;
      act(() => {
        r(
          queryClient.getQueryData<OpsCanvasSnapshotResponse>(
            opsCanvasSnapshotQueryKey(tenantId),
          ) ?? base,
        );
      });
    }
    await new Promise((r) => setTimeout(r, 20));

    // [R4-14 & Idle-SSE] Layout-critical SSE stream.resync holds an immediate
    // drag until the resync GET resolves (0 premature PUTs), and a stream.resync
    // arriving during an active PUT replays a post-write replacement GET!
    const getsBeforeResync = getCount;
    act(() => {
      runtime.events.emitSignal({ type: "stream.resync" });
    });
    // Wait for 250ms SSE debounce to start GET
    await waitFor(() => expect(getCount).toBe(getsBeforeResync + 1));
    // Start a layout drag while that layout-critical resync GET is still in flight ->
    // Idle-SSE alignment holds PUT until GET resolves!
    fireEvent.pointerDown(task1, {
      button: 0,
      clientX: 940,
      clientY: 100,
      pointerId: 203,
    });
    fireEvent.pointerMove(stage, {
      clientX: 960,
      clientY: 100,
      pointerId: 203,
    });
    fireEvent.pointerUp(stage, { clientX: 960, clientY: 100, pointerId: 203 });
    await new Promise((r) => setTimeout(r, 20));
    expect(putBodies.length).toBe(1);
    // Resolve pending resync GET -> PUT #2 dispatches immediately!
    while (getResolvers.length > 0) {
      const r = getResolvers.shift()!;
      act(() => {
        r(
          queryClient.getQueryData<OpsCanvasSnapshotResponse>(
            opsCanvasSnapshotQueryKey(tenantId),
          ) ?? base,
        );
      });
    }
    await waitFor(() => expect(putBodies.length).toBe(2));
    // Emit stream.resync WHILE PUT #2 is in flight -> post-write replacement GET fires!
    act(() => {
      runtime.events.emitSignal({ type: "stream.resync" });
    });
    act(() => {
      putResolvers[1]!({ ...putBodies[1]!, updatedAt: "2026-12-28T10:40:02Z" });
    });
    await waitFor(() =>
      expect(getCount).toBeGreaterThanOrEqual(getsBeforeResync + 2),
    );
    while (getResolvers.length > 0) {
      const r = getResolvers.shift()!;
      act(() => {
        r(
          queryClient.getQueryData<OpsCanvasSnapshotResponse>(
            opsCanvasSnapshotQueryKey(tenantId),
          ) ?? base,
        );
      });
    }
    await new Promise((r) => setTimeout(r, 20));

    // [R4-17] Ctrl-wheel -40 -> wait 24ms -> click Auto-arrange -> MUST save fit viewport (NOT wheel zoom ~1.377)!
    const putsBeforeArrange = putBodies.length;
    act(() => {
      stage.dispatchEvent(
        new WheelEvent("wheel", {
          bubbles: true,
          cancelable: true,
          clientX: 400,
          clientY: 300,
          ctrlKey: true,
          deltaMode: 0,
          deltaY: -40,
        }),
      );
    });
    await new Promise((r) => setTimeout(r, 24));
    fireEvent.click(screen.getByTestId("ops-canvas-auto-arrange"));
    await waitFor(() => expect(putBodies.length).toBe(putsBeforeArrange + 1));
    const savedArrangeZoom =
      putBodies[putBodies.length - 1]!.viewport?.zoom ?? 0;
    expect(savedArrangeZoom).toBeLessThan(1.2);
    await act(async () => {
      putResolvers[putResolvers.length - 1]!({
        ...putBodies[putBodies.length - 1]!,
        updatedAt: "2026-12-28T10:40:03Z",
      });
    });

    // [R4-18] Cancelled secondary pointer MUST NOT swallow the next assistive click(detail=0)!
    act(() => {
      queryClient.setQueryData<OpsCanvasSnapshotResponse>(
        opsCanvasSnapshotQueryKey(tenantId),
        (prev) =>
          prev
            ? {
                ...prev,
                layout: {
                  ...prev.layout,
                  viewport: { x: 40, y: 40, zoom: 0.5 },
                },
              }
            : prev,
      );
    });
    await waitFor(() =>
      expect(screen.getByTestId("ops-canvas-node-agent:a1")).toHaveAttribute(
        "data-ops-node-tier",
        "compact",
      ),
    );
    const compactAgent = screen.getByTestId("ops-canvas-node-agent:a1");
    const compactTask = screen.getByTestId("ops-canvas-node-task:t1");
    const compactTaskBtn = compactTask.querySelector("button")!;
    fireEvent.pointerDown(compactAgent, {
      button: 0,
      clientX: 450,
      clientY: 120,
      pointerId: 204,
    });
    fireEvent.pointerDown(compactTaskBtn, {
      button: 0,
      clientX: 820,
      clientY: 120,
      pointerId: 205,
    });
    fireEvent.pointerCancel(stage, { pointerId: 205 });
    fireEvent.pointerCancel(stage, { pointerId: 204 });
    // Next assistive activation (detail === 0) MUST select compactTask cleanly!
    fireEvent.click(compactTaskBtn, { detail: 0 });
    expect(compactTask.className).toContain("border-app-ink/60");
  });

  it("[F04, F08, F10, F11, F12, F13, F15, F16] closes StrictMode store splitting, speculative zone PUT leaks, repeated overlap ordinary-group drops, delete/archive frame preservation, field-scoped rename rollback, active-flight Auto-arrange, dense 320x164 pill escape, and visible-stage pill preference", async () => {
    // [F15] Dense 320x164 grid (-3..3 x -3..4) with vacant cell (320, 492) -> 0-overlap placement!
    const denseGridObstacles: Array<{
      readonly left: number;
      readonly right: number;
      readonly top: number;
      readonly bottom: number;
    }> = [];
    for (let gx = -3; gx <= 3; gx += 1) {
      for (let gy = -3; gy <= 4; gy += 1) {
        const x = gx * 320;
        const y = gy * 164;
        if (x === 320 && y === 492) continue;
        denseGridObstacles.push({
          bottom: y + 144,
          left: x,
          right: x + 300,
          top: y,
        });
      }
    }
    const denseCurve = {
      d: "M 150 144 C 150 150, 150 158, 150 164",
      fromX: 150,
      fromY: 144,
      maxX: 150,
      maxY: 164,
      midX: 150,
      midY: 154,
      minX: 150,
      minY: 144,
      p1x: 150,
      p1y: 150,
      p2x: 150,
      p2y: 158,
      toX: 150,
      toY: 164,
      wireId: "hw_dense",
    };
    const densePos = findClearWirePillPosition(
      denseCurve,
      denseGridObstacles,
      78,
      16,
    );
    for (const rect of denseGridObstacles) {
      const overlaps =
        densePos.x - 78 < rect.right &&
        densePos.x + 78 > rect.left &&
        densePos.y - 16 < rect.bottom &&
        densePos.y + 16 > rect.top;
      expect(overlaps).toBe(false);
    }

    // [F16] Cards at (0,0) & (0,164) with viewport (0,0,1) stage [0..1200, 0..800] ->
    // MUST pick visible (150, 333) strictly inside stageBounds (NOT clipped (150, -25))!
    const topEdgeObstacles = [
      { bottom: 144, left: 0, right: 300, top: 0 },
      { bottom: 308, left: 0, right: 300, top: 164 },
    ];
    const stageBounds = { maxX: 1200, maxY: 800, minX: 0, minY: 0 };
    const visiblePos = findClearWirePillPosition(
      denseCurve,
      topEdgeObstacles,
      78,
      16,
      stageBounds,
    );
    expect(visiblePos.y - 16).toBeGreaterThanOrEqual(stageBounds.minY);
    expect(visiblePos.y + 16).toBeLessThanOrEqual(stageBounds.maxY);
    expect(visiblePos.x - 78).toBeGreaterThanOrEqual(stageBounds.minX);
    expect(visiblePos.x + 78).toBeLessThanOrEqual(stageBounds.maxX);
    for (const rect of topEdgeObstacles) {
      const overlaps =
        visiblePos.x - 78 < rect.right &&
        visiblePos.x + 78 > rect.left &&
        visiblePos.y - 16 < rect.bottom &&
        visiblePos.y + 16 > rect.top;
      expect(overlaps).toBe(false);
    }

    // [F04, F08, F10, F11, F12, F13] Real React 19 <StrictMode> warm-cache mount!
    const tenantId = "tenant-r6-strict";
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const base = makePerfSnapshot();
    // Pre-warm cache before mounting under <StrictMode> (reproduces exact F04 condition!)
    queryClient.setQueryData(opsCanvasSnapshotQueryKey(tenantId), base);
    recordQuerySnapshotTokenProvenance(queryClient, tenantId, base, {
      kind: "tokenless",
    });

    const putBodies: OpsCanvasSnapshotResponse["layout"][] = [];
    const putResolvers: Array<
      (l: OpsCanvasSnapshotResponse["layout"]) => void
    > = [];
    const postHandlers: Array<{
      resolve: (v: unknown) => void;
      reject: (e: Error) => void;
    }> = [];
    let archiveZoneReject!: (err: Error) => void;
    let patchZoneReject!: (err: Error) => void;
    const getResolvers: Array<(snap: OpsCanvasSnapshotResponse) => void> = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () =>
        new Promise((resolve) => {
          getResolvers.push(resolve);
        }),
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/ops-canvas/layout",
      ({ body }) => {
        const layout = body as OpsCanvasSnapshotResponse["layout"];
        putBodies.push(layout);
        return new Promise((resolve) => {
          putResolvers.push(resolve);
        });
      },
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/members",
      () =>
        new Promise((resolve, reject) => {
          postHandlers.push({ reject, resolve });
        }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/archive",
      () =>
        new Promise((_resolve, reject) => {
          archiveZoneReject = reject;
        }),
    );
    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}",
      () =>
        new Promise((_resolve, reject) => {
          patchZoneReject = reject;
        }),
    );

    const renderStrict = () =>
      render(
        <StrictMode>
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
                        <OpsCanvasView
                          StudioApprovalDrawer={StubApprovalDrawer}
                        />
                      }
                      path="/t/:tenantId/studio"
                    />
                  </Routes>
                </MemoryRouter>
              </InterfaceContext.Provider>
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );

    renderStrict();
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

    // [F04] Delayed GET started before PUT under StrictMode warm-cache mount MUST NOT overwrite 900 with 800!
    void queryClient.invalidateQueries({
      exact: true,
      queryKey: opsCanvasSnapshotQueryKey(tenantId),
    });
    await waitFor(() => expect(getResolvers.length).toBeGreaterThanOrEqual(1));
    const prePutGetResolver = getResolvers[0]!;
    const task1 = screen.getByTestId("ops-canvas-node-task:t1");
    fireEvent.pointerDown(task1, {
      button: 0,
      clientX: 840,
      clientY: 100,
      pointerId: 301,
    });
    fireEvent.pointerMove(stage, {
      clientX: 940,
      clientY: 100,
      pointerId: 301,
    });
    fireEvent.pointerUp(stage, { clientX: 940, clientY: 100, pointerId: 301 });
    await waitFor(() => expect(putBodies.length).toBe(1));
    expect(putBodies[0]!.nodes["task:t1"]?.x).toBe(900);
    act(() => {
      putResolvers[0]!({ ...putBodies[0]!, updatedAt: "2026-12-28T12:00:01Z" });
    });
    await new Promise((r) => setTimeout(r, 20));
    act(() => {
      prePutGetResolver(base);
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(
      queryClient.getQueryData<OpsCanvasSnapshotResponse>(
        opsCanvasSnapshotQueryKey(tenantId),
      )?.layout.nodes["task:t1"]?.x,
    ).toBe(900);
    // Resolve any follow-up post-PUT resync GET with the committed 900 state
    for (let i = 1; i < getResolvers.length; i += 1) {
      act(() => {
        getResolvers[i]!({
          ...base,
          layout: {
            ...base.layout,
            nodes: {
              ...base.layout.nodes,
              "task:t1": { ...base.layout.nodes["task:t1"]!, x: 900 },
            },
          },
        });
      });
    }

    // [F08] Drop room:r2 into Alpha (POST held) then drag Alpha +100px ->
    // PUT MUST NOT include speculative room:r2 in Alpha's persisted nodeIds!
    const room2 = screen.getByTestId("ops-canvas-node-room:r2");
    fireEvent.pointerDown(room2, {
      button: 0,
      clientX: 120,
      clientY: 340,
      pointerId: 302,
    });
    fireEvent.pointerMove(stage, {
      clientX: 120,
      clientY: 240,
      pointerId: 302,
    });
    fireEvent.pointerUp(stage, { clientX: 120, clientY: 240, pointerId: 302 });
    await waitFor(() => expect(postHandlers.length).toBe(1));

    const alphaHeader = screen
      .getByTestId("ops-canvas-zone-pzone_alpha")
      .querySelector("header")!;
    const putsBeforeZoneDrag = putBodies.length;
    fireEvent.pointerDown(alphaHeader, {
      button: 0,
      clientX: 120,
      clientY: 60,
      pointerId: 303,
    });
    fireEvent.pointerMove(stage, { clientX: 220, clientY: 60, pointerId: 303 });
    fireEvent.pointerUp(stage, { clientX: 220, clientY: 60, pointerId: 303 });
    await waitFor(() => expect(putBodies.length).toBe(putsBeforeZoneDrag + 1));
    expect(
      putBodies[putBodies.length - 1]!.groups.find(
        (g) => g.id === "pzone_alpha",
      )?.nodeIds,
    ).not.toContain("room:r2");
    act(() => {
      putResolvers[putResolvers.length - 1]!({
        ...putBodies[putBodies.length - 1]!,
        updatedAt: "2026-12-28T12:00:02Z",
      });
      postHandlers[0]!.reject(new Error("rejected"));
    });
    await new Promise((r) => setTimeout(r, 20));

    // [F10] Repeated drops 320 -> 220 -> 200 inside overlapping Alpha + grp_plain while POST held ->
    // accepting POST MUST save Y=200 WITH room:r2 in grp_plain.nodeIds!
    fireEvent.pointerDown(room2, {
      button: 0,
      clientX: 120,
      clientY: 340,
      pointerId: 304,
    });
    fireEvent.pointerMove(stage, {
      clientX: 120,
      clientY: 240,
      pointerId: 304,
    });
    fireEvent.pointerUp(stage, { clientX: 120, clientY: 240, pointerId: 304 });
    await waitFor(() => expect(postHandlers.length).toBe(2));

    fireEvent.pointerDown(room2, {
      button: 0,
      clientX: 120,
      clientY: 240,
      pointerId: 305,
    });
    fireEvent.pointerMove(stage, {
      clientX: 120,
      clientY: 220,
      pointerId: 305,
    });
    fireEvent.pointerUp(stage, { clientX: 120, clientY: 220, pointerId: 305 });
    const putsBeforeF10Resolve = putBodies.length;
    act(() => {
      postHandlers[1]!.resolve({
        mountedRefCount: 1,
        revokedRefCount: 0,
        zone: { ...base.zones![0]!, memberRoomIds: ["r1", "r2"] },
      });
    });
    await waitFor(() =>
      expect(putBodies.length).toBe(putsBeforeF10Resolve + 1),
    );
    const f10Put = putBodies[putBodies.length - 1]!;
    expect(f10Put.nodes["room:r2"]?.y).toBe(200);
    expect(f10Put.groups.find((g) => g.id === "grp_plain")?.nodeIds).toContain(
      "room:r2",
    );
    act(() => {
      putResolvers[putResolvers.length - 1]!({
        ...f10Put,
        updatedAt: "2026-12-28T12:00:03Z",
      });
    });
    await new Promise((r) => setTimeout(r, 20));

    // [F12] Title-only zone rename PATCH held -> SSE updates title="newer" & color="#FF0000" ->
    // reject PATCH MUST preserve BOTH title="newer" AND color="#FF0000"!
    fireEvent.click(screen.getByTestId("ops-canvas-zone-rename-pzone_alpha"));
    const renameInput = screen.getByDisplayValue("Alpha Zone");
    fireEvent.change(renameInput, { target: { value: "Alpha Optimistic" } });
    fireEvent.keyDown(renameInput, { key: "Enter" });
    await waitFor(() => expect(patchZoneReject).toBeDefined());
    act(() => {
      queryClient.setQueryData<OpsCanvasSnapshotResponse>(
        opsCanvasSnapshotQueryKey(tenantId),
        (curr) =>
          curr
            ? {
                ...curr,
                zones: (curr.zones ?? []).map((z) =>
                  z.zoneId === "pzone_alpha"
                    ? { ...z, color: "#FF0000", title: "newer" }
                    : z,
                ),
              }
            : curr,
      );
    });
    act(() => {
      patchZoneReject(new Error("rename failed"));
    });
    await new Promise((r) => setTimeout(r, 20));
    const afterF12Alpha = queryClient
      .getQueryData<OpsCanvasSnapshotResponse>(
        opsCanvasSnapshotQueryKey(tenantId),
      )
      ?.zones?.find((z) => z.zoneId === "pzone_alpha");
    expect(afterF12Alpha?.title).toBe("newer");
    expect(afterF12Alpha?.color).toBe("#FF0000");

    // Drain any held GETs from prior sub-scenarios before starting [F11]
    while (getResolvers.length > 0) {
      const r = getResolvers.shift()!;
      act(() => {
        r(
          queryClient.getQueryData<OpsCanvasSnapshotResponse>(
            opsCanvasSnapshotQueryKey(tenantId),
          ) ?? base,
        );
      });
    }
    await new Promise((r) => setTimeout(r, 20));

    // [F11] Saved Alpha frame (X=140 from earlier drag) + held optimistic archive + acked task move +
    // reject archive -> restores Alpha WITH saved X=140 frame (NOT synthesized X=16) while task stays moved!
    const alphaSavedXBeforeArchive = queryClient
      .getQueryData<OpsCanvasSnapshotResponse>(
        opsCanvasSnapshotQueryKey(tenantId),
      )
      ?.layout.groups.find((g) => g.id === "pzone_alpha")?.x;
    expect(alphaSavedXBeforeArchive).toBe(140);
    fireEvent.click(screen.getByTestId("ops-canvas-zone-settings-pzone_alpha"));
    await screen.findByTestId("ops-canvas-zone-inspector");
    fireEvent.click(screen.getByTestId("ops-canvas-zone-inspector-archive"));
    const confirmArchiveBtn = within(
      await screen.findByRole("dialog"),
    ).getByRole("button", {
      name: "Archive zone",
    });
    fireEvent.click(confirmArchiveBtn);
    await waitFor(() => expect(archiveZoneReject).toBeDefined());
    // Move unrelated task while archive is in flight & ACK it
    const putsDuringArchive = putBodies.length;
    fireEvent.pointerDown(task1, {
      button: 0,
      clientX: 940,
      clientY: 100,
      pointerId: 306,
    });
    fireEvent.pointerMove(stage, {
      clientX: 980,
      clientY: 100,
      pointerId: 306,
    });
    fireEvent.pointerUp(stage, {
      clientX: 980,
      clientY: 100,
      pointerId: 306,
    });
    await waitFor(() => expect(putBodies.length).toBe(putsDuringArchive + 1));
    // Saved Alpha frame MUST stay in the layout PUT payload until archive confirms!
    expect(
      putBodies[putBodies.length - 1]!.groups.find(
        (g) => g.id === "pzone_alpha",
      )?.x,
    ).toBe(140);
    act(() => {
      putResolvers[putResolvers.length - 1]!({
        ...putBodies[putBodies.length - 1]!,
        updatedAt: "2026-12-28T12:00:04Z",
      });
    });
    await new Promise((r) => setTimeout(r, 20));
    act(() => {
      archiveZoneReject(new Error("archive failed"));
    });
    await new Promise((r) => setTimeout(r, 20));
    const afterF11Cache = queryClient.getQueryData<OpsCanvasSnapshotResponse>(
      opsCanvasSnapshotQueryKey(tenantId),
    );
    expect(afterF11Cache?.zones?.some((z) => z.zoneId === "pzone_alpha")).toBe(
      true,
    );
    expect(
      afterF11Cache?.layout.groups.find((g) => g.id === "pzone_alpha")?.x,
    ).toBe(140);
    expect(afterF11Cache?.layout.nodes["task:t1"]?.x).toBe(940);
    const closeInspectorBtn = screen.queryByTestId(
      "ops-canvas-zone-inspector-close",
    );
    if (closeInspectorBtn) fireEvent.click(closeInspectorBtn);

    // [F13] Click Zoom In (starts active camera flight) -> immediately click Auto-arrange before next frame ->
    // MUST persist the computed fit viewport (NOT old (40, 40, 1))!
    const putsBeforeF13 = putBodies.length;
    fireEvent.click(screen.getByTestId("ops-canvas-zoom-in"));
    fireEvent.click(screen.getByTestId("ops-canvas-auto-arrange"));
    await waitFor(() => expect(putBodies.length).toBe(putsBeforeF13 + 1));
    const f13Vp = putBodies[putBodies.length - 1]!.viewport!;
    expect(f13Vp.zoom).not.toBe(1);
    expect(f13Vp.zoom).toBeLessThan(1.05);
    act(() => {
      putResolvers[putResolvers.length - 1]!({
        ...putBodies[putBodies.length - 1]!,
        updatedAt: "2026-12-28T12:00:05Z",
      });
    });
  });

  it("[R6-03, R6-06, R6-07] mounted view holds queue exclusively across stream.resync, advances held archive frame across intervening move PUT, and preserves entering POST placement across rejected optimistic archive", async () => {
    const runtime = createTestTeamHubRuntime();
    const base = makePerfSnapshot();
    const initialSnap: OpsCanvasSnapshotResponse = {
      ...base,
      layout: {
        ...base.layout,
        groups: [
          {
            color: "#3b82f6",
            height: 260,
            id: "pzone_alpha",
            label: "Alpha Zone",
            nodeIds: ["room:r1"],
            width: 460,
            x: 40,
            y: 40,
          },
          {
            color: "#6366f1",
            height: 260,
            id: "grp_plain",
            label: "Plain Group",
            nodeIds: ["room:r1"],
            width: 440,
            x: 560,
            y: 40,
          },
        ],
        nodes: {
          "room:r1": { height: 144, width: 300, x: 80, y: 110 },
          "room:r2": { height: 144, width: 300, x: 80, y: 560 },
          "task:t1": { height: 144, width: 300, x: 800, y: 80 },
        },
        viewport: { x: 0, y: 0, zoom: 1 },
      },
      nodes: [
        base.nodes[0]!,
        {
          blockedBy: [],
          id: "room:r2",
          kind: "room",
          roomId: "r2",
          status: "working",
          summary: "Room 2",
          title: "Room 2",
          triggers: [],
          updatedAt: "2026-12-28T10:00:00Z",
        },
        {
          blockedBy: [],
          id: "task:t1",
          kind: "task",
          status: "waiting",
          summary: "Task 1",
          title: "Task 1",
          triggers: [],
          updatedAt: "2026-12-28T10:00:00Z",
        },
      ],
      zones: [
        {
          archivedAt: undefined,
          color: "#3b82f6",
          createdAt: "2026-12-28T10:00:00Z",
          memberAgentIds: [],
          memberRoomIds: ["r1"],
          mountedSlotCount: 1,
          paused: false,
          sharedWikiRefs: [],
          title: "Alpha Zone",
          updatedAt: "2026-12-28T10:00:00Z",
          zoneId: "pzone_alpha",
        },
      ],
    };

    let getCount = 0;
    const heldResyncGets: Array<(snap: OpsCanvasSnapshotResponse) => void> = [];
    const putBodies: OpsCanvasSnapshotResponse["layout"][] = [];
    const putResolvers: Array<
      (layout: OpsCanvasSnapshotResponse["layout"]) => void
    > = [];
    const postHandlers: Array<(res: unknown) => void> = [];
    const archiveRejects: Array<(err: Error) => void> = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () => {
        getCount += 1;
        if (getCount === 1) return initialSnap;
        return new Promise((resolve) => {
          heldResyncGets.push(resolve);
        });
      },
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/ops-canvas/layout",
      ({ body }) => {
        const layout = body as OpsCanvasSnapshotResponse["layout"];
        putBodies.push(layout);
        return new Promise((resolve) => {
          putResolvers.push(resolve);
        });
      },
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/members",
      () =>
        new Promise((resolve) => {
          postHandlers.push(resolve);
        }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/archive",
      () =>
        new Promise((_resolve, reject) => {
          archiveRejects.push(reject);
        }),
    );

    const { queryClient, tenantId } = renderPerfCanvas(runtime);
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
    const store = getOpsCanvasTenantSyncStore(queryClient, tenantId);

    // [R6-03] Mounted view MUST NOT bypass pending stream.resync refresh!
    const task1 = await screen.findByTestId("ops-canvas-node-task:t1");
    fireEvent.pointerDown(task1, {
      button: 0,
      clientX: 820,
      clientY: 100,
      pointerId: 401,
    });
    fireEvent.pointerMove(stage, {
      clientX: 920,
      clientY: 100,
      pointerId: 401,
    });
    fireEvent.pointerUp(stage, { clientX: 920, clientY: 100, pointerId: 401 });
    await waitFor(() => expect(putBodies.length).toBe(1));
    expect(putBodies[0]!.nodes["task:t1"]?.x).toBe(900);

    // Mark stream.resync while PUT #1 is held, then queue task move to 950
    store.markPendingResync();
    fireEvent.pointerDown(task1, {
      button: 0,
      clientX: 920,
      clientY: 100,
      pointerId: 402,
    });
    fireEvent.pointerMove(stage, {
      clientX: 970,
      clientY: 100,
      pointerId: 402,
    });
    fireEvent.pointerUp(stage, { clientX: 970, clientY: 100, pointerId: 402 });

    // ACK PUT #1 -> resync GET must start and PUT #2 MUST WAIT (no bypass!)
    act(() => {
      putResolvers[0]!({ ...putBodies[0]!, updatedAt: "2026-12-28T13:01:00Z" });
    });
    await waitFor(() => expect(heldResyncGets.length).toBe(1));
    await new Promise((r) => setTimeout(r, 30));
    expect(putBodies.length).toBe(1);

    // Resolve resync GET with remote grp_plain width=580 -> PUT #2 sends 950 & 580!
    act(() => {
      heldResyncGets[0]!({
        ...initialSnap,
        layout: {
          ...initialSnap.layout,
          groups: initialSnap.layout.groups.map((g) =>
            g.id === "grp_plain" ? { ...g, width: 580 } : g,
          ),
          nodes: {
            ...initialSnap.layout.nodes,
            "task:t1": { height: 144, width: 300, x: 900, y: 80 },
          },
        },
        revision: "rev-r603-mounted",
      });
    });
    await waitFor(() => expect(putBodies.length).toBe(2));
    expect(putBodies[1]!.nodes["task:t1"]?.x).toBe(950);
    expect(putBodies[1]!.groups.find((g) => g.id === "grp_plain")?.width).toBe(
      580,
    );
    act(() => {
      putResolvers[1]!({ ...putBodies[1]!, updatedAt: "2026-12-28T13:01:01Z" });
    });
    await new Promise((r) => setTimeout(r, 20));

    // [R6-06] Move Alpha 40->140 (hold PUT) -> start archive (captures old 40) ->
    // ACK move 140 -> move task to 990 (PUT MUST send Alpha 140!) -> reject archive ->
    // Alpha stays at 140 (NEVER reverts to 40)!
    const alphaHeader = screen
      .getByTestId("ops-canvas-zone-pzone_alpha")
      .querySelector("header")!;
    fireEvent.pointerDown(alphaHeader, {
      button: 0,
      clientX: 60,
      clientY: 50,
      pointerId: 403,
    });
    fireEvent.pointerMove(stage, {
      clientX: 160,
      clientY: 50,
      pointerId: 403,
    });
    fireEvent.pointerUp(stage, { clientX: 160, clientY: 50, pointerId: 403 });
    await waitFor(() => expect(putBodies.length).toBe(3));
    expect(putBodies[2]!.groups.find((g) => g.id === "pzone_alpha")?.x).toBe(
      140,
    );

    // Start optimistic archive while move 140 PUT is still held
    fireEvent.click(screen.getByTestId("ops-canvas-zone-settings-pzone_alpha"));
    await screen.findByTestId("ops-canvas-zone-inspector");
    fireEvent.click(screen.getByTestId("ops-canvas-zone-inspector-archive"));
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", {
        name: "Archive zone",
      }),
    );
    await waitFor(() => expect(archiveRejects.length).toBe(1));

    // ACK move 140 PUT -> held lifecycle frame advances from 40 to 140!
    act(() => {
      putResolvers[2]!({ ...putBodies[2]!, updatedAt: "2026-12-28T13:01:02Z" });
    });
    await new Promise((r) => setTimeout(r, 20));

    // Move task to 990 while archive is still in flight -> PUT MUST send Alpha 140!
    fireEvent.pointerDown(task1, {
      button: 0,
      clientX: 970,
      clientY: 100,
      pointerId: 404,
    });
    fireEvent.pointerMove(stage, {
      clientX: 1010,
      clientY: 100,
      pointerId: 404,
    });
    fireEvent.pointerUp(stage, { clientX: 1010, clientY: 100, pointerId: 404 });
    await waitFor(() => expect(putBodies.length).toBe(4));
    expect(putBodies[3]!.groups.find((g) => g.id === "pzone_alpha")?.x).toBe(
      140,
    );
    act(() => {
      putResolvers[3]!({ ...putBodies[3]!, updatedAt: "2026-12-28T13:01:03Z" });
    });
    await new Promise((r) => setTimeout(r, 20));

    // Reject archive -> Alpha restores at 140 (NOT 40)!
    act(() => {
      archiveRejects[0]!(new Error("archive failed"));
    });
    await waitFor(() =>
      expect(
        queryClient
          .getQueryData<OpsCanvasSnapshotResponse>(
            opsCanvasSnapshotQueryKey(tenantId),
          )
          ?.zones?.some((z) => z.zoneId === "pzone_alpha"),
      ).toBe(true),
    );
    expect(
      queryClient
        .getQueryData<OpsCanvasSnapshotResponse>(
          opsCanvasSnapshotQueryKey(tenantId),
        )
        ?.layout.groups.find((g) => g.id === "pzone_alpha")?.x,
    ).toBe(140);

    // [R6-07] Hold entering POST Alpha -> optimistically archive Alpha -> reject archive ->
    // accept POST Alpha -> placement PUT MUST fire and move room:r2 inside Alpha!
    const room2 = screen.getByTestId("ops-canvas-node-room:r2");
    fireEvent.pointerDown(room2, {
      button: 0,
      clientX: 180,
      clientY: 580,
      pointerId: 405,
    });
    fireEvent.pointerMove(stage, {
      clientX: 280,
      clientY: 180,
      pointerId: 405,
    });
    fireEvent.pointerUp(stage, { clientX: 280, clientY: 180, pointerId: 405 });
    await waitFor(() => expect(postHandlers.length).toBe(1));

    // Optimistically archive Alpha while entering POST Alpha is held
    fireEvent.click(screen.getByTestId("ops-canvas-zone-settings-pzone_alpha"));
    await screen.findByTestId("ops-canvas-zone-inspector");
    fireEvent.click(screen.getByTestId("ops-canvas-zone-inspector-archive"));
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", {
        name: "Archive zone",
      }),
    );
    await waitFor(() => expect(archiveRejects.length).toBe(2));

    // Reject archive, then accept POST Alpha -> placement PUT MUST emit!
    act(() => {
      archiveRejects[1]!(new Error("archive failed 2"));
    });
    await new Promise((r) => setTimeout(r, 20));
    const putsBeforeR607Accept = putBodies.length;
    act(() => {
      postHandlers[0]!({
        mountedRefCount: 1,
        revokedRefCount: 0,
        zone: { ...initialSnap.zones![0]!, memberRoomIds: ["r1", "r2"] },
      });
    });
    await waitFor(() =>
      expect(putBodies.length).toBe(putsBeforeR607Accept + 1),
    );
    expect(putBodies[putBodies.length - 1]!.nodes["room:r2"]?.y).toBe(160);
    act(() => {
      putResolvers[putResolvers.length - 1]!({
        ...putBodies[putBodies.length - 1]!,
        updatedAt: "2026-12-28T13:01:04Z",
      });
    });
  });

  it("[R7-02, R7-04, R7-05, R7-06, R7-07] mounted view chains SSE stream.resync before PUT, blocks local drag after failed resync, parks evicted DELETE-rejection fallback, drops cleared archive frame on rollback, and invalidates optimistically hidden zone on authoritative GET deletion", async () => {
    const runtime = createTestTeamHubRuntime();
    const base = makePerfSnapshot();
    const initialSnap: OpsCanvasSnapshotResponse = {
      ...base,
      layout: {
        ...base.layout,
        groups: [
          {
            color: "#3b82f6",
            height: 260,
            id: "pzone_alpha",
            label: "Alpha Zone",
            nodeIds: ["room:r1"],
            width: 460,
            x: 40,
            y: 40,
          },
          {
            color: "#10b981",
            height: 260,
            id: "pzone_beta",
            label: "Beta Zone",
            nodeIds: ["room:r2"],
            width: 460,
            x: 40,
            y: 480,
          },
          {
            color: "#6366f1",
            height: 260,
            id: "grp_plain",
            label: "Plain Group",
            nodeIds: ["room:r1"],
            width: 440,
            x: 560,
            y: 40,
          },
        ],
        nodes: {
          "room:r1": { height: 144, width: 300, x: 80, y: 110 },
          "room:r2": { height: 144, width: 300, x: 80, y: 550 },
          "task:t1": { height: 144, width: 300, x: 800, y: 80 },
        },
        viewport: { x: 0, y: 0, zoom: 1 },
      },
      nodes: [
        base.nodes[0]!,
        {
          blockedBy: [],
          id: "room:r2",
          kind: "room",
          roomId: "r2",
          status: "working",
          summary: "Room 2",
          title: "Room 2",
          triggers: [],
          updatedAt: "2026-12-28T10:00:00Z",
        },
        {
          blockedBy: [],
          id: "task:t1",
          kind: "task",
          status: "waiting",
          summary: "Task 1",
          title: "Task 1",
          triggers: [],
          updatedAt: "2026-12-28T10:00:00Z",
        },
      ],
      zones: [
        {
          archivedAt: undefined,
          color: "#3b82f6",
          createdAt: "2026-12-28T10:00:00Z",
          memberAgentIds: [],
          memberRoomIds: ["r1"],
          mountedSlotCount: 1,
          paused: false,
          sharedWikiRefs: [],
          title: "Alpha Zone",
          updatedAt: "2026-12-28T10:00:00Z",
          zoneId: "pzone_alpha",
        },
        {
          archivedAt: undefined,
          color: "#10b981",
          createdAt: "2026-12-28T10:00:00Z",
          memberAgentIds: [],
          memberRoomIds: ["r2"],
          mountedSlotCount: 1,
          paused: false,
          sharedWikiRefs: [],
          title: "Beta Zone",
          updatedAt: "2026-12-28T10:00:00Z",
          zoneId: "pzone_beta",
        },
      ],
    };

    let getCount = 0;
    const heldGets: Array<{
      resolve: (snap: OpsCanvasSnapshotResponse) => void;
      reject: (err: Error) => void;
    }> = [];
    const putBodies: OpsCanvasSnapshotResponse["layout"][] = [];
    const putResolvers: Array<
      (layout: OpsCanvasSnapshotResponse["layout"]) => void
    > = [];
    const postHandlers: Array<(res: unknown) => void> = [];
    const deleteHandlers: Array<{
      zoneId: string;
      resolve: (res: unknown) => void;
      reject: (err: Error) => void;
    }> = [];
    const archiveRejects: Array<(err: Error) => void> = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () => {
        getCount += 1;
        if (getCount === 1) return initialSnap;
        return new Promise((resolve, reject) => {
          heldGets.push({ reject, resolve });
        });
      },
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/ops-canvas/layout",
      ({ body }) => {
        const layout = body as OpsCanvasSnapshotResponse["layout"];
        putBodies.push(layout);
        return new Promise((resolve) => {
          putResolvers.push(resolve);
        });
      },
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/members",
      () =>
        new Promise((resolve) => {
          postHandlers.push(resolve);
        }),
    );
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/members/{memberKind}/{memberId}",
      ({ params }) =>
        new Promise((resolve, reject) => {
          deleteHandlers.push({
            reject,
            resolve,
            zoneId: String(params.zoneId),
          });
        }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/archive",
      () =>
        new Promise((_resolve, reject) => {
          archiveRejects.push(reject);
        }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { gcTime: 0, retry: false } },
    });
    const tenantId = runtime.seed.tenant.id;
    const mountCanvas = () =>
      render(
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
                      <OpsCanvasView
                        StudioApprovalDrawer={StubApprovalDrawer}
                      />
                    }
                    path="/t/:tenantId/studio"
                  />
                </Routes>
              </MemoryRouter>
            </InterfaceContext.Provider>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

    let view = mountCanvas();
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

    // [R7-02] Mounted view: second real SSE stream.resync signal during held GET #1
    // MUST trigger GET #2 BEFORE PUT #2 so width 580 is preserved!
    const task1 = await screen.findByTestId("ops-canvas-node-task:t1");
    fireEvent.pointerDown(task1, {
      button: 0,
      clientX: 820,
      clientY: 100,
      pointerId: 501,
    });
    fireEvent.pointerMove(stage, {
      clientX: 920,
      clientY: 100,
      pointerId: 501,
    });
    fireEvent.pointerUp(stage, { clientX: 920, clientY: 100, pointerId: 501 });
    await waitFor(() => expect(putBodies.length).toBe(1));

    // Signal #1 while PUT #1 is held, then queue move to 950
    act(() => {
      runtime.events.emitSignal({ type: "stream.resync" });
    });
    fireEvent.pointerDown(task1, {
      button: 0,
      clientX: 920,
      clientY: 100,
      pointerId: 502,
    });
    fireEvent.pointerMove(stage, {
      clientX: 970,
      clientY: 100,
      pointerId: 502,
    });
    fireEvent.pointerUp(stage, { clientX: 970, clientY: 100, pointerId: 502 });

    act(() => {
      putResolvers[0]!({ ...putBodies[0]!, updatedAt: "2026-12-28T14:01:00Z" });
    });
    await waitFor(() => expect(heldGets.length).toBe(1));

    // Signal #2 arrives while GET #1 is held -> immediately arms GET #2!
    act(() => {
      runtime.events.emitSignal({ type: "stream.resync" });
    });
    act(() => {
      heldGets[0]!.resolve({
        ...initialSnap,
        layout: {
          ...initialSnap.layout,
          nodes: {
            ...initialSnap.layout.nodes,
            "task:t1": { height: 144, width: 300, x: 900, y: 80 },
          },
        },
        revision: "rev-r702-mounted-get1",
      });
    });
    await waitFor(() => expect(heldGets.length).toBe(2));
    expect(putBodies.length).toBe(1);
    act(() => {
      heldGets[1]!.resolve({
        ...initialSnap,
        layout: {
          ...initialSnap.layout,
          groups: initialSnap.layout.groups.map((g) =>
            g.id === "grp_plain" ? { ...g, width: 580 } : g,
          ),
          nodes: {
            ...initialSnap.layout.nodes,
            "task:t1": { height: 144, width: 300, x: 900, y: 80 },
          },
        },
        revision: "rev-r702-mounted-get2",
      });
    });
    await waitFor(() => expect(putBodies.length).toBe(2));
    expect(putBodies[1]!.nodes["task:t1"]?.x).toBe(950);
    expect(putBodies[1]!.groups.find((g) => g.id === "grp_plain")?.width).toBe(
      580,
    );
    act(() => {
      putResolvers[1]!({ ...putBodies[1]!, updatedAt: "2026-12-28T14:01:01Z" });
    });
    await new Promise((r) => setTimeout(r, 20));

    // [R7-04] Mounted view: reject resync with 970 pending, then drag to 995 ->
    // local drag reconciliation MUST NOT clear failed-resync guard (0 PUTs until fresh GET)!
    fireEvent.pointerDown(task1, {
      button: 0,
      clientX: 970,
      clientY: 100,
      pointerId: 503,
    });
    fireEvent.pointerMove(stage, {
      clientX: 980,
      clientY: 100,
      pointerId: 503,
    });
    fireEvent.pointerUp(stage, { clientX: 980, clientY: 100, pointerId: 503 });
    await waitFor(() => expect(putBodies.length).toBe(3));

    act(() => {
      runtime.events.emitSignal({ type: "stream.resync" });
    });
    fireEvent.pointerDown(task1, {
      button: 0,
      clientX: 980,
      clientY: 100,
      pointerId: 504,
    });
    fireEvent.pointerMove(stage, {
      clientX: 990,
      clientY: 100,
      pointerId: 504,
    });
    fireEvent.pointerUp(stage, { clientX: 990, clientY: 100, pointerId: 504 });

    act(() => {
      putResolvers[2]!({ ...putBodies[2]!, updatedAt: "2026-12-28T14:01:02Z" });
    });
    await waitFor(() => expect(heldGets.length).toBe(3));
    act(() => {
      heldGets[2]!.reject(new Error("resync get failed"));
    });
    await new Promise((r) => setTimeout(r, 25));
    expect(putBodies.length).toBe(3);

    // Local drag to 995 while failed-resync guard is armed -> 0 PUTs sent!
    fireEvent.pointerDown(task1, {
      button: 0,
      clientX: 990,
      clientY: 100,
      pointerId: 505,
    });
    fireEvent.pointerMove(stage, {
      clientX: 1015,
      clientY: 100,
      pointerId: 505,
    });
    fireEvent.pointerUp(stage, { clientX: 1015, clientY: 100, pointerId: 505 });
    await new Promise((r) => setTimeout(r, 25));
    expect(putBodies.length).toBe(3);

    // Authoritative replacement GET succeeds with width 620 -> drains 995/620!
    void queryClient.invalidateQueries({
      exact: true,
      queryKey: opsCanvasSnapshotQueryKey(tenantId),
    });
    await waitFor(() => expect(heldGets.length).toBe(4));
    const cacheBeforeR704Fresh =
      queryClient.getQueryData<OpsCanvasSnapshotResponse>(
        opsCanvasSnapshotQueryKey(tenantId),
      )!;
    act(() => {
      heldGets[3]!.resolve({
        ...cacheBeforeR704Fresh,
        layout: {
          ...cacheBeforeR704Fresh.layout,
          groups: cacheBeforeR704Fresh.layout.groups.map((g) =>
            g.id === "grp_plain" ? { ...g, width: 620 } : g,
          ),
        },
        revision: "rev-r704-mounted-fresh",
      });
    });
    await waitFor(() => expect(putBodies.length).toBe(4));
    expect(putBodies[3]!.nodes["task:t1"]?.x).toBe(995);
    expect(putBodies[3]!.groups.find((g) => g.id === "grp_plain")?.width).toBe(
      620,
    );
    act(() => {
      putResolvers[3]!({ ...putBodies[3]!, updatedAt: "2026-12-28T14:01:03Z" });
    });
    await new Promise((r) => setTimeout(r, 20));

    // [R7-06] Hold archive -> authoritative frame X=670 -> newer authoritative
    // snapshot removes Alpha frame while Alpha stays active -> reject archive ->
    // frame MUST stay absent (NOT resurrect 670) and next task PUT does NOT persist 670!
    fireEvent.click(screen.getByTestId("ops-canvas-zone-settings-pzone_alpha"));
    await screen.findByTestId("ops-canvas-zone-inspector");
    fireEvent.click(screen.getByTestId("ops-canvas-zone-inspector-archive"));
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", {
        name: "Archive zone",
      }),
    );
    await waitFor(() => expect(archiveRejects.length).toBe(1));

    const cacheForR706 = queryClient.getQueryData<OpsCanvasSnapshotResponse>(
      opsCanvasSnapshotQueryKey(tenantId),
    )!;
    // Authoritative snapshot 1 sets Alpha frame X=670 while Alpha is active
    act(() => {
      queryClient.setQueryData<OpsCanvasSnapshotResponse>(
        opsCanvasSnapshotQueryKey(tenantId),
        {
          ...cacheForR706,
          layout: {
            ...cacheForR706.layout,
            groups: cacheForR706.layout.groups.map((g) =>
              g.id === "pzone_alpha" ? { ...g, x: 670 } : g,
            ),
          },
          revision: "rev-r706-670",
          zones: initialSnap.zones,
        },
      );
    });
    // Authoritative snapshot 2 removes Alpha's saved frame while Alpha stays active
    act(() => {
      queryClient.setQueryData<OpsCanvasSnapshotResponse>(
        opsCanvasSnapshotQueryKey(tenantId),
        {
          ...cacheForR706,
          layout: {
            ...cacheForR706.layout,
            groups: cacheForR706.layout.groups.filter(
              (g) => g.id !== "pzone_alpha",
            ),
          },
          revision: "rev-r706-absent",
          zones: initialSnap.zones,
        },
      );
    });
    // Reject archive -> MUST NOT resurrect X=670!
    act(() => {
      archiveRejects[0]!(new Error("archive failed r706"));
    });
    await new Promise((r) => setTimeout(r, 25));
    const cacheAfterR706 = queryClient.getQueryData<OpsCanvasSnapshotResponse>(
      opsCanvasSnapshotQueryKey(tenantId),
    )!;
    expect(
      cacheAfterR706.layout.groups.some((g) => g.id === "pzone_alpha"),
    ).toBe(false);
    // Next task move PUT must NOT persist stale X=670!
    fireEvent.pointerDown(task1, {
      button: 0,
      clientX: 1015,
      clientY: 100,
      pointerId: 506,
    });
    fireEvent.pointerMove(stage, {
      clientX: 1025,
      clientY: 100,
      pointerId: 506,
    });
    fireEvent.pointerUp(stage, { clientX: 1025, clientY: 100, pointerId: 506 });
    await waitFor(() => expect(putBodies.length).toBe(5));
    expect(
      putBodies[4]!.groups.find((g) => g.id === "pzone_alpha")?.x,
    ).not.toBe(670);
    act(() => {
      putResolvers[4]!({ ...putBodies[4]!, updatedAt: "2026-12-28T14:01:04Z" });
    });
    await new Promise((r) => setTimeout(r, 20));
    // Settle any resync GET triggered by archive onSettled before starting [R7-07]
    while (heldGets.length > 0) {
      const g = heldGets.shift()!;
      act(() => {
        g.resolve(
          queryClient.getQueryData<OpsCanvasSnapshotResponse>(
            opsCanvasSnapshotQueryKey(tenantId),
          ) ?? initialSnap,
        );
      });
    }
    await new Promise((r) => setTimeout(r, 20));

    // [R7-07] Beta -> Alpha held POST + optimistic archive Alpha + authoritative
    // snapshot GET omitting Alpha + late POST accept -> 0 DELETE Beta, 0 PUT, Beta keeps [r2]!
    const room2 = screen.getByTestId("ops-canvas-node-room:r2");
    fireEvent.pointerDown(room2, {
      button: 0,
      clientX: 120,
      clientY: 570,
      pointerId: 507,
    });
    fireEvent.pointerMove(stage, {
      clientX: 120,
      clientY: 170,
      pointerId: 507,
    });
    fireEvent.pointerUp(stage, { clientX: 120, clientY: 170, pointerId: 507 });
    await waitFor(() => expect(postHandlers.length).toBe(1));

    // Optimistically archive Alpha while POST Alpha is held
    fireEvent.click(screen.getByTestId("ops-canvas-zone-settings-pzone_alpha"));
    await screen.findByTestId("ops-canvas-zone-inspector");
    fireEvent.click(screen.getByTestId("ops-canvas-zone-inspector-archive"));
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", {
        name: "Archive zone",
      }),
    );
    await waitFor(() => expect(archiveRejects.length).toBe(2));

    // Real authoritative snapshot GET completes omitting Alpha!
    const getsBeforeR707 = heldGets.length;
    void queryClient.invalidateQueries({
      exact: true,
      queryKey: opsCanvasSnapshotQueryKey(tenantId),
    });
    await waitFor(() => expect(heldGets.length).toBe(getsBeforeR707 + 1));
    const currentBeforeR707Get =
      queryClient.getQueryData<OpsCanvasSnapshotResponse>(
        opsCanvasSnapshotQueryKey(tenantId),
      )!;
    act(() => {
      heldGets[heldGets.length - 1]!.resolve({
        ...currentBeforeR707Get,
        layout: {
          ...currentBeforeR707Get.layout,
          groups: currentBeforeR707Get.layout.groups.filter(
            (g) => g.id !== "pzone_alpha",
          ),
        },
        revision: "rev-r707-alpha-deleted",
        zones: (initialSnap.zones ?? []).filter(
          (z) => z.zoneId !== "pzone_alpha",
        ),
      });
    });
    await new Promise((r) => setTimeout(r, 25));

    // Late POST Alpha accepts -> MUST emit 0 DELETE Beta and 0 PUTs; Beta retains [r2]!
    const putsBeforeR707Accept = putBodies.length;
    const deletesBeforeR707Accept = deleteHandlers.length;
    act(() => {
      postHandlers[0]!({
        mountedRefCount: 1,
        revokedRefCount: 0,
        zone: { ...initialSnap.zones![0]!, memberRoomIds: ["r1", "r2"] },
      });
    });
    await new Promise((r) => setTimeout(r, 25));
    expect(deleteHandlers.length).toBe(deletesBeforeR707Accept);
    expect(putBodies.length).toBe(putsBeforeR707Accept);
    expect(
      queryClient
        .getQueryData<OpsCanvasSnapshotResponse>(
          opsCanvasSnapshotQueryKey(tenantId),
        )
        ?.zones?.find((z) => z.zoneId === "pzone_beta")?.memberRoomIds,
    ).toEqual(["r2"]);
    // Rejecting the stale archive must NOT resurrect authoritatively deleted Alpha!
    act(() => {
      archiveRejects[1]!(new Error("already deleted"));
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(
      queryClient
        .getQueryData<OpsCanvasSnapshotResponse>(
          opsCanvasSnapshotQueryKey(tenantId),
        )
        ?.zones?.some((z) => z.zoneId === "pzone_alpha"),
    ).toBe(false);

    // [R7-05 mounted React view with real gcTime: 0 unmount]
    // Restore Alpha & Beta, drag r2 Beta -> Alpha, accept POST Alpha, hold DELETE Beta,
    // unmount view (gcTime: 0 evicts cache!), reject DELETE Beta -> 0 PUTs while evicted!
    // Remount -> authoritative GET hydrates cache -> fallback placement PUT fires!
    act(() => {
      queryClient.setQueryData<OpsCanvasSnapshotResponse>(
        opsCanvasSnapshotQueryKey(tenantId),
        {
          ...initialSnap,
          revision: "rev-r705-mounted-start",
        },
      );
    });
    await screen.findByTestId("ops-canvas-zone-pzone_alpha");
    const room2Mounted = screen.getByTestId("ops-canvas-node-room:r2");
    fireEvent.pointerDown(room2Mounted, {
      button: 0,
      clientX: 120,
      clientY: 570,
      pointerId: 508,
    });
    fireEvent.pointerMove(stage, {
      clientX: 120,
      clientY: 170,
      pointerId: 508,
    });
    fireEvent.pointerUp(stage, { clientX: 120, clientY: 170, pointerId: 508 });
    await waitFor(() => expect(postHandlers.length).toBe(2));
    act(() => {
      postHandlers[1]!({
        mountedRefCount: 1,
        revokedRefCount: 0,
        zone: { ...initialSnap.zones![0]!, memberRoomIds: ["r1", "r2"] },
      });
    });
    await waitFor(() =>
      expect(deleteHandlers.length).toBe(deletesBeforeR707Accept + 1),
    );
    expect(deleteHandlers[deleteHandlers.length - 1]!.zoneId).toBe(
      "pzone_beta",
    );

    // Unmount with gcTime: 0 -> evicts query cache!
    const putsBeforeEvictedReject = putBodies.length;
    view.unmount();
    await new Promise((r) => setTimeout(r, 20));
    expect(
      queryClient.getQueryData(opsCanvasSnapshotQueryKey(tenantId)),
    ).toBeUndefined();

    // Reject DELETE Beta while cache is evicted -> MUST emit 0 PUTs!
    act(() => {
      deleteHandlers[deleteHandlers.length - 1]!.reject(
        new Error("delete beta failed while unmounted"),
      );
    });
    await new Promise((r) => setTimeout(r, 25));
    expect(putBodies.length).toBe(putsBeforeEvictedReject);

    // Remount -> authoritative GET rehydrates cache -> fallback placement PUT fires!
    const getsBeforeRemount = heldGets.length;
    view = mountCanvas();
    await waitFor(() => expect(heldGets.length).toBe(getsBeforeRemount + 1));
    act(() => {
      heldGets[heldGets.length - 1]!.resolve({
        ...initialSnap,
        revision: "rev-r705-mounted-rehydrate",
        zones: (initialSnap.zones ?? []).map((z) =>
          z.zoneId === "pzone_alpha"
            ? { ...z, memberRoomIds: ["r1", "r2"] }
            : z,
        ),
      });
    });
    await waitFor(() =>
      expect(putBodies.length).toBe(putsBeforeEvictedReject + 1),
    );
    expect(putBodies[putBodies.length - 1]!.nodes["room:r2"]?.y).toBe(150);
    act(() => {
      putResolvers[putResolvers.length - 1]!({
        ...putBodies[putBodies.length - 1]!,
        updatedAt: "2026-12-28T14:01:05Z",
      });
    });
    view.unmount();
  });

  it("[R8-01, R8-02, R8-03, R8-04, R8-05, R8-06, R8-07, Idle-SSE] closes full-GET fetchEpoch provenance, Beta PATCH isolation, eviction-safe wire rollback, warm-remount recovery, non-layout work_item.changed decoupling, and 32-tenant StrictMode PATCH teardown with 0 leaked listeners", async () => {
    const runtime = createTestTeamHubRuntime();
    const base = makePerfSnapshot();
    const wire1 = {
      createdAt: "2026-12-28T10:00:00Z",
      enabled: true,
      handoffPromptTemplate: "Handoff R9",
      lastRunReceipt: null,
      maxHops: 5,
      pendingRuns: [],
      requireOwnerApproval: false,
      source: { id: "r1", kind: "room" as const },
      target: { id: "r2", kind: "room" as const },
      trigger: "on_complete" as const,
      updatedAt: "2026-12-28T10:00:00Z",
      wireId: "hw_r9_1",
    };
    const initialSnap: OpsCanvasSnapshotResponse = {
      ...base,
      handoffWires: [wire1],
      layout: {
        ...base.layout,
        groups: [
          {
            color: "#3b82f6",
            height: 260,
            id: "pzone_alpha",
            label: "Alpha Zone",
            nodeIds: ["room:r1"],
            width: 460,
            x: 40,
            y: 40,
          },
          {
            color: "#10b981",
            height: 260,
            id: "pzone_beta",
            label: "Beta Zone",
            nodeIds: ["room:r2"],
            width: 460,
            x: 40,
            y: 480,
          },
          {
            color: "#6366f1",
            height: 260,
            id: "grp_plain",
            label: "Plain Group",
            nodeIds: ["room:r1"],
            width: 440,
            x: 560,
            y: 40,
          },
        ],
        nodes: {
          "room:r1": { height: 144, width: 300, x: 80, y: 110 },
          "room:r2": { height: 144, width: 300, x: 80, y: 550 },
          "task:t1": { height: 144, width: 300, x: 800, y: 80 },
        },
        viewport: { x: 0, y: 0, zoom: 1 },
      },
      nodes: [
        base.nodes[0]!,
        {
          blockedBy: [],
          id: "room:r2",
          kind: "room",
          roomId: "r2",
          status: "working",
          summary: "Room 2",
          title: "Room 2",
          triggers: [],
          updatedAt: "2026-12-28T10:00:00Z",
        },
        {
          blockedBy: [],
          id: "task:t1",
          kind: "task",
          status: "waiting",
          summary: "Task 1",
          title: "Task 1",
          triggers: [],
          updatedAt: "2026-12-28T10:00:00Z",
        },
      ],
      zones: [
        {
          archivedAt: undefined,
          color: "#3b82f6",
          createdAt: "2026-12-28T10:00:00Z",
          memberAgentIds: [],
          memberRoomIds: ["r1"],
          mountedSlotCount: 1,
          paused: false,
          sharedWikiRefs: [],
          title: "Alpha Zone",
          updatedAt: "2026-12-28T10:00:00Z",
          zoneId: "pzone_alpha",
        },
        {
          archivedAt: undefined,
          color: "#10b981",
          createdAt: "2026-12-28T10:00:00Z",
          memberAgentIds: [],
          memberRoomIds: ["r2"],
          mountedSlotCount: 1,
          paused: false,
          sharedWikiRefs: [],
          title: "Beta Zone",
          updatedAt: "2026-12-28T10:00:00Z",
          zoneId: "pzone_beta",
        },
      ],
    };

    let getCount = 0;
    const heldGets: Array<{
      resolve: (snap: OpsCanvasSnapshotResponse) => void;
      reject: (err: Error) => void;
    }> = [];
    const putBodies: OpsCanvasSnapshotResponse["layout"][] = [];
    const putResolvers: Array<
      (layout: OpsCanvasSnapshotResponse["layout"]) => void
    > = [];
    const postMemberHandlers: Array<(res: unknown) => void> = [];
    const deleteMemberHandlers: Array<{
      zoneId: string;
      resolve: (res: unknown) => void;
      reject: (err: Error) => void;
    }> = [];
    const archiveRejects: Array<(err: Error) => void> = [];
    const patchZoneHandlers: Array<{
      zoneId: string;
      resolve: (res: unknown) => void;
      reject: (err: Error) => void;
    }> = [];
    const pauseZoneHandlers: Array<(res: unknown) => void> = [];
    const deleteWireRejects: Array<(err: Error) => void> = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () => {
        getCount += 1;
        if (getCount === 1) return initialSnap;
        return new Promise((resolve, reject) => {
          heldGets.push({ reject, resolve });
        });
      },
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/ops-canvas/layout",
      ({ body }) => {
        const layout = body as OpsCanvasSnapshotResponse["layout"];
        putBodies.push(layout);
        return new Promise((resolve) => {
          putResolvers.push(resolve);
        });
      },
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/members",
      () =>
        new Promise((resolve) => {
          postMemberHandlers.push(resolve);
        }),
    );
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/members/{memberKind}/{memberId}",
      ({ params }) =>
        new Promise((resolve, reject) => {
          deleteMemberHandlers.push({
            reject,
            resolve,
            zoneId: String(params.zoneId),
          });
        }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/archive",
      () =>
        new Promise((_resolve, reject) => {
          archiveRejects.push(reject);
        }),
    );
    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}",
      ({ params }) =>
        new Promise((resolve, reject) => {
          patchZoneHandlers.push({
            reject,
            resolve,
            zoneId: String(params.zoneId),
          });
        }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/pause",
      () =>
        new Promise((resolve) => {
          pauseZoneHandlers.push(resolve);
        }),
    );
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/ops-canvas/handoff-wires/{wireId}",
      () =>
        new Promise((_resolve, reject) => {
          deleteWireRejects.push(reject);
        }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const tenantId = runtime.seed.tenant.id;
    const key = opsCanvasSnapshotQueryKey(tenantId);
    const mountCanvas = (strict = false) => {
      const content = (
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
                      <OpsCanvasView
                        StudioApprovalDrawer={StubApprovalDrawer}
                      />
                    }
                    path="/t/:tenantId/studio"
                  />
                </Routes>
              </MemoryRouter>
            </InterfaceContext.Provider>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      );
      return render(strict ? <StrictMode>{content}</StrictMode> : content);
    };

    let view = mountCanvas();
    const mockStageRect = (el: HTMLElement) =>
      vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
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
    let stage = await screen.findByTestId("ops-canvas-stage");
    mockStageRect(stage);

    // [Idle-SSE] Idle queue receives layout-critical stream.resync -> immediate
    // drag 950 before GET resolves MUST wait for GET (580) with 0 premature PUTs!
    const task1 = await screen.findByTestId("ops-canvas-node-task:t1");
    act(() => {
      runtime.events.emitSignal({ type: "stream.resync" });
    });
    fireEvent.pointerDown(task1, {
      button: 0,
      clientX: 820,
      clientY: 100,
      pointerId: 601,
    });
    fireEvent.pointerMove(stage, {
      clientX: 970,
      clientY: 100,
      pointerId: 601,
    });
    fireEvent.pointerUp(stage, { clientX: 970, clientY: 100, pointerId: 601 });
    await waitFor(() => expect(heldGets.length).toBe(1));
    expect(putBodies.length).toBe(0);
    act(() => {
      heldGets.shift()!.resolve({
        ...initialSnap,
        layout: {
          ...initialSnap.layout,
          groups: initialSnap.layout.groups.map((g) =>
            g.id === "grp_plain" ? { ...g, width: 580 } : g,
          ),
        },
        revision: "rev-idle-sse-580",
      });
    });
    await waitFor(() => expect(putBodies.length).toBe(1));
    expect(putBodies[0]!.nodes["task:t1"]?.x).toBe(950);
    expect(putBodies[0]!.groups.find((g) => g.id === "grp_plain")?.width).toBe(
      580,
    );

    // [R8-06] Continuous non-layout `work_item.changed` injected during GET
    // MUST NOT re-arm layout resync or starve queued PUT #2!
    act(() => {
      runtime.events.emitSignal({ type: "stream.resync" });
    });
    fireEvent.pointerDown(task1, {
      button: 0,
      clientX: 970,
      clientY: 100,
      pointerId: 602,
    });
    fireEvent.pointerMove(stage, {
      clientX: 980,
      clientY: 100,
      pointerId: 602,
    });
    fireEvent.pointerUp(stage, { clientX: 980, clientY: 100, pointerId: 602 });
    act(() => {
      putResolvers[0]!({ ...putBodies[0]!, updatedAt: "2026-12-28T15:01:00Z" });
    });
    await waitFor(() => expect(heldGets.length).toBe(1));
    // Inject multiple non-layout work_item.changed signals during GET!
    for (let i = 0; i < 5; i += 1) {
      act(() => {
        runtime.events.emitSignal({
          event: { event_type: "work_item.changed" },
          type: "room.event",
        } as unknown as Parameters<typeof runtime.events.emitSignal>[0]);
      });
    }
    act(() => {
      heldGets.shift()!.resolve({
        ...initialSnap,
        layout: {
          ...initialSnap.layout,
          groups: initialSnap.layout.groups.map((g) =>
            g.id === "grp_plain" ? { ...g, width: 580 } : g,
          ),
          nodes: {
            ...initialSnap.layout.nodes,
            "task:t1": { height: 144, width: 300, x: 950, y: 80 },
          },
        },
        revision: "rev-r806-get1",
      });
    });
    // PUT #2 MUST dispatch immediately (0 extra GET starvation loop!)
    await waitFor(() => expect(putBodies.length).toBe(2));
    expect(putBodies[1]!.nodes["task:t1"]?.x).toBe(960);
    act(() => {
      putResolvers[1]!({ ...putBodies[1]!, updatedAt: "2026-12-28T15:01:01Z" });
    });
    await new Promise((r) => setTimeout(r, 20));
    while (heldGets.length > 0) {
      act(() => {
        heldGets
          .shift()!
          .resolve(
            queryClient.getQueryData<OpsCanvasSnapshotResponse>(key) ??
              initialSnap,
          );
      });
    }

    // [R8-01 & R8-05 warm remount] Reject resync + queue 995 -> zone pause
    // succeeds (setQueryData) while replacement GET stays held -> 0 premature PUTs!
    // Then warm remount automatically kicks recovery GET -> drains 995/610!
    fireEvent.pointerDown(task1, {
      button: 0,
      clientX: 980,
      clientY: 100,
      pointerId: 603,
    });
    fireEvent.pointerMove(stage, {
      clientX: 990,
      clientY: 100,
      pointerId: 603,
    });
    fireEvent.pointerUp(stage, { clientX: 990, clientY: 100, pointerId: 603 });
    await waitFor(() => expect(putBodies.length).toBe(3));
    act(() => {
      runtime.events.emitSignal({ type: "stream.resync" });
    });
    fireEvent.pointerDown(task1, {
      button: 0,
      clientX: 990,
      clientY: 100,
      pointerId: 604,
    });
    fireEvent.pointerMove(stage, {
      clientX: 1015,
      clientY: 100,
      pointerId: 604,
    });
    fireEvent.pointerUp(stage, { clientX: 1015, clientY: 100, pointerId: 604 });
    act(() => {
      putResolvers[2]!({ ...putBodies[2]!, updatedAt: "2026-12-28T15:01:02Z" });
    });
    await waitFor(() => expect(heldGets.length).toBe(1));
    act(() => {
      heldGets.shift()!.reject(new Error("r801 resync failed"));
    });
    await new Promise((r) => setTimeout(r, 25));
    expect(putBodies.length).toBe(3);

    // Pause Alpha Zone while guard is armed -> setQueryData MUST NOT release guard!
    fireEvent.click(screen.getByTestId("ops-canvas-zone-settings-pzone_alpha"));
    await screen.findByTestId("ops-canvas-zone-inspector");
    fireEvent.click(screen.getByTestId("ops-canvas-zone-inspector-pause"));
    const pauseDialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(pauseDialog).getByRole("button", { name: /pause/i }),
    );
    await waitFor(() => expect(pauseZoneHandlers.length).toBe(1));
    act(() => {
      pauseZoneHandlers.shift()!({
        zone: { ...initialSnap.zones![0]!, paused: true },
      });
    });
    await new Promise((r) => setTimeout(r, 25));
    expect(putBodies.length).toBe(3);

    // Warm remount (cache stays warm within staleTime!) -> automatically kicks recovery GET!
    view.unmount();
    while (heldGets.length > 0) {
      act(() => {
        heldGets.shift()!.reject(new Error("aborted on unmount"));
      });
    }
    await new Promise((r) => setTimeout(r, 15));
    expect(queryClient.getQueryData(key)).toBeDefined();
    view = mountCanvas();
    stage = await screen.findByTestId("ops-canvas-stage");
    mockStageRect(stage);
    await waitFor(() => expect(heldGets.length).toBeGreaterThanOrEqual(1));
    const snapBeforeWarmRecovery =
      queryClient.getQueryData<OpsCanvasSnapshotResponse>(key) ?? initialSnap;
    act(() => {
      heldGets.shift()!.resolve({
        ...snapBeforeWarmRecovery,
        layout: {
          ...snapBeforeWarmRecovery.layout,
          groups: snapBeforeWarmRecovery.layout.groups.map((g) =>
            g.id === "grp_plain" ? { ...g, width: 610 } : g,
          ),
        },
        revision: "rev-r805-warm-remount-610",
      });
    });
    await waitFor(() => expect(putBodies.length).toBe(4));
    expect(putBodies[3]!.nodes["task:t1"]?.x).toBe(995);
    expect(putBodies[3]!.groups.find((g) => g.id === "grp_plain")?.width).toBe(
      610,
    );
    act(() => {
      putResolvers[3]!({ ...putBodies[3]!, updatedAt: "2026-12-28T15:01:03Z" });
    });
    await new Promise((r) => setTimeout(r, 20));
    while (heldGets.length > 0) {
      act(() => {
        heldGets
          .shift()!
          .resolve(
            queryClient.getQueryData<OpsCanvasSnapshotResponse>(key) ??
              initialSnap,
          );
      });
    }

    // [R8-03 & R9-05] Hold Alpha membership POST -> optimistically archive Alpha ->
    // complete unrelated Beta PATCH with a genuinely changed updatedAt (snapshot
    // GETs held) -> reject archive -> accept POST & DELETE Beta -> Alpha restores
    // AND emits final placement PUT Y=160!
    const room2 = screen.getByTestId("ops-canvas-node-room:r2");
    fireEvent.pointerDown(room2, {
      button: 0,
      clientX: 120,
      clientY: 570,
      pointerId: 605,
    });
    fireEvent.pointerMove(stage, {
      clientX: 120,
      clientY: 180,
      pointerId: 605,
    });
    fireEvent.pointerUp(stage, { clientX: 120, clientY: 180, pointerId: 605 });
    await waitFor(() => expect(postMemberHandlers.length).toBe(1));

    // Optimistically archive Alpha
    fireEvent.click(screen.getByTestId("ops-canvas-zone-settings-pzone_alpha"));
    await screen.findByTestId("ops-canvas-zone-inspector");
    fireEvent.click(screen.getByTestId("ops-canvas-zone-inspector-archive"));
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", {
        name: "Archive zone",
      }),
    );
    await waitFor(() => expect(archiveRejects.length).toBe(1));

    // Complete unrelated Beta PATCH with genuinely changed updatedAt while GETs stay held!
    fireEvent.click(screen.getByTestId("ops-canvas-zone-rename-pzone_beta"));
    const betaRenameInput = screen.getByDisplayValue("Beta Zone");
    fireEvent.change(betaRenameInput, {
      target: { value: "Beta Renamed" },
    });
    fireEvent.keyDown(betaRenameInput, { key: "Enter" });
    await waitFor(() => expect(patchZoneHandlers.length).toBe(1));
    act(() => {
      patchZoneHandlers.shift()!.resolve({
        zone: {
          ...initialSnap.zones![1]!,
          title: "Beta Renamed",
          updatedAt: "2026-12-28T15:02:00Z",
        },
      });
    });
    await new Promise((r) => setTimeout(r, 20));

    // Reject archive -> Alpha MUST restore! Then accept POST + DELETE Beta -> emits PUT Y=160!
    act(() => {
      archiveRejects.shift()!(new Error("archive rejected r803"));
    });
    await waitFor(() =>
      expect(
        queryClient
          .getQueryData<OpsCanvasSnapshotResponse>(key)
          ?.zones?.some((z) => z.zoneId === "pzone_alpha"),
      ).toBe(true),
    );
    act(() => {
      postMemberHandlers.shift()!({
        mountedRefCount: 1,
        revokedRefCount: 0,
        zone: { ...initialSnap.zones![0]!, memberRoomIds: ["r1", "r2"] },
      });
    });
    await waitFor(() => expect(deleteMemberHandlers.length).toBe(1));
    const putsBeforeR803Complete = putBodies.length;
    act(() => {
      deleteMemberHandlers.shift()!.resolve({
        mountedRefCount: 0,
        revokedRefCount: 1,
        zone: {
          ...initialSnap.zones![1]!,
          memberRoomIds: [],
          title: "Beta Renamed",
          updatedAt: "2026-12-28T15:02:01Z",
        },
      });
    });
    await waitFor(() =>
      expect(putBodies.length).toBe(putsBeforeR803Complete + 1),
    );
    expect(putBodies[putBodies.length - 1]!.nodes["room:r2"]?.y).toBe(160);
    act(() => {
      putResolvers[putResolvers.length - 1]!({
        ...putBodies[putBodies.length - 1]!,
        updatedAt: "2026-12-28T15:02:02Z",
      });
    });
    await new Promise((r) => setTimeout(r, 20));
    while (heldGets.length > 0) {
      act(() => {
        heldGets
          .shift()!
          .resolve(
            queryClient.getQueryData<OpsCanvasSnapshotResponse>(key) ??
              initialSnap,
          );
      });
    }

    // [R8-04] Drag room:r2 back into Beta (POST accepted, DELETE Alpha held) +
    // optimistic wire deletion (held), unmount with gcTime: 0 -> evict cache ->
    // reject wire DELETE + reject membership DELETE -> cache MUST stay undefined
    // AND 0 un-rehydrated PUTs may fire!
    const room2Again = screen.getByTestId("ops-canvas-node-room:r2");
    fireEvent.pointerDown(room2Again, {
      button: 0,
      clientX: 120,
      clientY: 180,
      pointerId: 606,
    });
    fireEvent.pointerMove(stage, {
      clientX: 120,
      clientY: 570,
      pointerId: 606,
    });
    fireEvent.pointerUp(stage, { clientX: 120, clientY: 570, pointerId: 606 });
    await waitFor(() => expect(postMemberHandlers.length).toBe(1));
    act(() => {
      postMemberHandlers.shift()!({
        mountedRefCount: 1,
        revokedRefCount: 0,
        zone: {
          ...initialSnap.zones![1]!,
          memberRoomIds: ["r2"],
          title: "Beta Renamed",
        },
      });
    });
    await waitFor(() => expect(deleteMemberHandlers.length).toBe(1));
    const wirePill = screen.getByTestId("ops-canvas-handoff-pill-body-hw_r9_1");
    fireEvent.click(wirePill);
    const deleteWireBtn = await screen.findByTestId(
      "ops-canvas-handoff-inspector-cut",
    );
    fireEvent.click(deleteWireBtn);
    fireEvent.click(
      await screen.findByRole("button", { name: "Cut & delete" }),
    );
    await waitFor(() => expect(deleteWireRejects.length).toBe(1));

    queryClient.setDefaultOptions({ queries: { gcTime: 0, retry: false } });
    const putsBeforeR804Evict = putBodies.length;
    view.unmount();
    queryClient.removeQueries({ exact: true, queryKey: key });
    expect(queryClient.getQueryData(key)).toBeUndefined();

    // Reject wire DELETE first, then membership DELETE while evicted ->
    // cache MUST stay undefined AND 0 PUTs emitted!
    act(() => {
      deleteWireRejects.shift()!(new Error("wire delete failed"));
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(queryClient.getQueryData(key)).toBeUndefined();

    act(() => {
      deleteMemberHandlers.shift()!.reject(new Error("delete beta failed"));
    });
    await new Promise((r) => setTimeout(r, 25));
    expect(queryClient.getQueryData(key)).toBeUndefined();
    expect(putBodies.length).toBe(putsBeforeR804Evict);

    // [R8-07] 32 distinct tenants under StrictMode on one QueryClient:
    // mount -> start PATCH -> unmount + evict -> reject all 32 PATCHes ->
    // 0 retained QueryCache listeners!
    const strictQc = new QueryClient({
      defaultOptions: { queries: { gcTime: 0, retry: false } },
    });
    const strictRuntime = createTestTeamHubRuntime();
    const strictPatchRejects: Array<(err: Error) => void> = [];
    strictRuntime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () => initialSnap,
    );
    strictRuntime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}",
      () =>
        new Promise((_resolve, reject) => {
          strictPatchRejects.push(reject);
        }),
    );
    for (let i = 0; i < 32; i += 1) {
      const tid = `strict_tenant_${i}`;
      const v = render(
        <StrictMode>
          <QueryClientProvider client={strictQc}>
            <TeamHubRuntimeProvider runtime={strictRuntime}>
              <InterfaceContext.Provider
                value={
                  { simple: true } as unknown as NonNullable<
                    React.ContextType<typeof InterfaceContext>
                  >
                }
              >
                <MemoryRouter initialEntries={[`/t/${tid}/studio#canvas`]}>
                  <Routes>
                    <Route
                      element={
                        <OpsCanvasView
                          StudioApprovalDrawer={StubApprovalDrawer}
                        />
                      }
                      path="/t/:tenantId/studio"
                    />
                  </Routes>
                </MemoryRouter>
              </InterfaceContext.Provider>
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );
      await screen.findByTestId("ops-canvas-zone-rename-pzone_alpha");
      fireEvent.click(screen.getByTestId("ops-canvas-zone-rename-pzone_alpha"));
      const inp = screen.getByDisplayValue("Alpha Zone");
      fireEvent.change(inp, { target: { value: `Alpha ${i}` } });
      fireEvent.keyDown(inp, { key: "Enter" });
      await waitFor(() => expect(strictPatchRejects.length).toBe(i + 1));
      v.unmount();
      strictQc.removeQueries({
        exact: true,
        queryKey: opsCanvasSnapshotQueryKey(tid),
      });
    }
    await new Promise((r) => setTimeout(r, 25));
    // Reject all 32 PATCHes AFTER eviction -> MUST retain 0 QueryCache listeners!
    for (const rej of strictPatchRejects) {
      act(() => {
        rej(new Error("late patch failure after eviction"));
      });
    }
    await new Promise((r) => setTimeout(r, 25));
    const strictCacheListeners = (
      strictQc.getQueryCache() as unknown as { listeners: Set<unknown> }
    ).listeners;
    expect(strictCacheListeners.size).toBe(0);
  });

  it("[R9-01, R9-02, R9-03, R9-04] mounted view guards monotonic GET ordering, idempotent mid-rehydration settlements, immediate-unmount idle SSE cleanup + warm remount refresh, and companion ops-canvas anti-starvation", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const key = opsCanvasSnapshotQueryKey(tenantId);

    const initialSnap: OpsCanvasSnapshotResponse = {
      conflicts: [],
      edges: [],
      generatedAt: "2026-12-28T10:00:00Z",
      handoffWires: [],
      layout: {
        groups: [
          {
            color: "#6366f1",
            height: 360,
            id: "pzone_alpha",
            label: "Alpha Zone",
            nodeIds: ["room:r1"],
            width: 420,
            x: 40,
            y: 40,
          },
          {
            color: "#10b981",
            height: 360,
            id: "pzone_beta",
            label: "Beta Zone",
            nodeIds: ["room:r2"],
            width: 420,
            x: 40,
            y: 440,
          },
          {
            height: 260,
            id: "grp_plain",
            label: "Plain Group",
            nodeIds: ["task:t1"],
            width: 440,
            x: 560,
            y: 40,
          },
        ],
        nodes: {
          "room:r1": { height: 144, width: 300, x: 80, y: 120 },
          "room:r2": { height: 144, width: 300, x: 80, y: 550 },
          "task:t1": { height: 144, width: 300, x: 850, y: 80 },
        },
        updatedAt: "2026-12-28T10:00:00Z",
        version: 1,
        viewMode: "topology",
        viewport: { x: 0, y: 0, zoom: 1 },
      },
      nodes: [
        {
          blockedBy: [],
          id: "room:r1",
          kind: "room",
          roomId: "r1",
          status: "waiting",
          summary: "Room 1",
          title: "Room 1",
          triggers: [],
          updatedAt: "2026-12-28T10:00:00Z",
        },
        {
          blockedBy: [],
          id: "room:r2",
          kind: "room",
          roomId: "r2",
          status: "waiting",
          summary: "Room 2",
          title: "Room 2",
          triggers: [],
          updatedAt: "2026-12-28T10:00:00Z",
        },
        {
          blockedBy: [],
          id: "task:t1",
          kind: "task",
          status: "working",
          summary: "Task 1",
          title: "Task 1",
          triggers: [],
          updatedAt: "2026-12-28T10:00:00Z",
        },
      ],
      queueRules: [],
      revision: "rev-r10-initial",
      zones: [
        {
          archivedAt: undefined,
          color: "#6366f1",
          createdAt: "2026-12-28T10:00:00Z",
          memberAgentIds: [],
          memberRoomIds: ["r1"],
          mountedSlotCount: 1,
          paused: false,
          sharedWikiRefs: [],
          title: "Alpha Zone",
          updatedAt: "2026-12-28T10:00:00Z",
          zoneId: "pzone_alpha",
        },
        {
          archivedAt: undefined,
          color: "#10b981",
          createdAt: "2026-12-28T10:00:00Z",
          memberAgentIds: [],
          memberRoomIds: ["r2"],
          mountedSlotCount: 1,
          paused: false,
          sharedWikiRefs: [],
          title: "Beta Zone",
          updatedAt: "2026-12-28T10:00:00Z",
          zoneId: "pzone_beta",
        },
      ],
    };

    let getCount = 0;
    const heldGets: Array<{
      id: number;
      resolve: (snap: OpsCanvasSnapshotResponse) => void;
      reject: (err: Error) => void;
    }> = [];
    const putBodies: OpsCanvasSnapshotResponse["layout"][] = [];
    const putResolvers: Array<
      (layout: OpsCanvasSnapshotResponse["layout"]) => void
    > = [];
    const pauseZoneHandlers: Array<(res: unknown) => void> = [];
    const postMemberHandlers: Array<(res: unknown) => void> = [];
    const deleteMemberHandlers: Array<{
      zoneId: string;
      resolve: (res: unknown) => void;
      reject: (err: Error) => void;
    }> = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () => {
        getCount += 1;
        const id = getCount;
        if (id === 1) return initialSnap;
        return new Promise((resolve, reject) => {
          heldGets.push({ id, reject, resolve });
        });
      },
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/ops-canvas/layout",
      ({ body }) => {
        const layout = body as OpsCanvasSnapshotResponse["layout"];
        putBodies.push(layout);
        return new Promise((resolve) => {
          putResolvers.push(resolve);
        });
      },
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/pause",
      () =>
        new Promise((resolve) => {
          pauseZoneHandlers.push(resolve);
        }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/members",
      () =>
        new Promise((resolve) => {
          postMemberHandlers.push(resolve);
        }),
    );
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/members/{memberKind}/{memberId}",
      ({ params }) =>
        new Promise((resolve, reject) => {
          deleteMemberHandlers.push({
            reject,
            resolve,
            zoneId: String(params.zoneId),
          });
        }),
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const mountCanvas = () =>
      render(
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
                      <OpsCanvasView
                        StudioApprovalDrawer={StubApprovalDrawer}
                      />
                    }
                    path="/t/:tenantId/studio"
                  />
                </Routes>
              </MemoryRouter>
            </InterfaceContext.Provider>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

    let view = mountCanvas();
    const mockStageRect = (el: HTMLElement) =>
      vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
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
    let stage = await screen.findByTestId("ops-canvas-stage");
    mockStageRect(stage);

    const dragTaskByDx = (dx: number, pointerId: number) => {
      const task1 = screen.getByTestId("ops-canvas-node-task:t1");
      fireEvent.pointerDown(task1, {
        button: 0,
        clientX: 860,
        clientY: 100,
        pointerId,
      });
      fireEvent.pointerMove(stage, {
        clientX: 860 + dx,
        clientY: 100,
        pointerId,
      });
      fireEvent.pointerUp(stage, {
        clientX: 860 + dx,
        clientY: 100,
        pointerId,
      });
    };

    // [R9-01a] Zone-pause-triggered GET #2 (width 580) completes BEFORE older
    // held resync GET #1 (width 440) -> cache keeps 580 & PUT is 950/580!
    dragTaskByDx(50, 701); // 850 -> 900
    await waitFor(() => expect(putBodies.length).toBe(1));
    act(() => {
      runtime.events.emitSignal({
        hint: { id: "r10-inv", resource: "ops-canvas", tenant_id: tenantId },
        type: "resource.invalidated",
      });
    });
    dragTaskByDx(50, 702); // 900 -> 950
    act(() => {
      putResolvers[0]!({ ...putBodies[0]!, updatedAt: "2026-12-28T17:00:00Z" });
    });
    await waitFor(() => expect(heldGets.length).toBe(1));
    const r901aGet1 = heldGets.shift()!;

    // Emit another invalidation while GET #1 is held, then trigger zone pause -> GET #2
    act(() => {
      runtime.events.emitSignal({
        hint: { id: "r10-inv", resource: "ops-canvas", tenant_id: tenantId },
        type: "resource.invalidated",
      });
    });
    fireEvent.click(screen.getByTestId("ops-canvas-zone-settings-pzone_beta"));
    await screen.findByTestId("ops-canvas-zone-inspector");
    fireEvent.click(screen.getByTestId("ops-canvas-zone-inspector-pause"));
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", {
        name: /pause/i,
      }),
    );
    await waitFor(() => expect(pauseZoneHandlers.length).toBe(1));
    act(() => {
      pauseZoneHandlers.shift()!({
        paused: true,
        zone: { ...initialSnap.zones![1]!, paused: true },
      });
    });
    await waitFor(() => expect(heldGets.length).toBe(1));
    const r901aGet2 = heldGets.shift()!;

    // Complete NEWER GET #2 (width 580) FIRST!
    const snap580: OpsCanvasSnapshotResponse = {
      ...initialSnap,
      layout: {
        ...initialSnap.layout,
        groups: initialSnap.layout.groups.map((g) =>
          g.id === "grp_plain" ? { ...g, width: 580 } : g,
        ),
        nodes: {
          ...initialSnap.layout.nodes,
          "task:t1": { height: 144, width: 300, x: 900, y: 80 },
        },
      },
      revision: "rev-r901a-get2-580",
    };
    act(() => {
      r901aGet2.resolve(snap580);
    });
    await waitFor(() =>
      expect(
        queryClient
          .getQueryData<OpsCanvasSnapshotResponse>(key)
          ?.layout?.groups?.find((g) => g.id === "grp_plain")?.width,
      ).toBe(580),
    );

    // Now resolve OLDER GET #1 returning stale 440 -> MUST NOT overwrite 580!
    act(() => {
      r901aGet1.resolve({
        ...initialSnap,
        layout: {
          ...initialSnap.layout,
          nodes: {
            ...initialSnap.layout.nodes,
            "task:t1": { height: 144, width: 300, x: 900, y: 80 },
          },
        },
        revision: "rev-r901a-get1-stale-440",
      });
    });
    await waitFor(() => expect(putBodies.length).toBe(2));
    expect(putBodies[1]!.nodes["task:t1"]?.x).toBe(950);
    expect(putBodies[1]!.groups.find((g) => g.id === "grp_plain")?.width).toBe(
      580,
    );
    expect(
      queryClient
        .getQueryData<OpsCanvasSnapshotResponse>(key)
        ?.layout?.groups?.find((g) => g.id === "grp_plain")?.width,
    ).toBe(580);
    act(() => {
      putResolvers[1]!({ ...putBodies[1]!, updatedAt: "2026-12-28T17:00:01Z" });
    });
    await new Promise((r) => setTimeout(r, 20));

    // [R9-01b] Direct invalidateQueries-triggered GET #2 (width 600) completes
    // BEFORE older held resync GET #1 (width 440) -> cache keeps 600 & PUT is 980/600!
    dragTaskByDx(10, 703); // 950 -> 960
    await waitFor(() => expect(putBodies.length).toBe(3));
    act(() => {
      runtime.events.emitSignal({
        hint: { id: "r10-inv", resource: "ops-canvas", tenant_id: tenantId },
        type: "resource.invalidated",
      });
    });
    dragTaskByDx(20, 704); // 960 -> 980
    act(() => {
      putResolvers[2]!({ ...putBodies[2]!, updatedAt: "2026-12-28T17:00:02Z" });
    });
    await waitFor(() => expect(heldGets.length).toBe(1));
    const r901bGet1 = heldGets.shift()!;
    act(() => {
      runtime.events.emitSignal({
        hint: { id: "r10-inv", resource: "ops-canvas", tenant_id: tenantId },
        type: "resource.invalidated",
      });
    });
    void queryClient.invalidateQueries({ exact: true, queryKey: key });
    await waitFor(() => expect(heldGets.length).toBe(1));
    const r901bGet2 = heldGets.shift()!;
    const snap600: OpsCanvasSnapshotResponse = {
      ...snap580,
      layout: {
        ...snap580.layout,
        groups: snap580.layout.groups.map((g) =>
          g.id === "grp_plain" ? { ...g, width: 600 } : g,
        ),
        nodes: {
          ...snap580.layout.nodes,
          "task:t1": { height: 144, width: 300, x: 960, y: 80 },
        },
      },
      revision: "rev-r901b-get2-600",
    };
    act(() => {
      r901bGet2.resolve(snap600);
    });
    await waitFor(() =>
      expect(
        queryClient
          .getQueryData<OpsCanvasSnapshotResponse>(key)
          ?.layout?.groups?.find((g) => g.id === "grp_plain")?.width,
      ).toBe(600),
    );
    act(() => {
      r901bGet1.resolve({
        ...initialSnap,
        revision: "rev-r901b-get1-stale-440",
      });
    });
    await waitFor(() => expect(putBodies.length).toBe(4));
    expect(putBodies[3]!.nodes["task:t1"]?.x).toBe(980);
    expect(putBodies[3]!.groups.find((g) => g.id === "grp_plain")?.width).toBe(
      600,
    );
    act(() => {
      putResolvers[3]!({ ...putBodies[3]!, updatedAt: "2026-12-28T17:00:03Z" });
    });
    await new Promise((r) => setTimeout(r, 20));

    // [R9-04 & R12-02] Continuous server status-only invalidations
    // (`resource: "work-items"` with pure `id === tenantId`, explicit
    // `resource: "ops-canvas"` with `scope: "status"` & `id === tenantId`, and
    // `work_item.changed`) NEVER arm layout resync or starve queued layout PUTs!
    dragTaskByDx(10, 705); // 980 -> 990
    await waitFor(() => expect(putBodies.length).toBe(5));
    const getsBeforeR904 = getCount;
    act(() => {
      for (let burst = 0; burst < 6; burst += 1) {
        runtime.events.emitSignal({
          event: { event_type: "work_item.changed" },
          type: "room.event",
        } as unknown as Parameters<typeof runtime.events.emitSignal>[0]);
        runtime.events.emitSignal({
          hint: {
            id: tenantId,
            resource: "work-items",
            tenant_id: tenantId,
          },
          type: "resource.invalidated",
        });
        runtime.events.emitSignal({
          hint: {
            id: tenantId,
            resource: "ops-canvas",
            scope: "status",
            tenant_id: tenantId,
          } as unknown as Extract<
            Parameters<typeof runtime.events.emitSignal>[0],
            { type: "resource.invalidated" }
          >["hint"],
          type: "resource.invalidated",
        });
      }
    });
    dragTaskByDx(15, 706); // 990 -> 1005
    act(() => {
      putResolvers[4]!({ ...putBodies[4]!, updatedAt: "2026-12-28T17:00:04Z" });
    });
    // Dispatches PUT #6 immediately with 0 blocking layout resync GETs!
    await waitFor(() => expect(putBodies.length).toBe(6));
    expect(getCount).toBe(getsBeforeR904);
    expect(putBodies[5]!.nodes["task:t1"]?.x).toBe(1005);
    expect(putBodies[5]!.groups.find((g) => g.id === "grp_plain")?.width).toBe(
      600,
    );
    act(() => {
      putResolvers[5]!({ ...putBodies[5]!, updatedAt: "2026-12-28T17:00:05Z" });
    });
    await new Promise((r) => setTimeout(r, 20));
    while (heldGets.length > 0) {
      act(() => {
        heldGets.shift()!.resolve({
          ...snap600,
          layout: {
            ...snap600.layout,
            nodes: {
              ...snap600.layout.nodes,
              "task:t1": { height: 144, width: 300, x: 1005, y: 80 },
            },
          },
          revision: "rev-r904-settled",
        });
      });
    }
    await new Promise((r) => setTimeout(r, 20));

    // [R9-03b] Warm remount after immediate unmount before 250ms idle layout SSE
    // debounce MUST immediately trigger a replacement GET on remount!
    const getsBeforeR903b = getCount;
    act(() => {
      runtime.events.emitSignal({
        hint: { id: "r10-inv", resource: "ops-canvas", tenant_id: tenantId },
        type: "resource.invalidated",
      });
    });
    // Unmount immediately BEFORE 250ms debounce fires!
    view.unmount();
    expect(getCount).toBe(getsBeforeR903b);
    // Warm remount immediately -> MUST fire replacement GET right away!
    view = mountCanvas();
    await waitFor(() => expect(getCount).toBe(getsBeforeR903b + 1));
    await waitFor(() => expect(heldGets.length).toBeGreaterThanOrEqual(1));
    act(() => {
      heldGets
        .shift()!
        .resolve(
          queryClient.getQueryData<OpsCanvasSnapshotResponse>(key) ?? snap600,
        );
    });
    stage = await screen.findByTestId("ops-canvas-stage");
    mockStageRect(stage);

    // [R9-02] Evict cache -> remount starts rehydration GET -> settle POST
    // while rehydration GET is STILL in flight -> rehydration GET completing
    // MUST immediately emit source DELETE Beta (not stranded!)
    const room2 = screen.getByTestId("ops-canvas-node-room:r2");
    fireEvent.pointerDown(room2, {
      button: 0,
      clientX: 120,
      clientY: 570,
      pointerId: 707,
    });
    fireEvent.pointerMove(stage, {
      clientX: 120,
      clientY: 180,
      pointerId: 707,
    });
    fireEvent.pointerUp(stage, { clientX: 120, clientY: 180, pointerId: 707 });
    await waitFor(() => expect(postMemberHandlers.length).toBe(1));

    view.unmount();
    queryClient.removeQueries({ exact: true, queryKey: key });
    expect(queryClient.getQueryData(key)).toBeUndefined();

    // Remount -> starts rehydration GET (held!)
    view = mountCanvas();
    await waitFor(() => expect(heldGets.length).toBe(1));
    const rehydrateGet = heldGets.shift()!;

    // Settle POST while rehydration GET is STILL in flight!
    act(() => {
      postMemberHandlers.shift()!({
        mountedRefCount: 1,
        revokedRefCount: 0,
        zone: { ...initialSnap.zones![0]!, memberRoomIds: ["r1", "r2"] },
      });
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(deleteMemberHandlers.length).toBe(0);

    // Resolve rehydration GET confirming Alpha -> MUST emit source DELETE Beta!
    act(() => {
      rehydrateGet.resolve({
        ...snap600,
        revision: "rev-r902-mounted-rehydrate",
        zones: [
          { ...initialSnap.zones![0]!, memberRoomIds: ["r1", "r2"] },
          initialSnap.zones![1]!,
        ],
      });
    });
    await waitFor(() => expect(deleteMemberHandlers.length).toBe(1));
    expect(deleteMemberHandlers[0]!.zoneId).toBe("pzone_beta");
    view.unmount();

    // [R9-03a] 32 distinct tenants under StrictMode (gcTime: 0): emit idle
    // layout SSE and immediately unmount before 250ms debounce ->
    // 0/32 queries, 0/32 mutations, 0/32 QueryCache listeners!
    const idleQc = new QueryClient({
      defaultOptions: { queries: { gcTime: 0, retry: false } },
    });
    const idleRuntime = createTestTeamHubRuntime();
    idleRuntime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () => initialSnap,
    );
    for (let i = 0; i < 32; i += 1) {
      const tid = `idle_sse_tenant_${i}`;
      const v = render(
        <StrictMode>
          <QueryClientProvider client={idleQc}>
            <TeamHubRuntimeProvider runtime={idleRuntime}>
              <InterfaceContext.Provider
                value={
                  { simple: true } as unknown as NonNullable<
                    React.ContextType<typeof InterfaceContext>
                  >
                }
              >
                <MemoryRouter initialEntries={[`/t/${tid}/studio#canvas`]}>
                  <Routes>
                    <Route
                      element={
                        <OpsCanvasView
                          StudioApprovalDrawer={StubApprovalDrawer}
                        />
                      }
                      path="/t/:tenantId/studio"
                    />
                  </Routes>
                </MemoryRouter>
              </InterfaceContext.Provider>
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );
      await screen.findByTestId("ops-canvas-stage");
      act(() => {
        idleRuntime.events.emitSignal({
          hint: { id: `r10-idle-${i}`, resource: "ops-canvas", tenant_id: tid },
          type: "resource.invalidated",
        });
      });
      // Unmount immediately BEFORE 250ms debounce fires!
      v.unmount();
    }
    await new Promise((r) => setTimeout(r, 30));
    expect(idleQc.getQueryCache().getAll().length).toBe(0);
    expect(idleQc.getMutationCache().getAll().length).toBe(0);
    expect(
      (idleQc.getQueryCache() as unknown as { listeners: Set<unknown> })
        .listeners.size,
    ).toBe(0);
  });

  it("[R10-01, R10-02] preserves write-queue protection across warm remount and multi-view shared-tenant unmount, and drains standalone 440->440->580 and 5-hop genuine chains without capping", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const key = opsCanvasSnapshotQueryKey(tenantId);

    const initialSnap: OpsCanvasSnapshotResponse = {
      conflicts: [],
      edges: [],
      generatedAt: "2026-12-28T10:00:00Z",
      handoffWires: [],
      layout: {
        groups: [
          {
            height: 260,
            id: "grp_plain",
            label: "Plain Group",
            nodeIds: ["task:t1"],
            width: 440,
            x: 560,
            y: 40,
          },
        ],
        nodes: {
          "task:t1": { height: 144, width: 300, x: 850, y: 80 },
        },
        updatedAt: "2026-12-28T10:00:00Z",
        version: 1,
        viewMode: "topology",
        viewport: { x: 0, y: 0, zoom: 1 },
      },
      nodes: [
        {
          blockedBy: [],
          id: "task:t1",
          kind: "task",
          status: "working",
          summary: "Task 1",
          title: "Task 1",
          triggers: [],
          updatedAt: "2026-12-28T10:00:00Z",
        },
      ],
      queueRules: [],
      revision: "rev-r11-initial",
      zones: [],
    };

    let getCount = 0;
    let holdGets = false;
    const heldGets: Array<{
      resolve: (snap: OpsCanvasSnapshotResponse) => void;
    }> = [];
    const putBodies: OpsCanvasSnapshotResponse["layout"][] = [];
    const putResolvers: Array<
      (layout: OpsCanvasSnapshotResponse["layout"]) => void
    > = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () => {
        getCount += 1;
        if (!holdGets) return initialSnap;
        return new Promise((resolve) => {
          heldGets.push({ resolve });
        });
      },
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/ops-canvas/layout",
      ({ body }) => {
        const layout = body as OpsCanvasSnapshotResponse["layout"];
        putBodies.push(layout);
        return new Promise((resolve) => {
          putResolvers.push(resolve);
        });
      },
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });

    const mountView = (strict = false) => {
      const content = (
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
                      <OpsCanvasView
                        StudioApprovalDrawer={StubApprovalDrawer}
                      />
                    }
                    path="/t/:tenantId/studio"
                  />
                </Routes>
              </MemoryRouter>
            </InterfaceContext.Provider>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      );
      return render(strict ? <StrictMode>{content}</StrictMode> : content);
    };

    const mockRect = (el: HTMLElement) =>
      vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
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

    // [R10-01a] Idle layout SSE -> unmount before 250ms debounce -> warm remount
    // under StrictMode -> hold replacement GET (580) -> drag task:t1 to 950 ->
    // MUST emit 0 premature 950/440 PUTs and drain 950/580 once GET resolves!
    let view = mountView(true);
    await screen.findByTestId("ops-canvas-stage");
    holdGets = true;
    act(() => {
      runtime.events.emitSignal({
        hint: { id: "r11-idle-1", resource: "ops-canvas", tenant_id: tenantId },
        type: "resource.invalidated",
      });
    });
    view.unmount();

    // Warm remount immediately -> replacement GET starts & is held
    view = mountView(true);
    await waitFor(() => expect(heldGets.length).toBeGreaterThanOrEqual(1));
    const warmStage = await screen.findByTestId("ops-canvas-stage");
    mockRect(warmStage);
    const task1 = screen.getByTestId("ops-canvas-node-task:t1");
    fireEvent.pointerDown(task1, {
      button: 0,
      clientX: 860,
      clientY: 100,
      pointerId: 801,
    });
    fireEvent.pointerMove(warmStage, {
      clientX: 960,
      clientY: 100,
      pointerId: 801,
    });
    fireEvent.pointerUp(warmStage, {
      clientX: 960,
      clientY: 100,
      pointerId: 801,
    });
    await new Promise((r) => setTimeout(r, 25));
    // ZERO premature 950/440 PUTs while replacement GET is held!
    expect(putBodies.length).toBe(0);

    // Resolve replacement GET with remote width 580 -> drains 950/580!
    const snap580: OpsCanvasSnapshotResponse = {
      ...initialSnap,
      layout: {
        ...initialSnap.layout,
        groups: initialSnap.layout.groups.map((g) =>
          g.id === "grp_plain" ? { ...g, width: 580 } : g,
        ),
      },
      revision: "rev-r11-warm-580",
    };
    while (heldGets.length > 0) {
      act(() => {
        heldGets.shift()!.resolve(snap580);
      });
    }
    await waitFor(() => expect(putBodies.length).toBe(1));
    expect(putBodies[0]!.nodes["task:t1"]?.x).toBe(950);
    expect(putBodies[0]!.groups.find((g) => g.id === "grp_plain")?.width).toBe(
      580,
    );
    act(() => {
      putResolvers[0]!({ ...putBodies[0]!, updatedAt: "2026-12-28T19:00:00Z" });
    });
    await new Promise((r) => setTimeout(r, 20));

    // [R10-01b] Two mounted views sharing one (queryClient, tenantId) ->
    // layout SSE invalidate -> unmount 2nd view BEFORE 250ms debounce ->
    // surviving 1st view MUST still fire replacement GET (620) AND protect drag!
    const view2 = mountView(false);
    const getsBeforeMulti = getCount;
    act(() => {
      runtime.events.emitSignal({
        hint: {
          id: "r11-multi-1",
          resource: "ops-canvas",
          tenant_id: tenantId,
        },
        type: "resource.invalidated",
      });
    });
    // Immediately unmount 2nd view before 250ms debounce!
    view2.unmount();

    // Wait for shared 250ms debounce to fire on surviving view 1!
    await waitFor(() => expect(getCount).toBe(getsBeforeMulti + 1), {
      timeout: 1_500,
    });
    await waitFor(() => expect(heldGets.length).toBe(1));

    // Drag on surviving view 1 while replacement GET (620) is held -> 0 premature PUTs!
    const survivingStage = screen.getByTestId("ops-canvas-stage");
    mockRect(survivingStage);
    const survivingTask = screen.getByTestId("ops-canvas-node-task:t1");
    fireEvent.pointerDown(survivingTask, {
      button: 0,
      clientX: 960,
      clientY: 100,
      pointerId: 802,
    });
    fireEvent.pointerMove(survivingStage, {
      clientX: 980,
      clientY: 100,
      pointerId: 802,
    });
    fireEvent.pointerUp(survivingStage, {
      clientX: 980,
      clientY: 100,
      pointerId: 802,
    });
    await new Promise((r) => setTimeout(r, 25));
    expect(putBodies.length).toBe(1);

    const snap620: OpsCanvasSnapshotResponse = {
      ...snap580,
      layout: {
        ...snap580.layout,
        groups: snap580.layout.groups.map((g) =>
          g.id === "grp_plain" ? { ...g, width: 620 } : g,
        ),
        nodes: {
          ...snap580.layout.nodes,
          "task:t1": { height: 144, width: 300, x: 950, y: 80 },
        },
      },
      revision: "rev-r11-multi-620",
    };
    act(() => {
      heldGets.shift()!.resolve(snap620);
    });
    await waitFor(() => expect(putBodies.length).toBe(2));
    expect(putBodies[1]!.nodes["task:t1"]?.x).toBe(970);
    expect(putBodies[1]!.groups.find((g) => g.id === "grp_plain")?.width).toBe(
      620,
    );
    act(() => {
      putResolvers[1]!({ ...putBodies[1]!, updatedAt: "2026-12-28T19:00:01Z" });
    });
    await new Promise((r) => setTimeout(r, 20));

    // [R10-02 mounted] Standalone ops-canvas invalidation chain 440 -> 440 -> 700
    // (ZERO work_item.changed!) MUST drain all 3 GETs and dispatch 990/700!
    fireEvent.pointerDown(survivingTask, {
      button: 0,
      clientX: 980,
      clientY: 100,
      pointerId: 803,
    });
    fireEvent.pointerMove(survivingStage, {
      clientX: 990,
      clientY: 100,
      pointerId: 803,
    });
    fireEvent.pointerUp(survivingStage, {
      clientX: 990,
      clientY: 100,
      pointerId: 803,
    });
    await waitFor(() => expect(putBodies.length).toBe(3));
    act(() => {
      runtime.events.emitSignal({
        hint: { id: "r11-gen-1", resource: "ops-canvas", tenant_id: tenantId },
        type: "resource.invalidated",
      });
    });
    fireEvent.pointerDown(survivingTask, {
      button: 0,
      clientX: 990,
      clientY: 100,
      pointerId: 804,
    });
    fireEvent.pointerMove(survivingStage, {
      clientX: 1000,
      clientY: 100,
      pointerId: 804,
    });
    fireEvent.pointerUp(survivingStage, {
      clientX: 1000,
      clientY: 100,
      pointerId: 804,
    });
    act(() => {
      putResolvers[2]!({ ...putBodies[2]!, updatedAt: "2026-12-28T19:00:02Z" });
    });

    // Hop 1: 440 + genuine signal #2
    await waitFor(() => expect(heldGets.length).toBe(1));
    act(() => {
      runtime.events.emitSignal({
        hint: { id: "r11-gen-2", resource: "ops-canvas", tenant_id: tenantId },
        type: "resource.invalidated",
      });
      heldGets.shift()!.resolve({
        ...initialSnap,
        layout: {
          ...initialSnap.layout,
          nodes: {
            ...initialSnap.layout.nodes,
            "task:t1": { height: 144, width: 300, x: 980, y: 80 },
          },
        },
        revision: "rev-r11-chain-440-1",
      });
    });

    // Hop 2: 440 + genuine signal #3 -> MUST NOT break early!
    await waitFor(() => expect(heldGets.length).toBe(1));
    expect(putBodies.length).toBe(3);
    act(() => {
      runtime.events.emitSignal({
        hint: { id: "r11-gen-3", resource: "ops-canvas", tenant_id: tenantId },
        type: "resource.invalidated",
      });
      heldGets.shift()!.resolve({
        ...initialSnap,
        layout: {
          ...initialSnap.layout,
          nodes: {
            ...initialSnap.layout.nodes,
            "task:t1": { height: 144, width: 300, x: 980, y: 80 },
          },
        },
        revision: "rev-r11-chain-440-2",
      });
    });

    // Hop 3: 700 -> drains 990/700!
    await waitFor(() => expect(heldGets.length).toBe(1));
    expect(putBodies.length).toBe(3);
    act(() => {
      heldGets.shift()!.resolve({
        ...initialSnap,
        layout: {
          ...initialSnap.layout,
          groups: initialSnap.layout.groups.map((g) =>
            g.id === "grp_plain" ? { ...g, width: 700 } : g,
          ),
          nodes: {
            ...initialSnap.layout.nodes,
            "task:t1": { height: 144, width: 300, x: 980, y: 80 },
          },
        },
        revision: "rev-r11-chain-700",
      });
    });
    await waitFor(() => expect(putBodies.length).toBe(4));
    expect(putBodies[3]!.nodes["task:t1"]?.x).toBe(990);
    expect(putBodies[3]!.groups.find((g) => g.id === "grp_plain")?.width).toBe(
      700,
    );
    expect(
      queryClient
        .getQueryData<OpsCanvasSnapshotResponse>(key)
        ?.layout?.groups?.find((g) => g.id === "grp_plain")?.width,
    ).toBe(700);
    view.unmount();
  });

  it("[R11-01, R11-02, R11-03, R11-04, R11-05, R11-06, R11-07] closes aborted/older-GET lock release, partial setQueryData warm remount, unscoped layout preservation, zero-leak 32-tenant teardown on reverse/failed-idle GETs, and status-scoped burst non-starvation", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const key = opsCanvasSnapshotQueryKey(tenantId);

    const initialSnap: OpsCanvasSnapshotResponse = {
      conflicts: [],
      edges: [],
      generatedAt: "2026-12-28T10:00:00Z",
      handoffWires: [],
      layout: {
        groups: [
          {
            height: 260,
            id: "grp_plain",
            label: "Plain Group",
            nodeIds: ["task:t1"],
            width: 440,
            x: 560,
            y: 40,
          },
        ],
        nodes: {
          "task:t1": { height: 144, width: 300, x: 850, y: 80 },
        },
        updatedAt: "2026-12-28T10:00:00Z",
        version: 1,
        viewMode: "topology",
        viewport: { x: 0, y: 0, zoom: 1 },
      },
      nodes: [
        {
          blockedBy: [],
          id: "task:t1",
          kind: "task",
          status: "working",
          summary: "Task 1",
          title: "Task 1",
          triggers: [],
          updatedAt: "2026-12-28T10:00:00Z",
        },
      ],
      queueRules: [],
      revision: "rev-r12-initial",
      zones: [],
    };

    let holdGets = false;
    const heldGets: Array<{
      resolve: (snap: OpsCanvasSnapshotResponse) => void;
      reject: (err: Error) => void;
    }> = [];
    const putBodies: OpsCanvasSnapshotResponse["layout"][] = [];
    const putResolvers: Array<
      (layout: OpsCanvasSnapshotResponse["layout"]) => void
    > = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      ({ request }) => {
        if (!holdGets) return initialSnap;
        return new Promise((resolve, reject) => {
          const entry = { reject, resolve };
          heldGets.push(entry);
          request.signal.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      },
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/ops-canvas/layout",
      ({ body }) => {
        const layout = body as OpsCanvasSnapshotResponse["layout"];
        putBodies.push(layout);
        return new Promise((resolve) => {
          putResolvers.push(resolve);
        });
      },
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });

    const mountView = (strict = false) => {
      const content = (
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
                      <OpsCanvasView
                        StudioApprovalDrawer={StubApprovalDrawer}
                      />
                    }
                    path="/t/:tenantId/studio"
                  />
                </Routes>
              </MemoryRouter>
            </InterfaceContext.Provider>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      );
      return render(strict ? <StrictMode>{content}</StrictMode> : content);
    };

    const mockRect = (el: HTMLElement) =>
      vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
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

    // [R11-01a] Abort-aware StrictMode warm remount: GET #1 aborts while GET #2
    // is held -> drag to 950 MUST emit 0 premature 950/440 PUTs and drain 950/580!
    let view = mountView(true);
    await screen.findByTestId("ops-canvas-stage");
    holdGets = true;
    act(() => {
      runtime.events.emitSignal({
        hint: { id: tenantId, resource: "ops-canvas", tenant_id: tenantId },
        type: "resource.invalidated",
      });
    });
    view.unmount();

    view = mountView(true);
    await waitFor(() => expect(heldGets.length).toBeGreaterThanOrEqual(1));
    await new Promise((r) => setTimeout(r, 20));
    const stage1 = await screen.findByTestId("ops-canvas-stage");
    mockRect(stage1);
    const t1 = screen.getByTestId("ops-canvas-node-task:t1");
    fireEvent.pointerDown(t1, {
      button: 0,
      clientX: 860,
      clientY: 100,
      pointerId: 901,
    });
    fireEvent.pointerMove(stage1, {
      clientX: 960,
      clientY: 100,
      pointerId: 901,
    });
    fireEvent.pointerUp(stage1, {
      clientX: 960,
      clientY: 100,
      pointerId: 901,
    });
    await new Promise((r) => setTimeout(r, 25));
    expect(putBodies.length).toBe(0);

    const snap580: OpsCanvasSnapshotResponse = {
      ...initialSnap,
      layout: {
        ...initialSnap.layout,
        groups: initialSnap.layout.groups.map((g) =>
          g.id === "grp_plain" ? { ...g, width: 580 } : g,
        ),
      },
      revision: "rev-r12-abort-580",
    };
    while (heldGets.length > 0) {
      act(() => {
        heldGets.shift()!.resolve(snap580);
      });
    }
    await waitFor(() => expect(putBodies.length).toBe(1));
    expect(putBodies[0]!.nodes["task:t1"]?.x).toBe(950);
    expect(putBodies[0]!.groups.find((g) => g.id === "grp_plain")?.width).toBe(
      580,
    );
    act(() => {
      putResolvers[0]!({ ...putBodies[0]!, updatedAt: "2026-12-28T20:00:00Z" });
    });
    await new Promise((r) => setTimeout(r, 20));

    // [R11-02] Idle teardown -> manual zone-only setQueryData clears isInvalidated
    // -> warm remount MUST still fire replacement full-GET & drain 970/640!
    act(() => {
      runtime.events.emitSignal({
        hint: { id: tenantId, resource: "ops-canvas", tenant_id: tenantId },
        type: "resource.invalidated",
      });
    });
    view.unmount();

    // Simulate manual partial cache patch clearing TanStack's isInvalidated!
    queryClient.setQueryData<OpsCanvasSnapshotResponse>(key, (curr) =>
      curr ? { ...curr, revision: "rev-r12-manual-partial-patch" } : curr,
    );
    expect(
      queryClient.getQueryCache().find({ exact: true, queryKey: key })?.state
        .isInvalidated,
    ).toBe(false);

    view = mountView(false);
    await waitFor(() => expect(heldGets.length).toBeGreaterThanOrEqual(1));
    const stage2 = await screen.findByTestId("ops-canvas-stage");
    mockRect(stage2);
    const t2 = screen.getByTestId("ops-canvas-node-task:t1");
    fireEvent.pointerDown(t2, {
      button: 0,
      clientX: 960,
      clientY: 100,
      pointerId: 902,
    });
    fireEvent.pointerMove(stage2, {
      clientX: 980,
      clientY: 100,
      pointerId: 902,
    });
    fireEvent.pointerUp(stage2, {
      clientX: 980,
      clientY: 100,
      pointerId: 902,
    });
    await new Promise((r) => setTimeout(r, 25));
    expect(putBodies.length).toBe(1);

    const snap640: OpsCanvasSnapshotResponse = {
      ...snap580,
      layout: {
        ...snap580.layout,
        groups: snap580.layout.groups.map((g) =>
          g.id === "grp_plain" ? { ...g, width: 640 } : g,
        ),
        nodes: {
          ...snap580.layout.nodes,
          "task:t1": { height: 144, width: 300, x: 950, y: 80 },
        },
      },
      revision: "rev-r12-partial-640",
    };
    while (heldGets.length > 0) {
      act(() => {
        heldGets.shift()!.resolve(snap640);
      });
    }
    await waitFor(() => expect(putBodies.length).toBe(2));
    expect(putBodies[1]!.nodes["task:t1"]?.x).toBe(970);
    expect(putBodies[1]!.groups.find((g) => g.id === "grp_plain")?.width).toBe(
      640,
    );
    act(() => {
      putResolvers[1]!({ ...putBodies[1]!, updatedAt: "2026-12-28T20:00:01Z" });
    });
    await new Promise((r) => setTimeout(r, 20));

    // [R11-03] Unmatched work_item.changed + independent unscoped layout
    // invalidation 1ms later MUST NEVER be swallowed -> drains 990/720!
    fireEvent.pointerDown(t2, {
      button: 0,
      clientX: 980,
      clientY: 100,
      pointerId: 903,
    });
    fireEvent.pointerMove(stage2, {
      clientX: 990,
      clientY: 100,
      pointerId: 903,
    });
    fireEvent.pointerUp(stage2, {
      clientX: 990,
      clientY: 100,
      pointerId: 903,
    });
    await waitFor(() => expect(putBodies.length).toBe(3));
    act(() => {
      runtime.events.emitSignal({
        event: { event_type: "work_item.changed" },
        type: "room.event",
      } as unknown as Parameters<typeof runtime.events.emitSignal>[0]);
      runtime.events.emitSignal({
        hint: { id: tenantId, resource: "ops-canvas", tenant_id: tenantId },
        type: "resource.invalidated",
      });
    });
    fireEvent.pointerDown(t2, {
      button: 0,
      clientX: 990,
      clientY: 100,
      pointerId: 904,
    });
    fireEvent.pointerMove(stage2, {
      clientX: 1000,
      clientY: 100,
      pointerId: 904,
    });
    fireEvent.pointerUp(stage2, {
      clientX: 1000,
      clientY: 100,
      pointerId: 904,
    });
    act(() => {
      putResolvers[2]!({ ...putBodies[2]!, updatedAt: "2026-12-28T20:00:02Z" });
    });
    // Hop 1: 640 + another unmatched work_item.changed + unscoped layout invalidation
    await waitFor(() => expect(heldGets.length).toBe(1));
    act(() => {
      runtime.events.emitSignal({
        event: { event_type: "work_item.changed" },
        type: "room.event",
      } as unknown as Parameters<typeof runtime.events.emitSignal>[0]);
      runtime.events.emitSignal({
        hint: { id: tenantId, resource: "ops-canvas", tenant_id: tenantId },
        type: "resource.invalidated",
      });
      heldGets.shift()!.resolve({
        ...snap640,
        layout: {
          ...snap640.layout,
          nodes: {
            ...snap640.layout.nodes,
            "task:t1": { height: 144, width: 300, x: 980, y: 80 },
          },
        },
        revision: "rev-r12-unswallowed-1",
      });
    });
    // Hop 2: 640 + unscoped layout invalidation -> MUST NOT break early!
    await waitFor(() => expect(heldGets.length).toBe(1));
    expect(putBodies.length).toBe(3);
    act(() => {
      runtime.events.emitSignal({
        hint: { id: tenantId, resource: "ops-canvas", tenant_id: tenantId },
        type: "resource.invalidated",
      });
      heldGets.shift()!.resolve({
        ...snap640,
        layout: {
          ...snap640.layout,
          nodes: {
            ...snap640.layout.nodes,
            "task:t1": { height: 144, width: 300, x: 980, y: 80 },
          },
        },
        revision: "rev-r12-unswallowed-2",
      });
    });
    // Hop 3: 720 -> drains 990/720!
    await waitFor(() => expect(heldGets.length).toBe(1));
    act(() => {
      heldGets.shift()!.resolve({
        ...snap640,
        layout: {
          ...snap640.layout,
          groups: snap640.layout.groups.map((g) =>
            g.id === "grp_plain" ? { ...g, width: 720 } : g,
          ),
          nodes: {
            ...snap640.layout.nodes,
            "task:t1": { height: 144, width: 300, x: 980, y: 80 },
          },
        },
        revision: "rev-r12-unswallowed-720",
      });
    });
    await waitFor(() => expect(putBodies.length).toBe(4));
    expect(putBodies[3]!.nodes["task:t1"]?.x).toBe(990);
    expect(putBodies[3]!.groups.find((g) => g.id === "grp_plain")?.width).toBe(
      720,
    );
    view.unmount();

    // [R11-04, R11-05, R11-06] 32 distinct tenants under StrictMode:
    // (a) 2 canvas invalidations + work_item.changed + immediate unmount -> 0/32 leaks!
    // (b) warm remount -> failed idle warm replacement GET (500) -> unmount + evict -> 0/32 leaks!
    const leakQc = new QueryClient({
      defaultOptions: { queries: { gcTime: 0, retry: false } },
    });
    const leakRuntime = createTestTeamHubRuntime();
    const failWarmFor = new Set<string>();
    leakRuntime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      ({ params }) => {
        const tid = String(params.tenantId);
        if (failWarmFor.has(tid)) {
          return Promise.reject(new Error("idle warm GET 500"));
        }
        return initialSnap;
      },
    );

    for (let i = 0; i < 32; i += 1) {
      const tid = `r11_teardown_tenant_${i}`;
      const renderTenant = () =>
        render(
          <StrictMode>
            <QueryClientProvider client={leakQc}>
              <TeamHubRuntimeProvider runtime={leakRuntime}>
                <InterfaceContext.Provider
                  value={
                    { simple: true } as unknown as NonNullable<
                      React.ContextType<typeof InterfaceContext>
                    >
                  }
                >
                  <MemoryRouter initialEntries={[`/t/${tid}/studio#canvas`]}>
                    <Routes>
                      <Route
                        element={
                          <OpsCanvasView
                            StudioApprovalDrawer={StubApprovalDrawer}
                          />
                        }
                        path="/t/:tenantId/studio"
                      />
                    </Routes>
                  </MemoryRouter>
                </InterfaceContext.Provider>
              </TeamHubRuntimeProvider>
            </QueryClientProvider>
          </StrictMode>,
        );

      if (i < 16) {
        // R11-04: 2 canvas invalidations + work_item.changed + immediate unmount
        const v = renderTenant();
        await screen.findByTestId("ops-canvas-stage");
        act(() => {
          leakRuntime.events.emitSignal({
            hint: { id: tid, resource: "ops-canvas", tenant_id: tid },
            type: "resource.invalidated",
          });
          leakRuntime.events.emitSignal({
            hint: { id: tid, resource: "ops-canvas", tenant_id: tid },
            type: "resource.invalidated",
          });
          leakRuntime.events.emitSignal({
            event: { event_type: "work_item.changed" },
            type: "room.event",
          } as unknown as Parameters<typeof leakRuntime.events.emitSignal>[0]);
        });
        v.unmount();
      } else {
        // R11-05 & R11-06: warm remount -> failed idle warm GET -> unmount + evict
        leakQc.setDefaultOptions({ queries: { gcTime: 60_000, retry: false } });
        const v1 = renderTenant();
        await screen.findByTestId("ops-canvas-stage");
        act(() => {
          leakRuntime.events.emitSignal({
            hint: { id: tid, resource: "ops-canvas", tenant_id: tid },
            type: "resource.invalidated",
          });
        });
        v1.unmount();
        failWarmFor.add(tid);
        const v2 = renderTenant();
        await new Promise((r) => setTimeout(r, 20));
        v2.unmount();
        leakQc.removeQueries({
          predicate: (q) => q.queryKey.includes(tid),
        });
        leakQc.setDefaultOptions({ queries: { gcTime: 0, retry: false } });
      }
    }
    await new Promise((r) => setTimeout(r, 30));
    expect(leakQc.getQueryCache().getAll().length).toBe(0);
    expect(leakQc.getMutationCache().getAll().length).toBe(0);
    expect(
      (leakQc.getQueryCache() as unknown as { listeners: Set<unknown> })
        .listeners.size,
    ).toBe(0);
    for (let i = 0; i < 32; i += 1) {
      expect(
        peekOpsCanvasTenantSyncStore(leakQc, `r11_teardown_tenant_${i}`),
      ).toBeUndefined();
    }
  });

  it("[R12-02 & R12-03] enforces strict omitted-scope write barrier, handles work-items status bursts + restored task topology, and evicts 0/32 abandoned 500 standalone resyncs under StrictMode", async () => {
    // Part A: [R12-02] Omitted scope (even with `:status` ID suffix!) MUST stay
    // layout-critical and hold the write barrier, while `work-items` bursts
    // (151ms, 21ms, 7 batched, 33 consecutive) NEVER starve queued PUTs, and a
    // restored (unarchived) task preserves its saved position & group membership.
    const tenantId = "t_r12_02_contract";
    const key = opsCanvasSnapshotQueryKey(tenantId);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const runtime = createTestTeamHubRuntime();

    const baseSnap: OpsCanvasSnapshotResponse = {
      conflicts: [],
      edges: [],
      generatedAt: "2026-12-29T00:00:00Z",
      handoffWires: [],
      layout: {
        groups: [
          {
            height: 260,
            id: "grp_saved",
            label: "Saved Group",
            nodeIds: ["task:t1", "task:t_restored"],
            width: 440,
            x: 80,
            y: 40,
          },
        ],
        nodes: {
          "task:t1": { height: 144, width: 300, x: 920, y: 80 },
          "task:t_restored": { height: 144, width: 300, x: 140, y: 90 },
        },
        updatedAt: "2026-12-29T00:00:00Z",
        version: 1,
        viewMode: "topology",
        viewport: { x: 0, y: 0, zoom: 1 },
      },
      nodes: [
        {
          blockedBy: [],
          id: "task:t1",
          kind: "task",
          status: "working",
          summary: "Primary task",
          taskId: "t1",
          title: "Task 1",
          triggers: [],
          updatedAt: "2026-12-29T00:00:00Z",
        },
      ],
      queueRules: [],
      revision: "rev-r12-base",
      zones: [],
    };

    const heldGets: Array<{
      readonly resolve: (snap: OpsCanvasSnapshotResponse) => void;
    }> = [];
    let getCount = 0;
    let holdNextGets = false;
    const putBodies: OpsCanvasSnapshotResponse["layout"][] = [];
    const putResolvers: Array<
      (layout: OpsCanvasSnapshotResponse["layout"]) => void
    > = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () => {
        getCount += 1;
        if (!holdNextGets) return baseSnap;
        return new Promise<OpsCanvasSnapshotResponse>((resolve) => {
          heldGets.push({ resolve });
        });
      },
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/ops-canvas/layout",
      ({ body }) => {
        const payload = body as OpsCanvasSnapshotResponse["layout"];
        putBodies.push(payload);
        return new Promise<OpsCanvasSnapshotResponse["layout"]>((resolve) => {
          putResolvers.push(resolve);
        });
      },
    );

    const view = render(
      <StrictMode>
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
                      <OpsCanvasView
                        StudioApprovalDrawer={StubApprovalDrawer}
                      />
                    }
                    path="/t/:tenantId/studio"
                  />
                </Routes>
              </MemoryRouter>
            </InterfaceContext.Provider>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    const mockStageRect = (el: HTMLElement) => {
      Object.defineProperty(el, "getBoundingClientRect", {
        configurable: true,
        value: () =>
          ({
            bottom: 760,
            height: 760,
            left: 0,
            right: 1200,
            top: 0,
            width: 1200,
            x: 0,
            y: 0,
          }) as DOMRect,
      });
    };

    const stage = await screen.findByTestId("ops-canvas-stage");
    mockStageRect(stage);
    holdNextGets = true;
    const dragTaskByDx = (dx: number, pointerId: number) => {
      const card = screen.getByTestId("ops-canvas-node-task:t1");
      fireEvent.pointerDown(card, {
        button: 0,
        clientX: 920,
        clientY: 110,
        pointerId,
      });
      fireEvent.pointerMove(stage, {
        clientX: 920 + dx,
        clientY: 110,
        pointerId,
      });
      fireEvent.pointerUp(stage, {
        clientX: 920 + dx,
        clientY: 110,
        pointerId,
      });
    };

    // 1. Start PUT #1, then emit an omitted-scope `ops-canvas` hint with a
    //    forged `${tenantId}:status` ID suffix -> MUST STILL arm layout resync
    //    and BLOCK PUT #2 until the authoritative resync GET completes!
    dragTaskByDx(20, 801); // 920 -> 940
    await waitFor(() => expect(putBodies.length).toBe(1));
    act(() => {
      runtime.events.emitSignal({
        hint: {
          id: `${tenantId}:status`,
          resource: "ops-canvas",
          tenant_id: tenantId,
        },
        type: "resource.invalidated",
      });
    });
    dragTaskByDx(20, 802); // 940 -> 960 (queued behind resync barrier!)
    act(() => {
      putResolvers[0]!({ ...putBodies[0]!, updatedAt: "2026-12-29T00:00:01Z" });
    });

    // Authoritative resync GET MUST run BEFORE PUT #2 — write barrier held!
    await waitFor(() => expect(heldGets.length).toBe(1));
    expect(putBodies.length).toBe(1);

    // Resync GET restores `task:t_restored` (unarchived!) with saved position
    // & group membership -> PUT #2 MUST preserve restored task position & group!
    const restoredSnap: OpsCanvasSnapshotResponse = {
      ...baseSnap,
      layout: {
        ...baseSnap.layout,
        groups: [
          {
            height: 260,
            id: "grp_saved",
            label: "Saved Group",
            nodeIds: ["task:t1", "task:t_restored"],
            width: 440,
            x: 80,
            y: 40,
          },
        ],
        nodes: {
          "task:t1": { height: 144, width: 300, x: 940, y: 80 },
          "task:t_restored": { height: 144, width: 300, x: 140, y: 90 },
        },
        updatedAt: "2026-12-29T00:00:02Z",
      },
      nodes: [
        ...baseSnap.nodes,
        {
          blockedBy: [],
          id: "task:t_restored",
          kind: "task",
          status: "waiting",
          summary: "Restored task",
          taskId: "t_restored",
          title: "Restored Task",
          triggers: [],
          updatedAt: "2026-12-29T00:00:02Z",
        },
      ],
      revision: "rev-r12-restored",
    };
    act(() => {
      heldGets.shift()!.resolve(restoredSnap);
    });
    await waitFor(() => expect(putBodies.length).toBe(2));
    expect(putBodies[1]!.nodes["task:t1"]?.x).toBe(960);
    expect(putBodies[1]!.nodes["task:t_restored"]).toMatchObject({
      x: 140,
      y: 90,
    });
    expect(
      putBodies[1]!.groups.find((g) => g.id === "grp_saved")?.nodeIds,
    ).toContain("task:t_restored");

    // 2. While PUT #2 is in flight, emit `work-items` bursts (7 batched + 33
    //    consecutive + spaced) -> ZERO blocking layout resync GETs, PUT #3 fires
    //    immediately!
    const getsBeforeBursts = getCount;
    act(() => {
      for (let i = 0; i < 7; i += 1) {
        runtime.events.emitSignal({
          hint: { id: tenantId, resource: "work-items", tenant_id: tenantId },
          type: "resource.invalidated",
        });
      }
    });
    await new Promise((r) => setTimeout(r, 21));
    act(() => {
      for (let i = 0; i < 33; i += 1) {
        runtime.events.emitSignal({
          hint: { id: tenantId, resource: "work-items", tenant_id: tenantId },
          type: "resource.invalidated",
        });
      }
    });
    dragTaskByDx(15, 803); // 960 -> 975
    act(() => {
      putResolvers[1]!({ ...putBodies[1]!, updatedAt: "2026-12-29T00:00:03Z" });
    });
    await waitFor(() => expect(putBodies.length).toBe(3));
    expect(getCount).toBe(getsBeforeBursts);
    expect(putBodies[2]!.nodes["task:t1"]?.x).toBe(975);
    expect(putBodies[2]!.nodes["task:t_restored"]).toMatchObject({
      x: 140,
      y: 90,
    });
    act(() => {
      putResolvers[2]!({ ...putBodies[2]!, updatedAt: "2026-12-29T00:00:04Z" });
    });
    // [R25 CI-1] Deterministically drain the 1 trailing non-blocking `work-items`
    // status refresh GET armed during step 2 before entering step 3 so its 250ms
    // debounce timer can never race with step 3 or the post-PUT-6 quiescence check!
    await waitFor(() => expect(heldGets.length).toBe(1));
    const settledSnapAt975: OpsCanvasSnapshotResponse = {
      ...restoredSnap,
      layout: {
        ...restoredSnap.layout,
        nodes: {
          ...restoredSnap.layout.nodes,
          "task:t1": { height: 144, width: 300, x: 975, y: 80 },
        },
      },
      revision: "rev-r25-work-items-status-settled",
    };
    act(() => {
      heldGets.shift()!.resolve(settledSnapAt975);
    });
    await waitFor(() => {
      const store = getOpsCanvasTenantSyncStore(queryClient, tenantId);
      expect(
        queryClient.getQueryData<OpsCanvasSnapshotResponse>(key)?.revision,
      ).toBe("rev-r25-work-items-status-settled");
      expect(queryClient.isFetching({ exact: true, queryKey: key })).toBe(0);
      expect(store.isQueueBusy()).toBe(false);
      expect(store.hasPendingResync()).toBe(false);
      expect(store.hasPendingNonLayoutRefresh()).toBe(false);
    });
    expect(heldGets.length).toBe(0);

    // 3. [R15-01 & R17 P3-02/P2-01] Genuine 33-event sustained lifecycle
    //    `ops-canvas` invalidation burst with unchanged topology MUST NOT starve
    //    edit #1 (PUT #5) OR a second queued edit (PUT #6), AND `stream.resync`
    //    MUST remain non-bypassable in the mounted React view!
    dragTaskByDx(15, 804); // 975 -> 990 (PUT #4 starts)
    await waitFor(() => expect(putBodies.length).toBe(4));
    let mountedBurstCount = 0;
    const emitMountedOpsCanvas = (n: number) => {
      act(() => {
        for (let k = 0; k < n; k += 1) {
          runtime.events.emitSignal({
            hint: { id: tenantId, resource: "ops-canvas", tenant_id: tenantId },
            type: "resource.invalidated",
          });
          mountedBurstCount += 1;
        }
      });
    };

    emitMountedOpsCanvas(5);
    dragTaskByDx(15, 805); // 990 -> 1005 (queued PUT #5 behind `ops-canvas` resync!)
    act(() => {
      putResolvers[3]!({ ...putBodies[3]!, updatedAt: "2026-12-29T00:00:05Z" });
    });

    const settledSnapAt990: OpsCanvasSnapshotResponse = {
      ...restoredSnap,
      layout: {
        ...restoredSnap.layout,
        nodes: {
          ...restoredSnap.layout.nodes,
          "task:t1": { height: 144, width: 300, x: 990, y: 80 },
        },
      },
    };
    for (let burst = 0; burst < 4; burst += 1) {
      await waitFor(() => expect(heldGets.length).toBeGreaterThanOrEqual(1));
      expect(putBodies.length).toBe(4);
      emitMountedOpsCanvas(4);
      act(() => {
        heldGets.shift()!.resolve({
          ...settledSnapAt990,
          generatedAt: `2026-12-29T00:00:1${burst}Z`,
          nodes: settledSnapAt990.nodes.map((n) => ({
            ...n,
            status: burst % 2 === 0 ? "working" : "waiting",
            updatedAt: `2026-12-29T00:00:1${burst}Z`,
          })),
          revision: `rev-r17-mounted-burst-${burst}`,
        });
      });
    }

    // PUT #5 commits promptly after 4 unchanged GETs while preserving task:t_restored!
    await waitFor(() => expect(putBodies.length).toBe(5));
    expect(putBodies[4]!.nodes["task:t1"]?.x).toBe(1005);
    expect(putBodies[4]!.nodes["task:t_restored"]).toMatchObject({
      x: 140,
      y: 90,
    });

    // Queue second edit (x=1020) while PUT #5 is in flight under remaining 12 events (total = 33!)
    emitMountedOpsCanvas(4);
    dragTaskByDx(15, 806); // 1005 -> 1020
    act(() => {
      putResolvers[4]!({ ...putBodies[4]!, updatedAt: "2026-12-29T00:00:20Z" });
    });

    const settledSnapAt1005: OpsCanvasSnapshotResponse = {
      ...settledSnapAt990,
      layout: {
        ...settledSnapAt990.layout,
        nodes: {
          ...settledSnapAt990.layout.nodes,
          "task:t1": { height: 144, width: 300, x: 1005, y: 80 },
        },
      },
    };
    for (let burst = 0; burst < 4; burst += 1) {
      await waitFor(() => expect(heldGets.length).toBeGreaterThanOrEqual(1));
      expect(putBodies.length).toBe(5);
      emitMountedOpsCanvas(2);
      act(() => {
        heldGets.shift()!.resolve({
          ...settledSnapAt1005,
          generatedAt: `2026-12-29T00:00:3${burst}Z`,
          revision: `rev-r17-mounted-edit2-${burst}`,
        });
      });
    }
    expect(mountedBurstCount).toBe(33);
    await waitFor(() => expect(putBodies.length).toBe(6));
    expect(putBodies[5]!.nodes["task:t1"]?.x).toBe(1020);
    expect(putBodies[5]!.nodes["task:t_restored"]).toMatchObject({
      x: 140,
      y: 90,
    });

    // Settle PUT #6 AND its post-write trailing refresh completely BEFORE testing
    // `stream.resync` so there is ZERO overlapping post-write refresh gate ([P3-03])!
    act(() => {
      putResolvers[5]!({ ...putBodies[5]!, updatedAt: "2026-12-29T00:00:40Z" });
    });
    const settledSnapAt1020: OpsCanvasSnapshotResponse = {
      ...settledSnapAt1005,
      layout: {
        ...settledSnapAt1005.layout,
        nodes: {
          ...settledSnapAt1005.layout.nodes,
          "task:t1": { height: 144, width: 300, x: 1020, y: 80 },
        },
      },
    };
    await waitFor(() => expect(heldGets.length).toBeGreaterThanOrEqual(1));
    act(() => {
      heldGets.shift()!.resolve({
        ...settledSnapAt1020,
        revision: "rev-r18-post-put6-settled",
      });
    });
    await waitFor(() => {
      const store = getOpsCanvasTenantSyncStore(queryClient, tenantId);
      expect(
        queryClient.getQueryData<OpsCanvasSnapshotResponse>(key)?.revision,
      ).toBe("rev-r18-post-put6-settled");
      expect(queryClient.isFetching({ exact: true, queryKey: key })).toBe(0);
      expect(store.isQueueBusy()).toBe(false);
      expect(store.hasPendingResync()).toBe(false);
      expect(store.hasPendingNonLayoutRefresh()).toBe(false);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(heldGets.length).toBe(0);

    // [P3-03] Independently prove `stream.resync` is non-bypassable in mounted React view:
    // Reach streak=2 via 3 unchanged `ops-canvas` GETs, then fire `stream.resync` during GET #4 ->
    // GET #4 MUST NOT escape via bounded forward-progress; PUT #7 waits for post-stream.resync GET #5!
    dragTaskByDx(15, 807); // 1020 -> 1035 (PUT #7 starts cleanly)
    await waitFor(() => expect(putBodies.length).toBe(7));
    emitMountedOpsCanvas(1);
    dragTaskByDx(15, 808); // 1035 -> 1050 (queued PUT #8 behind clean `ops-canvas` resync)
    act(() => {
      putResolvers[6]!({ ...putBodies[6]!, updatedAt: "2026-12-29T00:00:42Z" });
    });
    const settledSnapAt1035: OpsCanvasSnapshotResponse = {
      ...settledSnapAt1020,
      layout: {
        ...settledSnapAt1020.layout,
        nodes: {
          ...settledSnapAt1020.layout.nodes,
          "task:t1": { height: 144, width: 300, x: 1035, y: 80 },
        },
      },
    };
    for (let burst = 0; burst < 3; burst += 1) {
      await waitFor(() => expect(heldGets.length).toBeGreaterThanOrEqual(1));
      expect(putBodies.length).toBe(7);
      emitMountedOpsCanvas(1);
      act(() => {
        heldGets.shift()!.resolve({
          ...settledSnapAt1035,
          revision: `rev-r18-pre-stream-resync-${burst}`,
        });
      });
    }
    // Now fire `stream.resync` while 4th GET is in flight -> MUST NOT escape!
    await waitFor(() => expect(heldGets.length).toBeGreaterThanOrEqual(1));
    act(() => {
      runtime.events.emitSignal({
        type: "stream.resync",
      });
      heldGets.shift()!.resolve({
        ...settledSnapAt1035,
        revision: "rev-r18-4th-get-during-stream-resync",
      });
    });
    await waitFor(() => expect(heldGets.length).toBeGreaterThanOrEqual(1));
    expect(putBodies.length).toBe(7);
    // Post-stream.resync GET completes -> PUT #8 commits cleanly!
    act(() => {
      heldGets.shift()!.resolve({
        ...settledSnapAt1035,
        revision: "rev-r18-post-stream-resync-settled",
      });
    });
    await waitFor(() => expect(putBodies.length).toBe(8));
    expect(putBodies[7]!.nodes["task:t1"]?.x).toBe(1050);
    act(() => {
      putResolvers[7]!({ ...putBodies[7]!, updatedAt: "2026-12-29T00:00:45Z" });
    });
    view.unmount();
    queryClient.removeQueries({ exact: true, queryKey: key });

    // Part B: [R12-03] 32 distinct tenants under StrictMode (gcTime: 0):
    // ACK PUT -> in-flight standalone resync GET -> unmount -> query eviction ->
    // HTTP 500 -> MUST clean up 0/32 stores, 0/32 listeners, 0/32 queries, 0/32 mutations!
    const leakQc = new QueryClient({
      defaultOptions: { queries: { gcTime: 0, retry: false } },
    });
    const leakRuntime = createTestTeamHubRuntime();
    const holdResyncTenants = new Set<string>();
    const pendingResyncRejectors: Array<(err: Error) => void> = [];
    const pendingPutResolvers = new Map<
      string,
      (layout: OpsCanvasSnapshotResponse["layout"]) => void
    >();

    leakRuntime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      ({ params }) => {
        const tid = String(params.tenantId);
        if (!holdResyncTenants.has(tid)) return baseSnap;
        return new Promise<OpsCanvasSnapshotResponse>((_resolve, reject) => {
          pendingResyncRejectors.push(reject);
        });
      },
    );
    leakRuntime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/ops-canvas/layout",
      ({ body, params }) => {
        const tid = String(params.tenantId);
        const payload = body as OpsCanvasSnapshotResponse["layout"];
        return new Promise<OpsCanvasSnapshotResponse["layout"]>((resolve) => {
          pendingPutResolvers.set(tid, () =>
            resolve({ ...payload, updatedAt: "2026-12-29T00:05:00Z" }),
          );
        });
      },
    );

    for (let i = 0; i < 32; i += 1) {
      const tid = `r12_03_tenant_${i}`;
      const v = render(
        <StrictMode>
          <QueryClientProvider client={leakQc}>
            <TeamHubRuntimeProvider runtime={leakRuntime}>
              <InterfaceContext.Provider
                value={
                  { simple: true } as unknown as NonNullable<
                    React.ContextType<typeof InterfaceContext>
                  >
                }
              >
                <MemoryRouter initialEntries={[`/t/${tid}/studio#canvas`]}>
                  <Routes>
                    <Route
                      element={
                        <OpsCanvasView
                          StudioApprovalDrawer={StubApprovalDrawer}
                        />
                      }
                      path="/t/:tenantId/studio"
                    />
                  </Routes>
                </MemoryRouter>
              </InterfaceContext.Provider>
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );

      const st = await screen.findByTestId("ops-canvas-stage");
      mockStageRect(st);
      const card = screen.getByTestId("ops-canvas-node-task:t1");
      fireEvent.pointerDown(card, {
        button: 0,
        clientX: 920,
        clientY: 110,
        pointerId: 900 + i,
      });
      fireEvent.pointerMove(st, {
        clientX: 940,
        clientY: 110,
        pointerId: 900 + i,
      });
      fireEvent.pointerUp(st, {
        clientX: 940,
        clientY: 110,
        pointerId: 900 + i,
      });
      await waitFor(() => expect(pendingPutResolvers.has(tid)).toBe(true));

      // Arm layout-critical SSE while PUT is in flight -> ACK PUT -> standalone resync GET starts
      holdResyncTenants.add(tid);
      act(() => {
        leakRuntime.events.emitSignal({
          hint: { id: tid, resource: "ops-canvas", tenant_id: tid },
          type: "resource.invalidated",
        });
      });
      const resyncCountBefore = pendingResyncRejectors.length;
      act(() => {
        pendingPutResolvers.get(tid)!({
          ...baseSnap.layout,
          updatedAt: "2026-12-29T00:05:00Z",
        });
      });
      await waitFor(() =>
        expect(pendingResyncRejectors.length).toBeGreaterThan(
          resyncCountBefore,
        ),
      );

      // Unmount + gcTime:0 evicts query while standalone resync GET is still in flight
      v.unmount();

      // Standalone resync GET fails with HTTP 500 AFTER unmount + eviction!
      while (pendingResyncRejectors.length > 0) {
        pendingResyncRejectors.shift()!(
          new Error(`HTTP 500 standalone resync ${tid}`),
        );
      }
    }

    await new Promise((r) => setTimeout(r, 40));
    expect(leakQc.getQueryCache().getAll().length).toBe(0);
    expect(leakQc.getMutationCache().getAll().length).toBe(0);
    expect(
      (leakQc.getQueryCache() as unknown as { listeners: Set<unknown> })
        .listeners.size,
    ).toBe(0);
    for (let i = 0; i < 32; i += 1) {
      expect(
        peekOpsCanvasTenantSyncStore(leakQc, `r12_03_tenant_${i}`),
      ).toBeUndefined();
    }
  });

  it("[R18 P2-03] useSaveOpsCanvasLayout never attaches a newer store token to an independently constructed stale request body", async () => {
    const tenantId = "t_r18_save_hook_provenance";
    const key = opsCanvasSnapshotQueryKey(tenantId);
    const qc = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const runtime = createTestTeamHubRuntime();
    const sentBodies: Array<Record<string, unknown>> = [];

    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/ops-canvas/layout",
      ({ body }) => {
        sentBodies.push(body as Record<string, unknown>);
        return {
          ...(body as Record<string, unknown>),
          updatedAt: "2026-12-29T16:00:00Z",
        };
      },
    );

    const store = getOpsCanvasTenantSyncStore(qc, tenantId);
    const unsub = store.subscribe(() => {});
    const snap580: OpsCanvasSnapshotResponse = {
      conflicts: [],
      edges: [],
      generatedAt: "2026-12-29T16:00:00Z",
      layout: {
        groups: [
          {
            height: 260,
            id: "grp_z",
            label: "Zone",
            nodeIds: [],
            width: 580,
            x: 40,
            y: 40,
          },
        ],
        nodes: { "task:t1": { height: 144, width: 300, x: 100, y: 80 } },
        updatedAt: "2026-12-29T16:00:00Z",
        version: 1,
        viewMode: "topology",
        viewport: { x: 0, y: 0, zoom: 1 },
      },
      nodes: [
        {
          blockedBy: [],
          id: "task:t1",
          kind: "task",
          status: "working",
          summary: "Task 1",
          taskId: "t1",
          title: "Task 1",
          triggers: [],
          updatedAt: "2026-12-29T16:00:00Z",
        },
      ],
      queueRules: [],
      revision: "rev-hook-580",
      zones: [],
    };
    const hexTok = (n: number) => n.toString(16).padStart(64, "0");
    const tokLatest580 = hexTok(0x580);
    const tokExplicitCaller = hexTok(0xe001);
    const tokNewerRemote = hexTok(0x7001);
    const tokOlderPutAck = hexTok(0x4001);
    const tok = store.beginAuthoritativeSnapshotFetch();
    const norm = store.ingestAuthoritativeSnapshot(snap580, tok, {
      concurrencyToken: tokLatest580,
    });
    store.endAuthoritativeSnapshotFetch(tok.fetchEpoch);
    qc.setQueryData(key, norm);

    let triggerSave!: (
      vars: Parameters<
        ReturnType<typeof useSaveOpsCanvasLayout>["mutateAsync"]
      >[0],
    ) => Promise<unknown>;

    function HookHarness() {
      const mutation = useSaveOpsCanvasLayout(tenantId);
      triggerSave = mutation.mutateAsync;
      return null;
    }

    const view = render(
      <QueryClientProvider client={qc}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <HookHarness />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // 1. Plain independently constructed stale layout body (width 440) MUST NOT
    //    hijack the store's newer token tokLatest580!
    await act(async () => {
      await triggerSave({
        groups: [
          {
            height: 260,
            id: "grp_z",
            label: "Zone",
            nodeIds: [],
            width: 440,
            x: 40,
            y: 40,
          },
        ],
        nodes: { "task:t1": { height: 144, width: 300, x: 100, y: 80 } },
        version: 1,
        viewMode: "topology",
      });
    });
    expect(sentBodies.length).toBe(1);
    expect(sentBodies[0]!.expectedConcurrencyToken).toBeUndefined();

    // 2. Explicit valid 64-hex expectedConcurrencyToken IS forwarded cleanly!
    await act(async () => {
      await triggerSave({
        expectedConcurrencyToken: tokExplicitCaller,
        layout: {
          groups: [],
          nodes: { "task:t1": { height: 144, width: 300, x: 200, y: 80 } },
          version: 1,
          viewMode: "topology",
        },
      });
    });
    expect(sentBodies.length).toBe(2);
    expect(sentBodies[1]!.expectedConcurrencyToken).toBe(tokExplicitCaller);

    // 3. [R19 P2-5] Unresolved / normalized / stale sourceSnapshot MUST reject
    //    with OPS_CANVAS_PRECONDITION_UNRESOLVED instead of silently sending an
    //    unconditional PUT!
    let unresolvedErr: unknown = null;
    await act(async () => {
      try {
        await triggerSave({
          layout: {
            groups: [],
            nodes: { "task:t1": { height: 144, width: 300, x: 210, y: 80 } },
            version: 1,
            viewMode: "topology",
          },
          sourceSnapshot: { ...norm }, // detached normalized clone -> unresolved!
        });
      } catch (err) {
        unresolvedErr = err;
      }
    });
    expect(sentBodies.length).toBe(2); // 0 unconditional PUTs!
    expect((unresolvedErr as { code?: string })?.code).toBe(
      "OPS_CANVAS_PRECONDITION_UNRESOLVED",
    );

    // 4. [R19 P2-5] When PUT ACK retains a newer cached layout (arrived while
    //    PUT was in flight), MUST NOT overwrite the newer layout's ETag with
    //    the older PUT's ETag!
    let resolveDelayedPut!: (res: {
      data: OpsCanvasSnapshotResponse["layout"];
      headers?: Record<string, string>;
    }) => void;
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/ops-canvas/layout",
      ({ body }) => {
        sentBodies.push(body as Record<string, unknown>);
        return new Promise((resolve) => {
          resolveDelayedPut = (res) =>
            resolve(
              new Response(JSON.stringify(res.data), {
                headers: {
                  "Content-Type": "application/json",
                  ...(res.headers ?? {}),
                },
                status: 200,
              }),
            );
        });
      },
    );
    const tFresh = store.beginAuthoritativeSnapshotFetch();
    const freshSnap = store.ingestAuthoritativeSnapshot(snap580, tFresh, {
      concurrencyToken: tokLatest580,
    });
    store.endAuthoritativeSnapshotFetch(tFresh.fetchEpoch);
    qc.setQueryData(key, freshSnap);

    let pendingPromise!: Promise<unknown>;
    act(() => {
      pendingPromise = triggerSave({
        layout: {
          groups: [],
          nodes: { "task:t1": { height: 144, width: 300, x: 250, y: 80 } },
          version: 1,
          viewMode: "topology",
        },
        sourceSnapshot: qc.getQueryData<OpsCanvasSnapshotResponse>(key)!,
      });
    });
    await waitFor(() => expect(sentBodies.length).toBe(3));
    expect(sentBodies[2]!.expectedConcurrencyToken).toBe(tokLatest580);

    // Newer remote snapshot (width 700 + tokNewerRemote) arrives while PUT #3 is in flight!
    const tNewer = store.beginAuthoritativeSnapshotFetch();
    const newerSnap = store.ingestAuthoritativeSnapshot(
      {
        ...snap580,
        layout: {
          ...snap580.layout,
          groups: [{ ...snap580.layout.groups[0]!, width: 700 }],
        },
        revision: "rev-hook-newer-700",
      },
      tNewer,
      { concurrencyToken: tokNewerRemote },
    );
    store.endAuthoritativeSnapshotFetch(tNewer.fetchEpoch);
    qc.setQueryData(key, newerSnap);

    await act(async () => {
      resolveDelayedPut({
        data: {
          ...(sentBodies[2]! as unknown as OpsCanvasSnapshotResponse["layout"]),
          updatedAt: "2026-12-29T17:05:00Z",
        },
        headers: { ETag: `"${tokOlderPutAck}"` },
      });
      await pendingPromise;
    });
    expect(
      qc.getQueryData<OpsCanvasSnapshotResponse>(key)?.layout.groups[0]?.width,
    ).toBe(700);
    expect(store.getLastAcceptedConcurrencyToken()).toBe(tokNewerRemote);

    // 5. [R20 P2-05] Dual-input (expectedConcurrencyToken + sourceSnapshot) MUST
    //    validate live sourceSnapshot identity, reject mismatch/staleness, and
    //    include knownNodeIds/knownGroupIds when valid!
    const liveNewerSnap = qc.getQueryData<OpsCanvasSnapshotResponse>(key)!;
    let dualMismatchErr: unknown = null;
    await act(async () => {
      try {
        await triggerSave({
          expectedConcurrencyToken: tokExplicitCaller, // disagrees with tokNewerRemote!
          layout: {
            groups: [],
            nodes: { "task:t1": { height: 144, width: 300, x: 260, y: 80 } },
            version: 1,
            viewMode: "topology",
          },
          sourceSnapshot: liveNewerSnap,
        });
      } catch (err) {
        dualMismatchErr = err;
      }
    });
    expect(sentBodies.length).toBe(3);
    expect((dualMismatchErr as { code?: string })?.code).toBe(
      "OPS_CANVAS_PRECONDITION_UNRESOLVED",
    );

    // Valid matching dual-input succeeds and extracts knownNodeIds & knownGroupIds!
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/ops-canvas/layout",
      ({ body }) => {
        sentBodies.push(body as Record<string, unknown>);
        return new Response(
          JSON.stringify({
            ...(body as Record<string, unknown>),
            updatedAt: "2026-12-29T18:07:00Z",
          }),
          {
            headers: {
              "Content-Type": "application/json",
              ETag: `"${hexTok(0x7002)}"`,
            },
            status: 200,
          },
        );
      },
    );
    await act(async () => {
      await triggerSave({
        expectedConcurrencyToken: tokNewerRemote,
        layout: {
          groups: [],
          nodes: { "task:t1": { height: 144, width: 300, x: 270, y: 80 } },
          version: 1,
          viewMode: "topology",
        },
        sourceSnapshot: liveNewerSnap,
      });
    });
    expect(sentBodies.length).toBe(4);
    expect(sentBodies[3]!.expectedConcurrencyToken).toBe(tokNewerRemote);
    expect(sentBodies[3]!.knownNodeIds).toEqual(["task:t1"]);
    expect(sentBodies[3]!.knownGroupIds).toEqual(["grp_z"]);

    // 6. [R20 P2-05] Store evicted -> external setQueryData(B) replaces A ->
    //    useSaveOpsCanvasLayout({ layout, sourceSnapshot: A }) MUST reject even
    //    when A was tokenized or tokenless!
    const snapA = qc.getQueryData<OpsCanvasSnapshotResponse>(key)!;
    unsub();
    await new Promise((r) => setTimeout(r, 15));
    expect(peekOpsCanvasTenantSyncStore(qc, tenantId)).toBeUndefined();
    // External setQueryData(B) replaces A while no store is attached!
    qc.setQueryData(key, { ...snapA, revision: "rev-external-b-after-evict" });
    let staleAfterEvictErr: unknown = null;
    await act(async () => {
      try {
        await triggerSave({
          layout: {
            groups: [],
            nodes: { "task:t1": { height: 144, width: 300, x: 280, y: 80 } },
            version: 1,
            viewMode: "topology",
          },
          sourceSnapshot: snapA,
        });
      } catch (err) {
        staleAfterEvictErr = err;
      }
    });
    expect(sentBodies.length).toBe(4);
    expect((staleAfterEvictErr as { code?: string })?.code).toBe(
      "OPS_CANVAS_PRECONDITION_UNRESOLVED",
    );

    // 7. [R20 P2-04] useSaveOpsCanvasLayout starting from confirmed tokenless ->
    //    PUT returns first strong ETag while newer layout retained ->
    //    MUST record everTokenized so subsequent sourceSnapshot tokenless save rejects!
    const tlTenant = "t_r20_p204_hook_first_strong";
    const tlKey = opsCanvasSnapshotQueryKey(tlTenant);
    const tlStore = getOpsCanvasTenantSyncStore(qc, tlTenant);
    const tlUnsub = tlStore.subscribe(() => {});
    const tlT0 = tlStore.beginAuthoritativeSnapshotFetch();
    const tlNorm0 = tlStore.ingestAuthoritativeSnapshot(snap580, tlT0, {
      etagState: { kind: "absent" },
    });
    tlStore.endAuthoritativeSnapshotFetch(tlT0.fetchEpoch);
    qc.setQueryData(tlKey, tlNorm0);

    let triggerTlSave!: (
      vars: Parameters<
        ReturnType<typeof useSaveOpsCanvasLayout>["mutateAsync"]
      >[0],
    ) => Promise<unknown>;
    function TlHarness() {
      const mutation = useSaveOpsCanvasLayout(tlTenant);
      triggerTlSave = mutation.mutateAsync;
      return null;
    }
    const tlView = render(
      <QueryClientProvider client={qc}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <TlHarness />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    let resolveTlPut!: () => void;
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/ops-canvas/layout",
      ({ body }) => {
        sentBodies.push(body as Record<string, unknown>);
        return new Promise((resolve) => {
          resolveTlPut = () =>
            resolve(
              new Response(
                JSON.stringify({
                  ...(body as Record<string, unknown>),
                  updatedAt: "2026-12-29T18:08:00Z",
                }),
                {
                  headers: {
                    "Content-Type": "application/json",
                    ETag: `"${hexTok(0x9001)}"`,
                  },
                  status: 200,
                },
              ),
            );
        });
      },
    );
    let tlPromise!: Promise<unknown>;
    act(() => {
      tlPromise = triggerTlSave({
        layout: {
          groups: [],
          nodes: { "task:t1": { height: 144, width: 300, x: 290, y: 80 } },
          version: 1,
          viewMode: "topology",
        },
        sourceSnapshot: qc.getQueryData<OpsCanvasSnapshotResponse>(tlKey)!,
      });
    });
    await waitFor(() => expect(sentBodies.length).toBe(5));
    // Newer layout arrives in cache while PUT #5 is in flight (still tokenless!)
    const tlT1 = tlStore.beginAuthoritativeSnapshotFetch();
    const tlNewer = tlStore.ingestAuthoritativeSnapshot(
      {
        ...snap580,
        layout: {
          ...snap580.layout,
          groups: [{ ...snap580.layout.groups[0]!, width: 760 }],
        },
        revision: "rev-tl-newer-760",
      },
      tlT1,
      { etagState: { kind: "absent" } },
    );
    tlStore.endAuthoritativeSnapshotFetch(tlT1.fetchEpoch);
    qc.setQueryData(tlKey, tlNewer);

    // PUT #5 ACKs with first strong ETag while retained newer 760 layout is kept!
    await act(async () => {
      resolveTlPut();
      await tlPromise;
    });
    // Now a subsequent sourceSnapshot save against tlNewer MUST reject (tokenless invalidated!)
    let tlPostStrongErr: unknown = null;
    await act(async () => {
      try {
        await triggerTlSave({
          layout: {
            groups: [],
            nodes: { "task:t1": { height: 144, width: 300, x: 295, y: 80 } },
            version: 1,
            viewMode: "topology",
          },
          sourceSnapshot: qc.getQueryData<OpsCanvasSnapshotResponse>(tlKey)!,
        });
      } catch (err) {
        tlPostStrongErr = err;
      }
    });
    expect(sentBodies.length).toBe(5); // 0 unconditional PUT!
    expect((tlPostStrongErr as { code?: string })?.code).toBe(
      "OPS_CANVAS_PRECONDITION_UNRESOLVED",
    );

    tlView.unmount();
    tlUnsub();

    // 9. [R21 P2-4] Superseded PUT A returning first strong ETag (after PUT B
    //    bounced on local dual-input validation) MUST permanently record strong
    //    token capability, AND separate QueryClients sharing a tenantId MUST
    //    have independent write sequences!
    const supTenant = "tenant_r21_p24_superseded_and_scoped";
    const supKey = opsCanvasSnapshotQueryKey(supTenant);
    const qcA = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const qcB = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const storeA = getOpsCanvasTenantSyncStore(qcA, supTenant);
    const storeB = getOpsCanvasTenantSyncStore(qcB, supTenant);
    const unsubA = storeA.subscribe(() => {});
    const unsubB = storeB.subscribe(() => {});

    const supT0A = storeA.beginAuthoritativeSnapshotFetch();
    const supBaseA = storeA.ingestAuthoritativeSnapshot(
      { ...snap580, revision: "rev-r21-p24-a0" },
      supT0A,
      { etagState: { kind: "absent" } },
    );
    storeA.endAuthoritativeSnapshotFetch(supT0A.fetchEpoch);
    qcA.setQueryData(supKey, supBaseA);

    const supT0B = storeB.beginAuthoritativeSnapshotFetch();
    const supBaseB = storeB.ingestAuthoritativeSnapshot(
      { ...snap580, revision: "rev-r21-p24-b0" },
      supT0B,
      { etagState: { kind: "absent" } },
    );
    storeB.endAuthoritativeSnapshotFetch(supT0B.fetchEpoch);
    qcB.setQueryData(supKey, supBaseB);

    const tokSupStrong = "c".repeat(64);
    const resolveSupPutA: { current: (() => void) | null } = { current: null };
    const resolveSupPutBClient: { current: (() => void) | null } = {
      current: null,
    };
    let allowClientBPut = false;
    let supPutCount = 0;
    const supRuntime = createTestTeamHubRuntime();
    supRuntime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/ops-canvas/layout",
      ({ body }) => {
        supPutCount += 1;
        const callIndex = supPutCount;
        const layout = body as Record<string, unknown>;
        // [R23 N2 & R24 P3-2] Permit call #2 ONLY during the explicit Client B
        // phase (verifying x === 555); immediately fail on any unexpected PUT
        // during negative-assertion phases or any index > 2!
        if (callIndex > 2) {
          throw new Error(`Unexpected PUT call #${callIndex} in N2 test`);
        }
        if (callIndex === 2) {
          const t1X = (
            layout.nodes as Record<string, { x?: number }> | undefined
          )?.["task:t1"]?.x;
          if (!allowClientBPut || t1X !== 555) {
            throw new Error(
              `Unexpected PUT call #2 outside Client B phase (allow=${String(allowClientBPut)}, x=${String(t1X)})`,
            );
          }
        }
        return new Promise((resolve) => {
          const finish = () =>
            resolve(
              new Response(
                JSON.stringify({
                  ...layout,
                  updatedAt: "2026-12-29T19:10:00Z",
                }),
                {
                  headers: {
                    "Content-Type": "application/json",
                    ...(callIndex === 1 ? { ETag: `"${tokSupStrong}"` } : {}),
                  },
                  status: 200,
                },
              ),
            );
          if (callIndex === 1) {
            resolveSupPutA.current = finish;
          } else {
            resolveSupPutBClient.current = finish;
          }
        });
      },
    );

    type SaveVars = Parameters<
      ReturnType<typeof useSaveOpsCanvasLayout>["mutateAsync"]
    >[0];
    let triggerSaveA!: (vars: SaveVars) => Promise<unknown>;
    let triggerSaveB!: (vars: SaveVars) => Promise<unknown>;
    function SupHarnessA() {
      const m = useSaveOpsCanvasLayout(supTenant);
      triggerSaveA = (vars) => m.mutateAsync(vars);
      return null;
    }
    function SupHarnessB() {
      const m = useSaveOpsCanvasLayout(supTenant);
      triggerSaveB = (vars) => m.mutateAsync(vars);
      return null;
    }

    const viewA = render(
      <QueryClientProvider client={qcA}>
        <TeamHubRuntimeProvider runtime={supRuntime}>
          <SupHarnessA />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    const viewB = render(
      <QueryClientProvider client={qcB}>
        <TeamHubRuntimeProvider runtime={supRuntime}>
          <SupHarnessB />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    try {
      // (a) Start PUT A on qcA (tokenless)
      let putAPromise!: Promise<unknown>;
      act(() => {
        putAPromise = triggerSaveA({
          layout: {
            groups: [],
            nodes: { "task:t1": { height: 144, width: 300, x: 401, y: 80 } },
            version: 1,
            viewMode: "topology",
          },
          sourceSnapshot: qcA.getQueryData<OpsCanvasSnapshotResponse>(supKey)!,
        });
      });
      await waitFor(() => expect(supPutCount).toBe(1));

      // (b) Trigger PUT B on qcA that increments qcA's sequence then fails local dual-input validation!
      let putBErr: unknown = null;
      await act(async () => {
        try {
          await triggerSaveA({
            expectedConcurrencyToken: "d".repeat(64),
            layout: {
              groups: [],
              nodes: { "task:t1": { height: 144, width: 300, x: 402, y: 80 } },
              version: 1,
              viewMode: "topology",
            },
            sourceSnapshot:
              qcA.getQueryData<OpsCanvasSnapshotResponse>(supKey)!,
          });
        } catch (err) {
          putBErr = err;
        }
      });
      expect((putBErr as { code?: string })?.code).toBe(
        "OPS_CANVAS_PRECONDITION_UNRESOLVED",
      );

      // (c) Now superseded PUT A returns the first strong ETag!
      await act(async () => {
        const doneA = resolveSupPutA.current;
        resolveSupPutA.current = null;
        doneA?.();
        await putAPromise;
      });

      // Subsequent missing-ETag GET on qcA MUST NOT downgrade back to "tokenless"!
      const supT1A = storeA.beginAuthoritativeSnapshotFetch();
      const supMissingA = storeA.ingestAuthoritativeSnapshot(
        { ...snap580, revision: "rev-r21-p24-a1-missing-etag" },
        supT1A,
        { etagState: { kind: "absent" } },
      );
      storeA.endAuthoritativeSnapshotFetch(supT1A.fetchEpoch);
      qcA.setQueryData(supKey, supMissingA);

      let afterSupersededErr: unknown = null;
      await act(async () => {
        try {
          await triggerSaveA({
            layout: {
              groups: [],
              nodes: { "task:t1": { height: 144, width: 300, x: 403, y: 80 } },
              version: 1,
              viewMode: "topology",
            },
            sourceSnapshot:
              qcA.getQueryData<OpsCanvasSnapshotResponse>(supKey)!,
          });
        } catch (err) {
          afterSupersededErr = err;
        }
      });
      expect(supPutCount).toBe(1); // 0 unconditional PUT after superseded strong ETag!
      expect((afterSupersededErr as { code?: string })?.code).toBe(
        "OPS_CANVAS_PRECONDITION_UNRESOLVED",
      );

      // (d) [R22 P3-2 & P3-3 + R23 N2 + R24 P3-2] Hold Client B's PUT in flight
      //     WHILE advancing Client A's sequence on the SAME tenantId, permitting
      //     the deferred 2nd PUT strictly in this Client B phase!
      allowClientBPut = true;
      let putBClientPromise!: Promise<unknown>;
      act(() => {
        putBClientPromise = triggerSaveB({
          layout: {
            groups: [],
            nodes: { "task:t1": { height: 144, width: 300, x: 555, y: 80 } },
            version: 1,
            viewMode: "topology",
          },
          sourceSnapshot: qcB.getQueryData<OpsCanvasSnapshotResponse>(supKey)!,
        });
      });
      await waitFor(() => expect(supPutCount).toBe(2));
      expect(getActiveLayoutWriteSeqTenantCount(qcB)).toBe(1);

      let putAClientErr: unknown = null;
      await act(async () => {
        try {
          await triggerSaveA({
            expectedConcurrencyToken: "e".repeat(64),
            layout: {
              groups: [],
              nodes: { "task:t1": { height: 144, width: 300, x: 404, y: 80 } },
              version: 1,
              viewMode: "topology",
            },
            sourceSnapshot:
              qcA.getQueryData<OpsCanvasSnapshotResponse>(supKey)!,
          });
        } catch (err) {
          putAClientErr = err;
        }
      });
      expect((putAClientErr as { code?: string })?.code).toBe(
        "OPS_CANVAS_PRECONDITION_UNRESOLVED",
      );
      expect(supPutCount).toBe(2);
      expect(getActiveLayoutWriteSeqTenantCount(qcB)).toBe(1);

      await act(async () => {
        const doneB = resolveSupPutBClient.current;
        resolveSupPutBClient.current = null;
        doneB?.();
        await putBClientPromise;
      });
      expect(
        qcB.getQueryData<OpsCanvasSnapshotResponse>(supKey)?.layout.nodes[
          "task:t1"
        ]?.x,
      ).toBe(555);
      expect(getActiveLayoutWriteSeqTenantCount(qcA)).toBe(0);
      expect(getActiveLayoutWriteSeqTenantCount(qcB)).toBe(0);
    } finally {
      resolveSupPutA.current?.();
      resolveSupPutBClient.current?.();
      viewB.unmount();
      viewA.unmount();
      unsubB();
      unsubA();
      view.unmount();
    }
  });

  it("[R23 F5] useSaveOpsCanvasLayout delayed ACK does not bind token provenance onto externally replaced topology with equal layout", async () => {
    const tenantId = "t_r23_f5_hook_equal_layout_replaced_topo";
    const key = opsCanvasSnapshotQueryKey(tenantId);
    const qc = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const runtime = createTestTeamHubRuntime();
    const hexTok = (n: number) => n.toString(16).padStart(64, "0");
    const tokA0 = hexTok(0xf501);
    const tokAAck = hexTok(0xf502);
    const tokFresh = hexTok(0xf503);

    const snapA: OpsCanvasSnapshotResponse = {
      conflicts: [],
      edges: [],
      generatedAt: "2026-12-29T19:50:00Z",
      handoffWires: [],
      layout: {
        groups: [
          {
            height: 260,
            id: "grp_z",
            label: "Zone",
            nodeIds: [],
            width: 440,
            x: 40,
            y: 40,
          },
        ],
        nodes: { "task:t1": { height: 144, width: 300, x: 100, y: 80 } },
        updatedAt: "2026-12-29T19:50:00Z",
        version: 1,
        viewMode: "topology",
        viewport: { x: 0, y: 0, zoom: 1 },
      },
      nodes: [
        {
          blockedBy: [],
          id: "task:t1",
          kind: "task",
          status: "working",
          summary: "",
          taskId: "t1",
          title: "Task 1",
          triggers: [],
          updatedAt: "2026-12-29T19:50:00Z",
        },
      ],
      queueRules: [],
      revision: "rev-r23-f5-a0",
      zones: [],
    };
    const snapBExternalTopo: OpsCanvasSnapshotResponse = {
      ...snapA,
      // Identical layout, DIFFERENT node topology!
      nodes: [
        ...snapA.nodes,
        {
          blockedBy: [],
          id: "task:t_ext_f5",
          kind: "task",
          status: "working",
          summary: "",
          taskId: "t_ext_f5",
          title: "External Node F5",
          triggers: [],
          updatedAt: "2026-12-29T19:50:05Z",
        },
      ],
      revision: "rev-r23-f5-ext-b",
    };

    const store = getOpsCanvasTenantSyncStore(qc, tenantId);
    const unsub = store.subscribe(() => {});
    const t0 = store.beginAuthoritativeSnapshotFetch();
    const normA = store.ingestAuthoritativeSnapshot(snapA, t0, {
      concurrencyToken: tokA0,
    });
    store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
    qc.setQueryData(key, normA);

    let getCalls = 0;
    const sentBodies: Array<Record<string, unknown>> = [];
    const resolveHookPut: { current: (() => void) | null } = { current: null };
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () => {
        getCalls += 1;
        return new Response(
          JSON.stringify({
            ...snapBExternalTopo,
            layout: {
              ...snapBExternalTopo.layout,
              nodes: { "task:t1": { height: 144, width: 300, x: 240, y: 80 } },
              updatedAt: "2026-12-29T19:50:10Z",
            },
            revision: "rev-r23-f5-fresh-get",
          }),
          {
            headers: {
              "Content-Type": "application/json",
              ETag: `"${tokFresh}"`,
            },
            status: 200,
          },
        );
      },
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/ops-canvas/layout",
      ({ body }) => {
        const rec = body as Record<string, unknown>;
        sentBodies.push(rec);
        if (sentBodies.length === 1) {
          return new Promise((resolve) => {
            resolveHookPut.current = () =>
              resolve(
                new Response(
                  JSON.stringify({
                    ...rec,
                    updatedAt: "2026-12-29T19:50:10Z",
                  }),
                  {
                    headers: {
                      "Content-Type": "application/json",
                      ETag: `"${tokAAck}"`,
                    },
                    status: 200,
                  },
                ),
              );
          });
        }
        return new Response(
          JSON.stringify({
            ...rec,
            updatedAt: "2026-12-29T19:50:20Z",
          }),
          {
            headers: {
              "Content-Type": "application/json",
              ETag: `"${hexTok(0xf509)}"`,
            },
            status: 200,
          },
        );
      },
    );

    let triggerSave!: (
      vars: Parameters<
        ReturnType<typeof useSaveOpsCanvasLayout>["mutateAsync"]
      >[0],
    ) => Promise<unknown>;
    function F5Harness() {
      const m = useSaveOpsCanvasLayout(tenantId);
      triggerSave = (vars) => m.mutateAsync(vars);
      return null;
    }
    const view = render(
      <QueryClientProvider client={qc}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <F5Harness />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    try {
      let hookPutPromise!: Promise<unknown>;
      act(() => {
        hookPutPromise = triggerSave({
          layout: {
            groups: snapA.layout.groups,
            nodes: { "task:t1": { height: 144, width: 300, x: 240, y: 80 } },
            version: 1,
            viewMode: "topology",
          },
          sourceSnapshot: qc.getQueryData<OpsCanvasSnapshotResponse>(key)!,
        });
      });
      await waitFor(() => expect(sentBodies.length).toBe(1));

      // Externally replace Query cache with B (equal layout, changed node topology!)
      act(() => {
        qc.setQueryData(key, snapBExternalTopo);
      });

      // Delayed strong ACK of hook PUT resolves -> MUST NOT bind tokAAck onto B!
      await act(async () => {
        const done = resolveHookPut.current;
        resolveHookPut.current = null;
        done?.();
        await hookPutPromise;
      });
      expect(
        readQuerySnapshotTokenProvenance(qc, tenantId).provenance,
      ).toBeNull();
      expect(store.getLastAcceptedConcurrencyToken()).toBeNull();

      // Subsequent store edit MUST trigger guarded GET and send tokFresh (NOT tokAAck)!
      store.recordNodePos("task:t1", 310, 80);
      store.scheduleLayoutPut({
        client: runtime.client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: () => {},
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });
      await waitFor(() => expect(sentBodies.length).toBe(2));
      expect(getCalls).toBe(1);
      expect(sentBodies[1]!.expectedConcurrencyToken).toBe(tokFresh);
      expect(sentBodies[1]!.expectedConcurrencyToken).not.toBe(tokAAck);
    } finally {
      resolveHookPut.current?.();
      view.unmount();
      unsub();
    }
  });

  it("[R23 F8] remounted OpsCanvasView receives latched layout conflict when unmounted view A settles its in-flight PUT", async () => {
    mockMatchMedia(true);
    const tenantId = "t_r23_f8_react_remount";
    const key = opsCanvasSnapshotQueryKey(tenantId);
    const qc = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const runtime = createTestTeamHubRuntime();
    const hexTok = (n: number) => n.toString(16).padStart(64, "0");
    const tok0 = hexTok(0xf801);
    const tokVisDel = hexTok(0xf802);
    const tokAckA = hexTok(0xf803);

    const baseSnap = makePerfSnapshot({
      layout: {
        groups: [
          {
            height: 260,
            id: "grp_f8_target",
            label: "Group A",
            nodeIds: [],
            width: 440,
            x: 40,
            y: 40,
          },
        ],
        nodes: {
          "agent:a1": { height: 144, width: 300, x: 420, y: 80 },
          "room:r1": { height: 144, width: 300, x: 80, y: 80 },
          "room:r2": { height: 144, width: 300, x: 760, y: 80 },
          "task:t1": { height: 144, width: 300, x: 420, y: 280 },
        },
        updatedAt: "2026-12-29T19:55:00Z",
        version: 1,
        viewMode: "topology",
        viewport: { x: 0, y: 0, zoom: 1 },
      },
      revision: "rev-r23-f8-base",
    });

    const resolvePutA: { current: (() => void) | null } = { current: null };
    let putCount = 0;
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () =>
        new Response(JSON.stringify(baseSnap), {
          headers: {
            "Content-Type": "application/json",
            ETag: `"${tok0}"`,
          },
          status: 200,
        }),
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/ops-canvas/layout",
      ({ body }) => {
        putCount += 1;
        const rec = body as Record<string, unknown>;
        if (putCount === 1) {
          return new Promise((resolve) => {
            resolvePutA.current = () =>
              resolve(
                new Response(
                  JSON.stringify({
                    ...rec,
                    updatedAt: "2026-12-29T19:55:10Z",
                  }),
                  {
                    headers: {
                      "Content-Type": "application/json",
                      ETag: `"${tokAckA}"`,
                    },
                    status: 200,
                  },
                ),
              );
          });
        }
        return new Response(
          JSON.stringify({
            ...rec,
            updatedAt: "2026-12-29T19:55:20Z",
          }),
          {
            headers: {
              "Content-Type": "application/json",
              ETag: `"${hexTok(0xf809)}"`,
            },
            status: 200,
          },
        );
      },
    );

    const mountView = () =>
      render(
        <QueryClientProvider client={qc}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <InterfaceContext.Provider
              value={
                { simple: false } as unknown as NonNullable<
                  React.ContextType<typeof InterfaceContext>
                >
              }
            >
              <MemoryRouter initialEntries={[`/tenants/${tenantId}/studio`]}>
                <Routes>
                  <Route
                    element={
                      <OpsCanvasView
                        StudioApprovalDrawer={StubApprovalDrawer}
                      />
                    }
                    path="/tenants/:tenantId/studio"
                  />
                </Routes>
              </MemoryRouter>
            </InterfaceContext.Provider>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

    const viewA = mountView();
    let viewC: ReturnType<typeof mountView> | null = null;
    try {
      await waitFor(() =>
        expect(qc.getQueryData<OpsCanvasSnapshotResponse>(key)).toBeDefined(),
      );
      const store = getOpsCanvasTenantSyncStore(qc, tenantId);

      // View A starts a rename PUT via the mounted view's persistLayout callback!
      store.recordGroupLabel("grp_f8_target", "Renamed By View A");
      const hudButton = await screen.findByTestId("ops-canvas-auto-arrange");
      fireEvent.click(hudButton);
      await waitFor(() => expect(putCount).toBe(1));

      // Unmount View A while PUT A is STILL in flight (`mountedRef` becomes false!)
      viewA.unmount();

      // Mount replacement View C on the exact same QueryClient & tenantId!
      viewC = mountView();
      await waitFor(() =>
        expect(viewC!.queryByTestId("ops-canvas-error-banner")).toBeNull(),
      );

      // Authoritative visibility GET removes grp_f8_target while PUT A is in flight -> latches conflict!
      act(() => {
        const tVis = store.beginAuthoritativeSnapshotFetch();
        const snapVis = store.ingestAuthoritativeSnapshot(
          {
            ...baseSnap,
            layout: { ...baseSnap.layout, groups: [] },
            revision: "rev-r23-f8-vis-del",
          },
          tVis,
          { concurrencyToken: tokVisDel },
        );
        store.endAuthoritativeSnapshotFetch(tVis.fetchEpoch);
        qc.setQueryData(key, snapVis);
      });

      // Resolve View A's delayed 200 ACK -> replacement View C MUST visibly render the error alert!
      await act(async () => {
        const done = resolvePutA.current;
        resolvePutA.current = null;
        done?.();
      });
      await waitFor(() => {
        const banner = viewC!.getByTestId("ops-canvas-error-banner");
        expect(banner.getAttribute("role")).toBe("alert");
      });
    } finally {
      resolvePutA.current?.();
      viewA.unmount();
      viewC?.unmount();
    }
    await waitFor(() =>
      expect(peekOpsCanvasTenantSyncStore(qc, tenantId)).toBeUndefined(),
    );
  });

  it("[R24 P2-3] useSaveOpsCanvasLayout preserves chained token provenance across 3 consecutive snapshot-bound saves with a subscribed tenant store", async () => {
    const tenantId = "t_r24_p23_three_consecutive_hook_saves";
    const key = opsCanvasSnapshotQueryKey(tenantId);
    const qc = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const runtime = createTestTeamHubRuntime();
    const hexTok = (n: number) => n.toString(16).padStart(64, "0");
    const tok0 = hexTok(0x2430);
    const tok1 = hexTok(0x2431);
    const tok2 = hexTok(0x2432);
    const tok3 = hexTok(0x2433);
    const responseTokens = [tok1, tok2, tok3];

    const snap0: OpsCanvasSnapshotResponse = {
      conflicts: [],
      edges: [],
      generatedAt: "2026-12-29T21:15:00Z",
      handoffWires: [],
      layout: {
        groups: [],
        nodes: { "task:t1": { height: 144, width: 300, x: 100, y: 80 } },
        updatedAt: "2026-12-29T21:15:00Z",
        version: 1,
        viewMode: "topology",
        viewport: { x: 0, y: 0, zoom: 1 },
      },
      nodes: [
        {
          blockedBy: [],
          id: "task:t1",
          kind: "task",
          status: "working",
          summary: "",
          taskId: "t1",
          title: "Task 1",
          triggers: [],
          updatedAt: "2026-12-29T21:15:00Z",
        },
      ],
      queueRules: [],
      revision: "rev-r24-p23-0",
      zones: [],
    };

    const store = getOpsCanvasTenantSyncStore(qc, tenantId);
    const unsub = store.subscribe(() => {});
    const t0 = store.beginAuthoritativeSnapshotFetch();
    const norm0 = store.ingestAuthoritativeSnapshot(snap0, t0, {
      concurrencyToken: tok0,
    });
    store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
    qc.setQueryData(key, norm0);

    const sentTokens: Array<unknown> = [];
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/ops-canvas/layout",
      ({ body }) => {
        const rec = body as Record<string, unknown>;
        const idx = sentTokens.length;
        sentTokens.push(rec.expectedConcurrencyToken);
        return new Response(
          JSON.stringify({
            ...rec,
            updatedAt: `2026-12-29T21:15:0${idx + 1}Z`,
          }),
          {
            headers: {
              "Content-Type": "application/json",
              ETag: `"${responseTokens[idx]!}"`,
            },
            status: 200,
          },
        );
      },
    );

    let triggerSave!: (
      vars: Parameters<
        ReturnType<typeof useSaveOpsCanvasLayout>["mutateAsync"]
      >[0],
    ) => Promise<unknown>;
    function ConsecutiveHarness() {
      const m = useSaveOpsCanvasLayout(tenantId);
      triggerSave = (vars) => m.mutateAsync(vars);
      return null;
    }
    const view = render(
      <QueryClientProvider client={qc}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <ConsecutiveHarness />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    try {
      for (const nextX of [150, 220, 290]) {
        const liveSnap = qc.getQueryData<OpsCanvasSnapshotResponse>(key)!;
        await act(async () => {
          await triggerSave({
            layout: {
              groups: [],
              nodes: {
                "task:t1": { height: 144, width: 300, x: nextX, y: 80 },
              },
              version: 1,
              viewMode: "topology",
            },
            sourceSnapshot: liveSnap,
          });
        });
      }

      expect(sentTokens).toEqual([tok0, tok1, tok2]);
      expect(readQuerySnapshotTokenProvenance(qc, tenantId).provenance).toEqual(
        {
          kind: "tokenized",
          token: tok3,
        },
      );
      expect(store.getLastAcceptedConcurrencyToken()).toBe(tok3);
      expect(
        qc.getQueryData<OpsCanvasSnapshotResponse>(key)?.layout.nodes["task:t1"]
          ?.x,
      ).toBe(290);
    } finally {
      view.unmount();
      unsub();
    }
  });

  it("[R24 P2-6] remounted OpsCanvasView receives undelivered conflict when View A PUT settles during unmount->remount gap after zero-delay eviction", async () => {
    mockMatchMedia(true);
    const tenantId = "t_r24_p26_react_gap_eviction";
    const key = opsCanvasSnapshotQueryKey(tenantId);
    const qc = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const runtime = createTestTeamHubRuntime();
    const hexTok = (n: number) => n.toString(16).padStart(64, "0");
    const tok0 = hexTok(0x2465);
    const tokVisDel = hexTok(0x2466);
    const tokAckA = hexTok(0x2467);

    const baseSnap = makePerfSnapshot({
      layout: {
        groups: [
          {
            height: 260,
            id: "grp_p26_target",
            label: "Group Gap",
            nodeIds: [],
            width: 440,
            x: 40,
            y: 40,
          },
        ],
        nodes: {
          "agent:a1": { height: 144, width: 300, x: 420, y: 80 },
          "room:r1": { height: 144, width: 300, x: 80, y: 80 },
          "room:r2": { height: 144, width: 300, x: 760, y: 80 },
          "task:t1": { height: 144, width: 300, x: 420, y: 280 },
        },
        updatedAt: "2026-12-29T21:16:00Z",
        version: 1,
        viewMode: "topology",
        viewport: { x: 0, y: 0, zoom: 1 },
      },
      revision: "rev-r24-p26-base",
    });

    const resolvePutA: { current: (() => void) | null } = { current: null };
    let putCount = 0;
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () =>
        new Response(JSON.stringify(baseSnap), {
          headers: {
            "Content-Type": "application/json",
            ETag: `"${tok0}"`,
          },
          status: 200,
        }),
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/ops-canvas/layout",
      ({ body }) => {
        putCount += 1;
        const rec = body as Record<string, unknown>;
        return new Promise((resolve) => {
          resolvePutA.current = () =>
            resolve(
              new Response(
                JSON.stringify({
                  ...rec,
                  updatedAt: "2026-12-29T21:16:10Z",
                }),
                {
                  headers: {
                    "Content-Type": "application/json",
                    ETag: `"${tokAckA}"`,
                  },
                  status: 200,
                },
              ),
            );
        });
      },
    );

    const mountView = () =>
      render(
        <QueryClientProvider client={qc}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <InterfaceContext.Provider
              value={
                { simple: false } as unknown as NonNullable<
                  React.ContextType<typeof InterfaceContext>
                >
              }
            >
              <MemoryRouter initialEntries={[`/tenants/${tenantId}/studio`]}>
                <Routes>
                  <Route
                    element={
                      <OpsCanvasView
                        StudioApprovalDrawer={StubApprovalDrawer}
                      />
                    }
                    path="/tenants/:tenantId/studio"
                  />
                </Routes>
              </MemoryRouter>
            </InterfaceContext.Provider>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

    const viewA = mountView();
    let viewC: ReturnType<typeof mountView> | null = null;
    let viewD: ReturnType<typeof mountView> | null = null;
    try {
      await waitFor(() =>
        expect(qc.getQueryData<OpsCanvasSnapshotResponse>(key)).toBeDefined(),
      );
      const store = getOpsCanvasTenantSyncStore(qc, tenantId);

      // View A starts rename PUT
      store.recordGroupLabel("grp_p26_target", "Renamed Before Gap");
      const hudButton = await screen.findByTestId("ops-canvas-auto-arrange");
      fireEvent.click(hudButton);
      await waitFor(() => expect(putCount).toBe(1));

      // Authoritative GET removes grp_p26_target -> latches conflict
      act(() => {
        const tVis = store.beginAuthoritativeSnapshotFetch();
        const snapVis = store.ingestAuthoritativeSnapshot(
          {
            ...baseSnap,
            layout: { ...baseSnap.layout, groups: [] },
            revision: "rev-r24-p26-vis-del",
          },
          tVis,
          { concurrencyToken: tokVisDel },
        );
        store.endAuthoritativeSnapshotFetch(tVis.fetchEpoch);
        qc.setQueryData(key, snapVis);
      });

      // Unmount View A BEFORE PUT A settles
      viewA.unmount();

      // Resolve PUT A DURING the unmount->remount gap -> zero-delay eviction runs!
      await act(async () => {
        const done = resolvePutA.current;
        resolvePutA.current = null;
        done?.();
      });
      await waitFor(() =>
        expect(peekOpsCanvasTenantSyncStore(qc, tenantId)).toBeUndefined(),
      );
      expect(
        (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
          .size,
      ).toBe(0);

      // Mount replacement View C on the still-warm Query -> MUST visibly display
      // localized conflict alert text (R25 [N2])!
      viewC = mountView();
      await waitFor(() => {
        const banner = viewC!.getByTestId("ops-canvas-error-banner");
        expect(banner.getAttribute("role")).toBe("alert");
        expect(banner).toHaveTextContent(
          "Canvas action failed. Please try again.",
        );
      });

      // Subsequent clean remount (View D) MUST NOT redisplay the consumed conflict!
      viewC.unmount();
      viewC = null;
      await waitFor(() =>
        expect(peekOpsCanvasTenantSyncStore(qc, tenantId)).toBeUndefined(),
      );
      viewD = mountView();
      await waitFor(() =>
        expect(
          viewD!.getByTestId("ops-canvas-auto-arrange"),
        ).toBeInTheDocument(),
      );
      expect(viewD.queryByTestId("ops-canvas-error-banner")).toBeNull();
    } finally {
      resolvePutA.current?.();
      viewA.unmount();
      viewC?.unmount();
      viewD?.unmount();
    }
    await waitFor(() =>
      expect(peekOpsCanvasTenantSyncStore(qc, tenantId)).toBeUndefined(),
    );
  });

  it("[R26 P2-7 & P3-2] preserves status refresh arriving during an in-flight GET under a pending layout-critical timer, while suppressing duplicate fetches when GET starts after status demand", async () => {
    const tenantId = "t_r26_p27_mixed_debounce_status";
    const key = opsCanvasSnapshotQueryKey(tenantId);
    const qc = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const runtime = createTestTeamHubRuntime();
    const baseSnap = makePerfSnapshot();
    let getCount = 0;
    let holdNextGets = false;
    const heldGets: Array<{
      resolve: (snap: OpsCanvasSnapshotResponse) => void;
    }> = [];
    const putResolvers: Array<() => void> = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () => {
        getCount += 1;
        if (!holdNextGets) {
          return new Response(
            JSON.stringify({
              ...baseSnap,
              revision: `rev-r26-p27-init-${getCount}`,
            }),
            { headers: { "Content-Type": "application/json" }, status: 200 },
          );
        }
        return new Promise<Response>((resolve) => {
          heldGets.push({
            resolve: (snap) =>
              resolve(
                new Response(JSON.stringify(snap), {
                  headers: { "Content-Type": "application/json" },
                  status: 200,
                }),
              ),
          });
        });
      },
    );

    const view = render(
      <QueryClientProvider client={qc}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <InterfaceContext.Provider
            value={
              { simple: false } as unknown as NonNullable<
                React.ContextType<typeof InterfaceContext>
              >
            }
          >
            <MemoryRouter initialEntries={[`/tenants/${tenantId}/studio`]}>
              <Routes>
                <Route
                  element={
                    <OpsCanvasView StudioApprovalDrawer={StubApprovalDrawer} />
                  }
                  path="/tenants/:tenantId/studio"
                />
              </Routes>
            </MemoryRouter>
          </InterfaceContext.Provider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    try {
      await waitFor(() =>
        expect(qc.getQueryData<OpsCanvasSnapshotResponse>(key)?.revision).toBe(
          "rev-r26-p27-init-1",
        ),
      );
      holdNextGets = true;

      // 1. Idle ops-canvas invalidation arms 250ms layout-critical debounce timer
      act(() => {
        runtime.events.emitSignal({
          hint: { id: tenantId, resource: "ops-canvas", tenant_id: tenantId },
          type: "resource.invalidated",
        });
      });

      // 2. Before timer fires, independent invalidation triggers GET #2 (sampling old status)
      act(() => {
        void qc.invalidateQueries({ exact: true, queryKey: key });
      });
      await waitFor(() => expect(heldGets.length).toBe(1));

      // 3. While GET #2 is in flight, `work-items` status-only invalidation arrives!
      act(() => {
        runtime.events.emitSignal({
          hint: { id: tenantId, resource: "work-items", tenant_id: tenantId },
          type: "resource.invalidated",
        });
      });

      // 4. GET #2 completes with OLD status (clears hasPendingResync, MUST NOT clear newer status demand!)
      act(() => {
        heldGets.shift()!.resolve({
          ...baseSnap,
          revision: "rev-r26-p27-old-status",
        });
      });
      await waitFor(() =>
        expect(qc.getQueryData<OpsCanvasSnapshotResponse>(key)?.revision).toBe(
          "rev-r26-p27-old-status",
        ),
      );

      // 5. Debounce timer fires -> MUST trigger trailing status refresh GET #3!
      await waitFor(() => expect(heldGets.length).toBe(1), { timeout: 2000 });
      act(() => {
        heldGets.shift()!.resolve({
          ...baseSnap,
          nodes: baseSnap.nodes.map((n) =>
            n.id === "task:t1" ? { ...n, status: "done" } : n,
          ),
          revision: "rev-r26-p27-new-status",
        });
      });
      await waitFor(() => {
        expect(qc.getQueryData<OpsCanvasSnapshotResponse>(key)?.revision).toBe(
          "rev-r26-p27-new-status",
        );
        expect(qc.isFetching({ exact: true, queryKey: key })).toBe(0);
      });
      expect(getCount).toBe(3);

      // 6. Duplicate suppression: `work-items` arrives, then GET #4 starts strictly AFTER it
      //    and completes before the 250ms debounce fires -> 0 duplicate GETs after 320ms!
      act(() => {
        runtime.events.emitSignal({
          hint: { id: tenantId, resource: "work-items", tenant_id: tenantId },
          type: "resource.invalidated",
        });
      });
      act(() => {
        void qc.invalidateQueries({ exact: true, queryKey: key });
      });
      await waitFor(() => expect(heldGets.length).toBe(1));
      act(() => {
        heldGets.shift()!.resolve({
          ...baseSnap,
          revision: "rev-r26-p27-covered-after-status",
        });
      });
      await waitFor(() => {
        expect(qc.getQueryData<OpsCanvasSnapshotResponse>(key)?.revision).toBe(
          "rev-r26-p27-covered-after-status",
        );
        expect(qc.isFetching({ exact: true, queryKey: key })).toBe(0);
      });
      await new Promise((r) => setTimeout(r, 320));
      expect(getCount).toBe(4);
      expect(heldGets.length).toBe(0);

      // 7. Superseded timer overlap: idle `work-items` arms 250ms timer, then while
      //    queue is busy with an in-flight PUT, `ops-canvas` SSE cancels the older
      //    timer and arms post-PUT resync GET #5 -> after GET #5 settles, wait past
      //    320ms and assert 0 spurious extra GETs!
      runtime.server.on(
        "PUT",
        "/v0/tenants/{tenantId}/ops-canvas/layout",
        ({ body }) => {
          return new Promise<Response>((resolve) => {
            putResolvers.push(() =>
              resolve(
                new Response(
                  JSON.stringify({
                    ...(body as Record<string, unknown>),
                    updatedAt: "2026-12-29T22:26:00Z",
                  }),
                  {
                    headers: { "Content-Type": "application/json" },
                    status: 200,
                  },
                ),
              ),
            );
          });
        },
      );
      act(() => {
        runtime.events.emitSignal({
          hint: { id: tenantId, resource: "work-items", tenant_id: tenantId },
          type: "resource.invalidated",
        });
      });
      const store = getOpsCanvasTenantSyncStore(qc, tenantId);
      store.recordNodePos("task:t1", 180, 80);
      store.scheduleLayoutPut({
        client: runtime.client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        queryClient: qc,
        stageSize: { height: 760, width: 1200 },
      });
      await waitFor(() => expect(putResolvers.length).toBe(1));
      // `ops-canvas` SSE arrives while PUT is busy -> cancels superseded `work-items` timer!
      act(() => {
        runtime.events.emitSignal({
          hint: { id: tenantId, resource: "ops-canvas", tenant_id: tenantId },
          type: "resource.invalidated",
        });
      });
      act(() => {
        putResolvers.shift()!();
      });
      await waitFor(() => expect(heldGets.length).toBe(1));
      act(() => {
        heldGets.shift()!.resolve({
          ...baseSnap,
          revision: "rev-r26-p27-superseded-timer-settled",
        });
      });
      await waitFor(() => {
        expect(qc.getQueryData<OpsCanvasSnapshotResponse>(key)?.revision).toBe(
          "rev-r26-p27-superseded-timer-settled",
        );
        expect(qc.isFetching({ exact: true, queryKey: key })).toBe(0);
        expect(store.isQueueBusy()).toBe(false);
      });
      await new Promise((r) => setTimeout(r, 320));
      expect(getCount).toBe(5);
      expect(heldGets.length).toBe(0);
    } finally {
      while (putResolvers.length > 0) {
        putResolvers.shift()!();
      }
      while (heldGets.length > 0) {
        heldGets.shift()!.resolve(baseSnap);
      }
      view.unmount();
    }
    await waitFor(() =>
      expect(peekOpsCanvasTenantSyncStore(qc, tenantId)).toBeUndefined(),
    );
  });

  it("[R27 P2-6] mounted standalone resync 500 failure with uncovered work-items demand triggers one bounded debounced recovery refresh and leaves 0 leaks on unmount", async () => {
    const tenantId = "t_r27_p26_standalone_500_status_recovery";
    const key = opsCanvasSnapshotQueryKey(tenantId);
    const qc = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const runtime = createTestTeamHubRuntime();
    const baseSnap = makePerfSnapshot();
    let getCount = 0;
    let holdNextGets = false;
    const heldGets: Array<{
      reject: (status: number) => void;
      resolve: (snap: OpsCanvasSnapshotResponse) => void;
    }> = [];
    const putResolvers: Array<() => void> = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () => {
        getCount += 1;
        if (!holdNextGets) {
          return new Response(
            JSON.stringify({
              ...baseSnap,
              revision: `rev-r27-p26-init-${getCount}`,
            }),
            { headers: { "Content-Type": "application/json" }, status: 200 },
          );
        }
        return new Promise<Response>((resolve) => {
          heldGets.push({
            reject: (status) =>
              resolve(
                new Response(
                  JSON.stringify({
                    error: { code: "INTERNAL_ERROR", message: "boom" },
                  }),
                  {
                    headers: { "Content-Type": "application/json" },
                    status,
                  },
                ),
              ),
            resolve: (snap) =>
              resolve(
                new Response(JSON.stringify(snap), {
                  headers: { "Content-Type": "application/json" },
                  status: 200,
                }),
              ),
          });
        });
      },
    );

    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/ops-canvas/layout",
      ({ body }) =>
        new Promise<Response>((resolve) => {
          putResolvers.push(() =>
            resolve(
              new Response(
                JSON.stringify({
                  ...(body as Record<string, unknown>),
                  updatedAt: "2026-12-29T22:53:00Z",
                }),
                {
                  headers: { "Content-Type": "application/json" },
                  status: 200,
                },
              ),
            ),
          );
        }),
    );

    const view = render(
      <QueryClientProvider client={qc}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <InterfaceContext.Provider
            value={
              { simple: false } as unknown as NonNullable<
                React.ContextType<typeof InterfaceContext>
              >
            }
          >
            <MemoryRouter initialEntries={[`/tenants/${tenantId}/studio`]}>
              <Routes>
                <Route
                  element={
                    <OpsCanvasView StudioApprovalDrawer={StubApprovalDrawer} />
                  }
                  path="/tenants/:tenantId/studio"
                />
              </Routes>
            </MemoryRouter>
          </InterfaceContext.Provider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    try {
      await waitFor(() =>
        expect(qc.getQueryData<OpsCanvasSnapshotResponse>(key)?.revision).toBe(
          "rev-r27-p26-init-1",
        ),
      );
      holdNextGets = true;

      // 1. Dispatch PUT and emit layout-critical `ops-canvas` SSE while PUT is busy
      const store = getOpsCanvasTenantSyncStore(qc, tenantId);
      store.recordNodePos("task:t1", 195, 80);
      store.scheduleLayoutPut({
        client: runtime.client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        queryClient: qc,
        stageSize: { height: 760, width: 1200 },
      });
      await waitFor(() => expect(putResolvers.length).toBe(1));
      act(() => {
        runtime.events.emitSignal({
          hint: { id: tenantId, resource: "ops-canvas", tenant_id: tenantId },
          type: "resource.invalidated",
        });
      });

      // 2. PUT succeeds -> starts standalone guarded resync GET #2
      act(() => {
        putResolvers.shift()!();
      });
      await waitFor(() => expect(heldGets.length).toBe(1));

      // 3. While standalone resync GET #2 is active, `work-items` arrives (increments status demand & early-returns!)
      act(() => {
        runtime.events.emitSignal({
          hint: { id: tenantId, resource: "work-items", tenant_id: tenantId },
          type: "resource.invalidated",
        });
      });

      // 4. Standalone resync GET #2 fails 500 -> MUST keep resyncBlockedByFailure=true AND
      //    schedule ONE bounded debounced active-query recovery GET #3!
      act(() => {
        heldGets.shift()!.reject(500);
      });
      await waitFor(() => expect(store.isBlockedByResyncFailure()).toBe(true));

      await waitFor(() => expect(heldGets.length).toBe(1), { timeout: 2000 });
      expect(getCount).toBe(3);

      // 5. Bounded recovery GET #3 succeeds -> updates cached status AND clears resyncBlockedByFailure!
      act(() => {
        heldGets.shift()!.resolve({
          ...baseSnap,
          nodes: baseSnap.nodes.map((n) =>
            n.id === "task:t1" ? { ...n, status: "done" } : n,
          ),
          revision: "rev-r27-p26-recovered-status",
        });
      });
      await waitFor(() => {
        expect(qc.getQueryData<OpsCanvasSnapshotResponse>(key)?.revision).toBe(
          "rev-r27-p26-recovered-status",
        );
        expect(store.isBlockedByResyncFailure()).toBe(false);
        expect(qc.isFetching({ exact: true, queryKey: key })).toBe(0);
      });

      // 6. Verify unmount cancels a pending bounded status timer with 0 extra GETs & 0 leaks
      store.recordNodePos("task:t1", 215, 80);
      store.scheduleLayoutPut({
        client: runtime.client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        queryClient: qc,
        stageSize: { height: 760, width: 1200 },
      });
      await waitFor(() => expect(putResolvers.length).toBe(1));
      act(() => {
        runtime.events.emitSignal({
          hint: { id: tenantId, resource: "ops-canvas", tenant_id: tenantId },
          type: "resource.invalidated",
        });
      });
      act(() => {
        putResolvers.shift()!();
      });
      await waitFor(() => expect(heldGets.length).toBe(1));
      act(() => {
        runtime.events.emitSignal({
          hint: { id: tenantId, resource: "work-items", tenant_id: tenantId },
          type: "resource.invalidated",
        });
      });
      act(() => {
        heldGets.shift()!.reject(500);
      });
      await waitFor(() => expect(store.isBlockedByResyncFailure()).toBe(true));
      const getsBeforeUnmount = getCount;
      view.unmount();
      await new Promise((r) => setTimeout(r, 320));
      expect(getCount).toBe(getsBeforeUnmount);
    } finally {
      while (putResolvers.length > 0) {
        putResolvers.shift()!();
      }
      while (heldGets.length > 0) {
        heldGets.shift()!.resolve(baseSnap);
      }
      view.unmount();
    }
    await waitFor(() =>
      expect(peekOpsCanvasTenantSyncStore(qc, tenantId)).toBeUndefined(),
    );
    expect(
      (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
        .size,
    ).toBe(0);
  });

  it("[R28 F4] covering visibility GET 500 during active PUT schedules bounded status refresh after terminal 413 while preserving write guard until recovery", async () => {
    const tenantId = "t_r28_f4_visibility_500_terminal_413_status";
    const key = opsCanvasSnapshotQueryKey(tenantId);
    const qc = new QueryClient({
      defaultOptions: {
        queries: { gcTime: 60_000, retryDelay: 10 },
      },
    });
    const runtime = createTestTeamHubRuntime();
    const baseSnap = makePerfSnapshot();
    let getCount = 0;
    let holdNextGets = false;
    const heldGets: Array<{
      reject: (status: number) => void;
      resolve: (snap: OpsCanvasSnapshotResponse) => void;
    }> = [];
    const putSettlers: Array<(status: number) => void> = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () => {
        getCount += 1;
        if (!holdNextGets) {
          return new Response(
            JSON.stringify({
              ...baseSnap,
              revision: `rev-r28-f4-init-${getCount}`,
            }),
            { headers: { "Content-Type": "application/json" }, status: 200 },
          );
        }
        return new Promise<Response>((resolve) => {
          heldGets.push({
            reject: (status) =>
              resolve(
                new Response(
                  JSON.stringify({
                    error: { code: "INTERNAL_ERROR", message: "boom" },
                  }),
                  {
                    headers: { "Content-Type": "application/json" },
                    status,
                  },
                ),
              ),
            resolve: (snap) =>
              resolve(
                new Response(JSON.stringify(snap), {
                  headers: { "Content-Type": "application/json" },
                  status: 200,
                }),
              ),
          });
        });
      },
    );

    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/ops-canvas/layout",
      () =>
        new Promise<Response>((resolve) => {
          putSettlers.push((status) =>
            resolve(
              new Response(
                JSON.stringify({
                  error: {
                    code: "OPS_CANVAS_PAYLOAD_TOO_LARGE",
                    message: "too large",
                  },
                }),
                {
                  headers: { "Content-Type": "application/json" },
                  status,
                },
              ),
            ),
          );
        }),
    );

    const view = render(
      <QueryClientProvider client={qc}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <InterfaceContext.Provider
            value={
              { simple: false } as unknown as NonNullable<
                React.ContextType<typeof InterfaceContext>
              >
            }
          >
            <MemoryRouter initialEntries={[`/tenants/${tenantId}/studio`]}>
              <Routes>
                <Route
                  element={
                    <OpsCanvasView StudioApprovalDrawer={StubApprovalDrawer} />
                  }
                  path="/tenants/:tenantId/studio"
                />
              </Routes>
            </MemoryRouter>
          </InterfaceContext.Provider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    try {
      await waitFor(() =>
        expect(qc.getQueryData<OpsCanvasSnapshotResponse>(key)?.revision).toBe(
          "rev-r28-f4-init-1",
        ),
      );
      holdNextGets = true;

      // 1. Dispatch PUT (held) and emit layout-critical ops-canvas SSE while PUT is busy
      const store = getOpsCanvasTenantSyncStore(qc, tenantId);
      store.recordNodePos("task:t1", 195, 80);
      store.scheduleLayoutPut({
        client: runtime.client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        queryClient: qc,
        stageSize: { height: 760, width: 1200 },
      });
      await waitFor(() => expect(putSettlers.length).toBe(1));

      act(() => {
        runtime.events.emitSignal({
          hint: { id: tenantId, resource: "ops-canvas", tenant_id: tenantId },
          type: "resource.invalidated",
        });
      });

      // 2. Independent covering visibility GET fails 500 (including permitted 1 retry)
      void qc.invalidateQueries({ exact: true, queryKey: key });
      await waitFor(() => expect(heldGets.length).toBe(1));
      act(() => {
        heldGets.shift()!.reject(500);
      });
      await waitFor(() => expect(heldGets.length).toBe(1));
      act(() => {
        heldGets.shift()!.reject(500);
      });
      await waitFor(() => expect(store.isBlockedByResyncFailure()).toBe(true));

      // 3. work-items arrives while PUT is still active (increments demand, no SSE timer)
      act(() => {
        runtime.events.emitSignal({
          hint: { id: tenantId, resource: "work-items", tenant_id: tenantId },
          type: "resource.invalidated",
        });
      });

      // 4. PUT settles terminal 413 while mounted -> write guard stays active AND
      //    bounded status refresh fires recovery GET automatically!
      const getsBefore413 = getCount;
      act(() => {
        putSettlers.shift()!(413);
      });
      await waitFor(() => expect(heldGets.length).toBe(1), { timeout: 2000 });
      expect(getCount).toBe(getsBefore413 + 1);
      expect(store.isBlockedByResyncFailure()).toBe(true);

      // 5. Recovery GET succeeds -> updates status and clears resyncBlockedByFailure
      act(() => {
        heldGets.shift()!.resolve({
          ...baseSnap,
          nodes: baseSnap.nodes.map((n) =>
            n.id === "task:t1" ? { ...n, status: "done" } : n,
          ),
          revision: "rev-r28-f4-recovered-status",
        });
      });
      await waitFor(() => {
        expect(qc.getQueryData<OpsCanvasSnapshotResponse>(key)?.revision).toBe(
          "rev-r28-f4-recovered-status",
        );
        expect(store.isBlockedByResyncFailure()).toBe(false);
        expect(qc.isFetching({ exact: true, queryKey: key })).toBe(0);
      });
    } finally {
      while (putSettlers.length > 0) {
        putSettlers.shift()!(413);
      }
      while (heldGets.length > 0) {
        heldGets.shift()!.resolve(baseSnap);
      }
      view.unmount();
    }
    await waitFor(() =>
      expect(peekOpsCanvasTenantSyncStore(qc, tenantId)).toBeUndefined(),
    );
    expect(
      (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
        .size,
    ).toBe(0);
  });

  it("[R28 F5] successful bounded recovery GET superseded by public ACK writeEpoch schedules current-epoch follow-up before dispatching queued edit", async () => {
    const tok0 = "a".repeat(64);
    const tok1 = "b".repeat(64);
    const tokFresh = "c".repeat(64);
    const tokAck = "d".repeat(64);
    const tenantId = "t_r28_f5_superseded_recovery_followup";
    const key = opsCanvasSnapshotQueryKey(tenantId);
    const qc = new QueryClient({
      defaultOptions: {
        queries: { gcTime: 60_000, retryDelay: 10 },
      },
    });
    const runtime = createTestTeamHubRuntime();
    const baseSnap = makePerfSnapshot();
    let getCount = 0;
    let holdNextGets = false;
    const heldGets: Array<{
      reject: (status: number) => void;
      resolve: (snap: OpsCanvasSnapshotResponse, etag: string) => void;
    }> = [];
    const putBodies: Array<
      OpsCanvasSnapshotResponse["layout"] & {
        readonly expectedConcurrencyToken?: string;
      }
    > = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () => {
        getCount += 1;
        if (!holdNextGets) {
          return new Response(
            JSON.stringify({
              ...baseSnap,
              revision: `rev-r28-f5-init-${getCount}`,
            }),
            {
              headers: {
                "Content-Type": "application/json",
                ETag: `"${tok0}"`,
              },
              status: 200,
            },
          );
        }
        return new Promise<Response>((resolve) => {
          heldGets.push({
            reject: (status) =>
              resolve(
                new Response(
                  JSON.stringify({
                    error: { code: "INTERNAL_ERROR", message: "boom" },
                  }),
                  {
                    headers: { "Content-Type": "application/json" },
                    status,
                  },
                ),
              ),
            resolve: (snap, etag) =>
              resolve(
                new Response(JSON.stringify(snap), {
                  headers: {
                    "Content-Type": "application/json",
                    ETag: `"${etag}"`,
                  },
                  status: 200,
                }),
              ),
          });
        });
      },
    );

    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/ops-canvas/layout",
      ({ body }) => {
        const parsed = body as OpsCanvasSnapshotResponse["layout"] & {
          readonly expectedConcurrencyToken?: string;
        };
        putBodies.push(parsed);
        return new Response(
          JSON.stringify({
            ...parsed,
            updatedAt: "2026-12-29T23:16:00Z",
          }),
          {
            headers: {
              "Content-Type": "application/json",
              ETag: `"${tokAck}"`,
            },
            status: 200,
          },
        );
      },
    );

    const view = render(
      <QueryClientProvider client={qc}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <InterfaceContext.Provider
            value={
              { simple: false } as unknown as NonNullable<
                React.ContextType<typeof InterfaceContext>
              >
            }
          >
            <MemoryRouter initialEntries={[`/tenants/${tenantId}/studio`]}>
              <Routes>
                <Route
                  element={
                    <OpsCanvasView StudioApprovalDrawer={StubApprovalDrawer} />
                  }
                  path="/tenants/:tenantId/studio"
                />
              </Routes>
            </MemoryRouter>
          </InterfaceContext.Provider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    try {
      await waitFor(() =>
        expect(qc.getQueryData<OpsCanvasSnapshotResponse>(key)?.revision).toBe(
          "rev-r28-f5-init-1",
        ),
      );
      holdNextGets = true;

      // 1. Arm pre-PUT resync and queue local edit on room:r2 -> starts pre-PUT resync GET #2
      const store = getOpsCanvasTenantSyncStore(qc, tenantId);
      store.markPendingResync();
      store.recordNodePos("room:r2", 590, 320);
      store.scheduleLayoutPut({
        client: runtime.client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        queryClient: qc,
        stageSize: { height: 760, width: 1200 },
      });
      await waitFor(() => expect(heldGets.length).toBe(1));

      // 2. work-items arrives while GET #2 is active, then GET #2 fails 500 ->
      //    retains edit and arms bounded recovery GET #3 (R)
      act(() => {
        runtime.events.emitSignal({
          hint: { id: tenantId, resource: "work-items", tenant_id: tenantId },
          type: "resource.invalidated",
        });
      });
      act(() => {
        heldGets.shift()!.reject(500);
      });
      await waitFor(() => expect(store.isBlockedByResyncFailure()).toBe(true));

      // 3. Bounded recovery GET #3 (R) starts (consuming targetStatusSeq)
      await waitFor(() => expect(heldGets.length).toBe(1), { timeout: 2000 });
      expect(putBodies).toHaveLength(0);

      // 4. Before R resolves, public layout ACK commits unrelated task:t1=245 and bumps writeEpoch
      const liveCached = qc.getQueryData<OpsCanvasSnapshotResponse>(key)!;
      const publicAckedLayout = {
        ...liveCached.layout,
        nodes: {
          ...liveCached.layout.nodes,
          "task:t1": { height: 144, width: 300, x: 245, y: 80 },
        },
        updatedAt: "2026-12-29T23:15:30Z",
      };
      act(() => {
        commitPublicSaveOpsCanvasLayoutAck(qc, tenantId, {
          baseSnapshot: liveCached,
          layout: publicAckedLayout,
          parsedETag: { kind: "strong", token: tok1 },
        });
      });

      // 5. Recovery GET R resolves 200 (older writeEpoch) -> MUST NOT dispatch premature PUT;
      //    MUST schedule current-epoch authoritative follow-up GET #4!
      act(() => {
        heldGets.shift()!.resolve(
          {
            ...baseSnap,
            revision: "rev-r28-f5-older-epoch-200",
          },
          tok0,
        );
      });

      await waitFor(() => expect(heldGets.length).toBe(1), { timeout: 2000 });
      expect(putBodies).toHaveLength(0);
      expect(store.isBlockedByResyncFailure()).toBe(true);

      // 6. Current-epoch follow-up GET #4 resolves 200 with tokFresh -> clears guard
      //    and commits queued edit room:r2=590 with tokFresh!
      act(() => {
        heldGets.shift()!.resolve(
          {
            ...baseSnap,
            layout: publicAckedLayout,
            revision: "rev-r28-f5-current-epoch-fresh",
          },
          tokFresh,
        );
      });

      await waitFor(() => expect(putBodies).toHaveLength(1), { timeout: 2000 });
      expect(putBodies[0]!.expectedConcurrencyToken).toBe(tokFresh);
      expect(putBodies[0]!.nodes["room:r2"]?.x).toBe(590);
      expect(putBodies[0]!.nodes["task:t1"]?.x).toBe(245);
      await waitFor(() => {
        expect(store.isBlockedByResyncFailure()).toBe(false);
        expect(store.isQueueBusy()).toBe(false);
      });
    } finally {
      while (heldGets.length > 0) {
        heldGets.shift()!.resolve(baseSnap, tokFresh);
      }
      view.unmount();
    }
    await waitFor(() =>
      expect(peekOpsCanvasTenantSyncStore(qc, tenantId)).toBeUndefined(),
    );
    expect(
      (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
        .size,
    ).toBe(0);
  });

  it("[R28 N3] repeated 500 failure on bounded recovery GET (including permitted query retry) does not loop, preserves write guard, and tears down cleanly", async () => {
    const tenantId = "t_r28_n3_repeated_500_bounded_no_loop";
    const key = opsCanvasSnapshotQueryKey(tenantId);
    const qc = new QueryClient({
      defaultOptions: {
        queries: { gcTime: 60_000, retryDelay: 10 },
      },
    });
    const runtime = createTestTeamHubRuntime();
    const baseSnap = makePerfSnapshot();
    let getCount = 0;
    let holdNextGets = false;
    const heldGets: Array<{
      reject: (status: number) => void;
      resolve: (snap: OpsCanvasSnapshotResponse) => void;
    }> = [];
    const putResolvers: Array<() => void> = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () => {
        getCount += 1;
        if (!holdNextGets) {
          return new Response(
            JSON.stringify({
              ...baseSnap,
              revision: `rev-r28-n3-init-${getCount}`,
            }),
            { headers: { "Content-Type": "application/json" }, status: 200 },
          );
        }
        return new Promise<Response>((resolve) => {
          heldGets.push({
            reject: (status) =>
              resolve(
                new Response(
                  JSON.stringify({
                    error: { code: "INTERNAL_ERROR", message: "boom" },
                  }),
                  {
                    headers: { "Content-Type": "application/json" },
                    status,
                  },
                ),
              ),
            resolve: (snap) =>
              resolve(
                new Response(JSON.stringify(snap), {
                  headers: { "Content-Type": "application/json" },
                  status: 200,
                }),
              ),
          });
        });
      },
    );

    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/ops-canvas/layout",
      ({ body }) =>
        new Promise<Response>((resolve) => {
          putResolvers.push(() =>
            resolve(
              new Response(
                JSON.stringify({
                  ...(body as Record<string, unknown>),
                  updatedAt: "2026-12-29T23:17:00Z",
                }),
                {
                  headers: { "Content-Type": "application/json" },
                  status: 200,
                },
              ),
            ),
          );
        }),
    );

    const view = render(
      <QueryClientProvider client={qc}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <InterfaceContext.Provider
            value={
              { simple: false } as unknown as NonNullable<
                React.ContextType<typeof InterfaceContext>
              >
            }
          >
            <MemoryRouter initialEntries={[`/tenants/${tenantId}/studio`]}>
              <Routes>
                <Route
                  element={
                    <OpsCanvasView StudioApprovalDrawer={StubApprovalDrawer} />
                  }
                  path="/tenants/:tenantId/studio"
                />
              </Routes>
            </MemoryRouter>
          </InterfaceContext.Provider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    try {
      await waitFor(() =>
        expect(qc.getQueryData<OpsCanvasSnapshotResponse>(key)?.revision).toBe(
          "rev-r28-n3-init-1",
        ),
      );
      holdNextGets = true;

      // 1. PUT + ops-canvas SSE -> standalone resync GET #2 + work-items while active
      const store = getOpsCanvasTenantSyncStore(qc, tenantId);
      store.recordNodePos("task:t1", 205, 80);
      store.scheduleLayoutPut({
        client: runtime.client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        queryClient: qc,
        stageSize: { height: 760, width: 1200 },
      });
      await waitFor(() => expect(putResolvers.length).toBe(1));
      act(() => {
        runtime.events.emitSignal({
          hint: { id: tenantId, resource: "ops-canvas", tenant_id: tenantId },
          type: "resource.invalidated",
        });
      });
      act(() => {
        putResolvers.shift()!();
      });
      await waitFor(() => expect(heldGets.length).toBe(1));
      act(() => {
        runtime.events.emitSignal({
          hint: { id: tenantId, resource: "work-items", tenant_id: tenantId },
          type: "resource.invalidated",
        });
      });

      // 2. Standalone resync GET #2 fails 500 -> arms single bounded recovery GET #3
      act(() => {
        heldGets.shift()!.reject(500);
      });
      await waitFor(() => expect(store.isBlockedByResyncFailure()).toBe(true));

      // 3. Reject bounded recovery GET #3 AND its 1 permitted TanStack Query retry GET #4 with 500
      await waitFor(() => expect(heldGets.length).toBe(1), { timeout: 2000 });
      expect(getCount).toBe(3);
      act(() => {
        heldGets.shift()!.reject(500);
      });
      await waitFor(() => expect(heldGets.length).toBe(1), { timeout: 2000 });
      expect(getCount).toBe(4);
      act(() => {
        heldGets.shift()!.reject(500);
      });

      // 4. Observe well past 250ms debounce -> ZERO additional GETs (no retry loop!),
      //    write guard stays active!
      await new Promise((r) => setTimeout(r, 550));
      expect(getCount).toBe(4);
      expect(heldGets).toHaveLength(0);
      expect(store.isBlockedByResyncFailure()).toBe(true);
    } finally {
      while (putResolvers.length > 0) {
        putResolvers.shift()!();
      }
      while (heldGets.length > 0) {
        heldGets.shift()!.resolve(baseSnap);
      }
      view.unmount();
    }
    await waitFor(() =>
      expect(peekOpsCanvasTenantSyncStore(qc, tenantId)).toBeUndefined(),
    );
    expect(
      (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
        .size,
    ).toBe(0);
  });

  it("[R29 P2-5] failing visibility GET retry after terminal 413 does not count itself as covering status demand and triggers bounded status recovery", async () => {
    const tenantId = "t_r29_p25_retry_fails_after_413";
    const key = opsCanvasSnapshotQueryKey(tenantId);
    const qc = new QueryClient({
      defaultOptions: {
        queries: { gcTime: 60_000, retryDelay: 10 },
      },
    });
    const runtime = createTestTeamHubRuntime();
    const baseSnap = makePerfSnapshot();
    let getCount = 0;
    let holdNextGets = false;
    const heldGets: Array<{
      reject: (status: number) => void;
      resolve: (snap: OpsCanvasSnapshotResponse) => void;
    }> = [];
    const putSettlers: Array<(status: number) => void> = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () => {
        getCount += 1;
        if (!holdNextGets) {
          return new Response(
            JSON.stringify({
              ...baseSnap,
              revision: `rev-r29-p25-init-${getCount}`,
            }),
            { headers: { "Content-Type": "application/json" }, status: 200 },
          );
        }
        return new Promise<Response>((resolve) => {
          heldGets.push({
            reject: (status) =>
              resolve(
                new Response(
                  JSON.stringify({
                    error: { code: "INTERNAL_ERROR", message: "boom" },
                  }),
                  {
                    headers: { "Content-Type": "application/json" },
                    status,
                  },
                ),
              ),
            resolve: (snap) =>
              resolve(
                new Response(JSON.stringify(snap), {
                  headers: { "Content-Type": "application/json" },
                  status: 200,
                }),
              ),
          });
        });
      },
    );

    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/ops-canvas/layout",
      () =>
        new Promise<Response>((resolve) => {
          putSettlers.push((status) =>
            resolve(
              new Response(
                JSON.stringify({
                  error: {
                    code: "OPS_CANVAS_PAYLOAD_TOO_LARGE",
                    message: "too large",
                  },
                }),
                {
                  headers: { "Content-Type": "application/json" },
                  status,
                },
              ),
            ),
          );
        }),
    );

    const view = render(
      <QueryClientProvider client={qc}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <InterfaceContext.Provider
            value={
              { simple: false } as unknown as NonNullable<
                React.ContextType<typeof InterfaceContext>
              >
            }
          >
            <MemoryRouter initialEntries={[`/tenants/${tenantId}/studio`]}>
              <Routes>
                <Route
                  element={
                    <OpsCanvasView StudioApprovalDrawer={StubApprovalDrawer} />
                  }
                  path="/tenants/:tenantId/studio"
                />
              </Routes>
            </MemoryRouter>
          </InterfaceContext.Provider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    try {
      await waitFor(() =>
        expect(qc.getQueryData<OpsCanvasSnapshotResponse>(key)?.revision).toBe(
          "rev-r29-p25-init-1",
        ),
      );
      holdNextGets = true;

      // 1. Hold PUT active; emit ops-canvas then work-items while PUT is busy
      const store = getOpsCanvasTenantSyncStore(qc, tenantId);
      store.recordNodePos("task:t1", 195, 80);
      store.scheduleLayoutPut({
        client: runtime.client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        queryClient: qc,
        stageSize: { height: 760, width: 1200 },
      });
      await waitFor(() => expect(putSettlers.length).toBe(1));

      act(() => {
        runtime.events.emitSignal({
          hint: { id: tenantId, resource: "ops-canvas", tenant_id: tenantId },
          type: "resource.invalidated",
        });
        runtime.events.emitSignal({
          hint: { id: tenantId, resource: "work-items", tenant_id: tenantId },
          type: "resource.invalidated",
        });
      });

      // 2. Visibility GET attempt 1 fails 500 -> query retry (attempt 2) starts and stays held
      void qc.invalidateQueries({ exact: true, queryKey: key });
      await waitFor(() => expect(heldGets.length).toBe(1));
      act(() => {
        heldGets.shift()!.reject(500);
      });
      await waitFor(() => expect(heldGets.length).toBe(1));
      expect(store.isBlockedByResyncFailure()).toBe(true);

      // 3. PUT settles terminal 413 while retry is STILL in flight (finally defers to active retry)
      act(() => {
        putSettlers.shift()!(413);
      });
      await waitFor(() => expect(store.isQueueBusy()).toBe(false));

      // 4. Now retry fails 500 -> MUST exclude its own failing fetchEpoch and schedule bounded recovery!
      const getsBeforeRetryFail = getCount;
      act(() => {
        heldGets.shift()!.reject(500);
      });
      await waitFor(() => expect(heldGets.length).toBe(1), { timeout: 2000 });
      expect(getCount).toBe(getsBeforeRetryFail + 1);
      expect(store.isBlockedByResyncFailure()).toBe(true);

      // 5. Bounded recovery succeeds -> updates status and clears resyncBlockedByFailure
      act(() => {
        heldGets.shift()!.resolve({
          ...baseSnap,
          nodes: baseSnap.nodes.map((n) =>
            n.id === "task:t1" ? { ...n, status: "done" } : n,
          ),
          revision: "rev-r29-p25-status-recovered",
        });
      });
      await waitFor(() => {
        const cached = qc.getQueryData<OpsCanvasSnapshotResponse>(key);
        expect(cached?.revision).toBe("rev-r29-p25-status-recovered");
        expect(cached?.nodes.find((n) => n.id === "task:t1")?.status).toBe(
          "done",
        );
        expect(store.isBlockedByResyncFailure()).toBe(false);
        expect(qc.isFetching({ exact: true, queryKey: key })).toBe(0);
      });
    } finally {
      while (putSettlers.length > 0) {
        putSettlers.shift()!(413);
      }
      while (heldGets.length > 0) {
        heldGets.shift()!.resolve(baseSnap);
      }
      view.unmount();
    }
    await waitFor(() =>
      expect(peekOpsCanvasTenantSyncStore(qc, tenantId)).toBeUndefined(),
    );
    expect(
      (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
        .size,
    ).toBe(0);
  });

  it("[R29 P2-6] post-cooldown second edit launching drainStandaloneResync while slow recovery GET is superseded by public ACK still schedules current-epoch follow-up", async () => {
    const tok0 = "1".repeat(64);
    const tok1 = "2".repeat(64);
    const tokFresh = "3".repeat(64);
    const tokAck = "4".repeat(64);
    const tenantId = "t_r29_p26_cooldown_drain_superseded_recovery";
    const key = opsCanvasSnapshotQueryKey(tenantId);
    const qc = new QueryClient({
      defaultOptions: {
        queries: { gcTime: 60_000, retryDelay: 10 },
      },
    });
    const runtime = createTestTeamHubRuntime();
    const baseSnap = makePerfSnapshot();
    let getCount = 0;
    let holdNextGets = false;
    const heldGets: Array<{
      reject: (status: number) => void;
      resolve: (snap: OpsCanvasSnapshotResponse, etag: string) => void;
    }> = [];
    const putBodies: Array<
      OpsCanvasSnapshotResponse["layout"] & {
        readonly expectedConcurrencyToken?: string;
      }
    > = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () => {
        getCount += 1;
        if (!holdNextGets) {
          return new Response(
            JSON.stringify({
              ...baseSnap,
              revision: `rev-r29-p26-init-${getCount}`,
            }),
            {
              headers: {
                "Content-Type": "application/json",
                ETag: `"${tok0}"`,
              },
              status: 200,
            },
          );
        }
        return new Promise<Response>((resolve) => {
          heldGets.push({
            reject: (status) =>
              resolve(
                new Response(
                  JSON.stringify({
                    error: { code: "INTERNAL_ERROR", message: "boom" },
                  }),
                  {
                    headers: { "Content-Type": "application/json" },
                    status,
                  },
                ),
              ),
            resolve: (snap, etag) =>
              resolve(
                new Response(JSON.stringify(snap), {
                  headers: {
                    "Content-Type": "application/json",
                    ETag: `"${etag}"`,
                  },
                  status: 200,
                }),
              ),
          });
        });
      },
    );

    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/ops-canvas/layout",
      ({ body }) => {
        const parsed = body as OpsCanvasSnapshotResponse["layout"] & {
          readonly expectedConcurrencyToken?: string;
        };
        putBodies.push(parsed);
        return new Response(
          JSON.stringify({
            ...parsed,
            updatedAt: "2026-12-29T23:49:00Z",
          }),
          {
            headers: {
              "Content-Type": "application/json",
              ETag: `"${tokAck}"`,
            },
            status: 200,
          },
        );
      },
    );

    const view = render(
      <QueryClientProvider client={qc}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <InterfaceContext.Provider
            value={
              { simple: false } as unknown as NonNullable<
                React.ContextType<typeof InterfaceContext>
              >
            }
          >
            <MemoryRouter initialEntries={[`/tenants/${tenantId}/studio`]}>
              <Routes>
                <Route
                  element={
                    <OpsCanvasView StudioApprovalDrawer={StubApprovalDrawer} />
                  }
                  path="/tenants/:tenantId/studio"
                />
              </Routes>
            </MemoryRouter>
          </InterfaceContext.Provider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    let nowSpy: { mockRestore(): void } | null = null;
    try {
      await waitFor(() =>
        expect(qc.getQueryData<OpsCanvasSnapshotResponse>(key)?.revision).toBe(
          "rev-r29-p26-init-1",
        ),
      );
      holdNextGets = true;

      // 1. Arm pre-PUT resync, queue room:r2=590, fail GET #2 with 500 while work-items arrives
      const store = getOpsCanvasTenantSyncStore(qc, tenantId);
      store.markPendingResync();
      store.recordNodePos("room:r2", 590, 320);
      store.scheduleLayoutPut({
        client: runtime.client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        queryClient: qc,
        stageSize: { height: 760, width: 1200 },
      });
      await waitFor(() => expect(heldGets.length).toBe(1));
      act(() => {
        runtime.events.emitSignal({
          hint: { id: tenantId, resource: "work-items", tenant_id: tenantId },
          type: "resource.invalidated",
        });
      });
      act(() => {
        heldGets.shift()!.reject(500);
      });
      await waitFor(() => expect(store.isBlockedByResyncFailure()).toBe(true));

      // 2. Bounded recovery GET #3 (R) starts (targetStatusSeq consumed)
      await waitFor(() => expect(heldGets.length).toBe(1), { timeout: 2000 });

      // 3. Past 2000ms cooldown, second edit room:r2=610 launches drainStandaloneResync()
      //    which awaits in-flight recovery GET R (`resyncInFlight = true`)
      const baseNow = Date.now();
      nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow + 2_500);
      store.recordNodePos("room:r2", 610, 320);
      store.scheduleLayoutPut({
        client: runtime.client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        queryClient: qc,
        stageSize: { height: 760, width: 1200 },
      });
      expect(store.isQueueBusy()).toBe(true);

      // 4. Intervening public ACK commits task:t1=255 and bumps writeEpoch
      const liveCached = qc.getQueryData<OpsCanvasSnapshotResponse>(key)!;
      const publicAckedLayout = {
        ...liveCached.layout,
        nodes: {
          ...liveCached.layout.nodes,
          "task:t1": { height: 144, width: 300, x: 255, y: 80 },
        },
        updatedAt: "2026-12-29T23:48:30Z",
      };
      act(() => {
        commitPublicSaveOpsCanvasLayoutAck(qc, tenantId, {
          baseSnapshot: liveCached,
          layout: publicAckedLayout,
          parsedETag: { kind: "strong", token: tok1 },
        });
      });

      // 5. Slow recovery GET R resolves 200 (older writeEpoch) -> waiting drain recognizes
      //    clean writeEpoch supersession, releases resyncInFlight, and schedules follow-up GET #4!
      act(() => {
        heldGets.shift()!.resolve(
          {
            ...baseSnap,
            revision: "rev-r29-p26-older-epoch-200",
          },
          tok0,
        );
      });

      await waitFor(() => expect(heldGets.length).toBe(1), { timeout: 2000 });
      expect(putBodies).toHaveLength(0);
      expect(store.isBlockedByResyncFailure()).toBe(true);

      // 6. Current-epoch follow-up GET #4 resolves 200 with tokFresh -> clears guard
      //    and commits room:r2=610 cleanly with tokFresh!
      act(() => {
        heldGets.shift()!.resolve(
          {
            ...baseSnap,
            layout: publicAckedLayout,
            revision: "rev-r29-p26-current-epoch-fresh",
          },
          tokFresh,
        );
      });

      await waitFor(() => expect(putBodies).toHaveLength(1), { timeout: 2000 });
      expect(putBodies[0]!.expectedConcurrencyToken).toBe(tokFresh);
      expect(putBodies[0]!.nodes["room:r2"]?.x).toBe(610);
      expect(putBodies[0]!.nodes["task:t1"]?.x).toBe(255);
      await waitFor(() => {
        expect(store.isBlockedByResyncFailure()).toBe(false);
        expect(store.isQueueBusy()).toBe(false);
      });
    } finally {
      nowSpy?.mockRestore();
      while (heldGets.length > 0) {
        heldGets.shift()!.resolve(baseSnap, tokFresh);
      }
      view.unmount();
    }
    await waitFor(() =>
      expect(peekOpsCanvasTenantSyncStore(qc, tenantId)).toBeUndefined(),
    );
    expect(
      (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
        .size,
    ).toBe(0);
  });

  it("[R30 F4] extra layout invalidation advancing requiredResyncFetchEpoch during visibility retry still triggers bounded status recovery when retry fails 500 after 413", async () => {
    const tenantId = "t_r30_f4_extra_layout_sse_during_retry";
    const key = opsCanvasSnapshotQueryKey(tenantId);
    const qc = new QueryClient({
      defaultOptions: {
        queries: { gcTime: 60_000, retryDelay: 10 },
      },
    });
    const runtime = createTestTeamHubRuntime();
    const baseSnap = makePerfSnapshot();
    let getCount = 0;
    let holdNextGets = false;
    const heldGets: Array<{
      reject: (status: number) => void;
      resolve: (snap: OpsCanvasSnapshotResponse) => void;
    }> = [];
    const putSettlers: Array<(status: number) => void> = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () => {
        getCount += 1;
        if (!holdNextGets) {
          return new Response(
            JSON.stringify({
              ...baseSnap,
              revision: `rev-r30-f4-init-${getCount}`,
            }),
            { headers: { "Content-Type": "application/json" }, status: 200 },
          );
        }
        return new Promise<Response>((resolve) => {
          heldGets.push({
            reject: (status) =>
              resolve(
                new Response(
                  JSON.stringify({
                    error: { code: "INTERNAL_ERROR", message: "boom" },
                  }),
                  {
                    headers: { "Content-Type": "application/json" },
                    status,
                  },
                ),
              ),
            resolve: (snap) =>
              resolve(
                new Response(JSON.stringify(snap), {
                  headers: { "Content-Type": "application/json" },
                  status: 200,
                }),
              ),
          });
        });
      },
    );

    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/ops-canvas/layout",
      () =>
        new Promise<Response>((resolve) => {
          putSettlers.push((status) =>
            resolve(
              new Response(
                JSON.stringify({
                  error: {
                    code: "OPS_CANVAS_PAYLOAD_TOO_LARGE",
                    message: "too large",
                  },
                }),
                {
                  headers: { "Content-Type": "application/json" },
                  status,
                },
              ),
            ),
          );
        }),
    );

    const view = render(
      <QueryClientProvider client={qc}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <InterfaceContext.Provider
            value={
              { simple: false } as unknown as NonNullable<
                React.ContextType<typeof InterfaceContext>
              >
            }
          >
            <MemoryRouter initialEntries={[`/tenants/${tenantId}/studio`]}>
              <Routes>
                <Route
                  element={
                    <OpsCanvasView StudioApprovalDrawer={StubApprovalDrawer} />
                  }
                  path="/tenants/:tenantId/studio"
                />
              </Routes>
            </MemoryRouter>
          </InterfaceContext.Provider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    try {
      await waitFor(() =>
        expect(qc.getQueryData<OpsCanvasSnapshotResponse>(key)?.revision).toBe(
          "rev-r30-f4-init-1",
        ),
      );
      holdNextGets = true;

      const store = getOpsCanvasTenantSyncStore(qc, tenantId);
      store.recordNodePos("task:t1", 195, 80);
      store.scheduleLayoutPut({
        client: runtime.client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        queryClient: qc,
        stageSize: { height: 760, width: 1200 },
      });
      await waitFor(() => expect(putSettlers.length).toBe(1));

      act(() => {
        runtime.events.emitSignal({
          hint: { id: tenantId, resource: "ops-canvas", tenant_id: tenantId },
          type: "resource.invalidated",
        });
        runtime.events.emitSignal({
          hint: { id: tenantId, resource: "work-items", tenant_id: tenantId },
          type: "resource.invalidated",
        });
      });

      // Visibility GET attempt 1 fails 500 -> query retry (epoch 3) starts and stays held
      void qc.invalidateQueries({ exact: true, queryKey: key });
      await waitFor(() => expect(heldGets.length).toBe(1));
      act(() => {
        heldGets.shift()!.reject(500);
      });
      await waitFor(() => expect(heldGets.length).toBe(1));
      expect(store.isBlockedByResyncFailure()).toBe(true);

      // Extra ops-canvas invalidation while PUT is active pushes requiredResyncFetchEpoch to 4!
      act(() => {
        runtime.events.emitSignal({
          hint: { id: tenantId, resource: "ops-canvas", tenant_id: tenantId },
          type: "resource.invalidated",
        });
      });

      // PUT settles 413 while retry 3 is still active -> defers to retry 3
      act(() => {
        putSettlers.shift()!(413);
      });
      await waitFor(() => expect(store.isQueueBusy()).toBe(false));

      // Retry 3 fails 500 (3 < requiredResyncFetchEpoch 4) -> MUST still schedule bounded recovery!
      const getsBeforeRetryFail = getCount;
      act(() => {
        heldGets.shift()!.reject(500);
      });
      await waitFor(() => expect(heldGets.length).toBe(1), { timeout: 2000 });
      expect(getCount).toBe(getsBeforeRetryFail + 1);
      expect(store.isBlockedByResyncFailure()).toBe(true);

      act(() => {
        heldGets.shift()!.resolve({
          ...baseSnap,
          nodes: baseSnap.nodes.map((n) =>
            n.id === "task:t1" ? { ...n, status: "done" } : n,
          ),
          revision: "rev-r30-f4-status-recovered",
        });
      });
      await waitFor(() => {
        const cached = qc.getQueryData<OpsCanvasSnapshotResponse>(key);
        expect(cached?.revision).toBe("rev-r30-f4-status-recovered");
        expect(cached?.nodes.find((n) => n.id === "task:t1")?.status).toBe(
          "done",
        );
        expect(store.isBlockedByResyncFailure()).toBe(false);
        expect(qc.isFetching({ exact: true, queryKey: key })).toBe(0);
      });
    } finally {
      while (putSettlers.length > 0) {
        putSettlers.shift()!(413);
      }
      while (heldGets.length > 0) {
        heldGets.shift()!.resolve(baseSnap);
      }
      view.unmount();
    }
    await waitFor(() =>
      expect(peekOpsCanvasTenantSyncStore(qc, tenantId)).toBeUndefined(),
    );
    expect(
      (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
        .size,
    ).toBe(0);
  });

  it("[R30 F5] historical supersession epoch never misclassifies subsequent HTTP 500 failures or suppresses bounded status recovery", async () => {
    const tok0 = "5".repeat(64);
    const tok1 = "6".repeat(64);
    const tokFresh = "7".repeat(64);
    const tokAck = "8".repeat(64);
    const tenantId = "t_r30_f5_historical_supersession_not_500";
    const key = opsCanvasSnapshotQueryKey(tenantId);
    const qc = new QueryClient({
      defaultOptions: {
        queries: { gcTime: 60_000, retryDelay: 10 },
      },
    });
    const runtime = createTestTeamHubRuntime();
    const baseSnap = makePerfSnapshot();
    let getCount = 0;
    let holdNextGets = false;
    const heldGets: Array<{
      reject: (status: number) => void;
      resolve: (snap: OpsCanvasSnapshotResponse, etag: string) => void;
    }> = [];
    const putBodies: Array<
      OpsCanvasSnapshotResponse["layout"] & {
        readonly expectedConcurrencyToken?: string;
      }
    > = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () => {
        getCount += 1;
        if (!holdNextGets) {
          return new Response(
            JSON.stringify({
              ...baseSnap,
              revision: `rev-r30-f5-init-${getCount}`,
            }),
            {
              headers: {
                "Content-Type": "application/json",
                ETag: `"${tok0}"`,
              },
              status: 200,
            },
          );
        }
        return new Promise<Response>((resolve) => {
          heldGets.push({
            reject: (status) =>
              resolve(
                new Response(
                  JSON.stringify({
                    error: { code: "INTERNAL_ERROR", message: "boom" },
                  }),
                  {
                    headers: { "Content-Type": "application/json" },
                    status,
                  },
                ),
              ),
            resolve: (snap, etag) =>
              resolve(
                new Response(JSON.stringify(snap), {
                  headers: {
                    "Content-Type": "application/json",
                    ETag: `"${etag}"`,
                  },
                  status: 200,
                }),
              ),
          });
        });
      },
    );

    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/ops-canvas/layout",
      ({ body }) => {
        const parsed = body as OpsCanvasSnapshotResponse["layout"] & {
          readonly expectedConcurrencyToken?: string;
        };
        putBodies.push(parsed);
        return new Response(
          JSON.stringify({ ...parsed, updatedAt: "2026-12-30T00:15:00Z" }),
          {
            headers: {
              "Content-Type": "application/json",
              ETag: `"${tokAck}"`,
            },
            status: 200,
          },
        );
      },
    );

    const view = render(
      <QueryClientProvider client={qc}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <InterfaceContext.Provider
            value={
              { simple: false } as unknown as NonNullable<
                React.ContextType<typeof InterfaceContext>
              >
            }
          >
            <MemoryRouter initialEntries={[`/tenants/${tenantId}/studio`]}>
              <Routes>
                <Route
                  element={
                    <OpsCanvasView StudioApprovalDrawer={StubApprovalDrawer} />
                  }
                  path="/tenants/:tenantId/studio"
                />
              </Routes>
            </MemoryRouter>
          </InterfaceContext.Provider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    let nowSpy: { mockRestore(): void } | null = null;
    try {
      await waitFor(() =>
        expect(qc.getQueryData<OpsCanvasSnapshotResponse>(key)?.revision).toBe(
          "rev-r30-f5-init-1",
        ),
      );
      holdNextGets = true;

      // 1. Pre-PUT resync GET #2 fails 500 with work-items arriving -> arms bounded recovery GET #3
      const store = getOpsCanvasTenantSyncStore(qc, tenantId);
      store.markPendingResync();
      store.recordNodePos("room:r2", 590, 320);
      store.scheduleLayoutPut({
        client: runtime.client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        queryClient: qc,
        stageSize: { height: 760, width: 1200 },
      });
      await waitFor(() => expect(heldGets.length).toBe(1));
      act(() => {
        runtime.events.emitSignal({
          hint: { id: tenantId, resource: "work-items", tenant_id: tenantId },
          type: "resource.invalidated",
        });
      });
      act(() => {
        heldGets.shift()!.reject(500);
      });
      await waitFor(() => expect(store.isBlockedByResyncFailure()).toBe(true));

      // 2. Bounded recovery GET #3 starts; public ACK bumps writeEpoch; GET #3 resolves 200 ->
      //    sets supersession epoch=3 and starts current-epoch follow-up GET #4 (held)
      await waitFor(() => expect(heldGets.length).toBe(1), { timeout: 2000 });
      const liveCached = qc.getQueryData<OpsCanvasSnapshotResponse>(key)!;
      const publicAckedLayout = {
        ...liveCached.layout,
        nodes: {
          ...liveCached.layout.nodes,
          "task:t1": { height: 144, width: 300, x: 265, y: 80 },
        },
        updatedAt: "2026-12-30T00:14:10Z",
      };
      act(() => {
        commitPublicSaveOpsCanvasLayoutAck(qc, tenantId, {
          baseSnapshot: liveCached,
          layout: publicAckedLayout,
          parsedETag: { kind: "strong", token: tok1 },
        });
      });
      act(() => {
        heldGets
          .shift()!
          .resolve({ ...baseSnap, revision: "rev-r30-f5-superseded-3" }, tok0);
      });
      await waitFor(() => expect(heldGets.length).toBe(1), { timeout: 2000 });

      // 3. Past 2000ms cooldown while follow-up GET #4 is held, new edit starts waiting drainStandaloneResync
      const baseNow = Date.now();
      nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow + 2_500);
      store.recordNodePos("room:r2", 620, 320);
      store.scheduleLayoutPut({
        client: runtime.client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        queryClient: qc,
        stageSize: { height: 760, width: 1200 },
      });
      expect(store.isQueueBusy()).toBe(true);

      // 4. GET #4 fails 500 -> drain exits with failed (not misclassified as
      //    supersession from epoch 3) -> query retry GET #5 starts -> re-arm
      //    active waiting drain while GET #5 is held (store.isQueueBusy()===true)
      //    BEFORE emitting work-items so ordinary SSE debounce cannot mask the
      //    final-retry fallback branch -> GET #5 fails 500!
      act(() => {
        heldGets.shift()!.reject(500);
      });
      await waitFor(() => expect(heldGets.length).toBe(1), { timeout: 2000 });
      nowSpy.mockRestore();
      nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow + 5_500);
      store.scheduleLayoutPut({
        client: runtime.client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        queryClient: qc,
        stageSize: { height: 760, width: 1200 },
      });
      expect(store.isQueueBusy()).toBe(true);
      act(() => {
        runtime.events.emitSignal({
          hint: { id: tenantId, resource: "work-items", tenant_id: tenantId },
          type: "resource.invalidated",
        });
      });
      const getsBeforeRetry5Fail = getCount;
      act(() => {
        heldGets.shift()!.reject(500);
      });

      // 5. Waiting drain MUST NOT misclassify GET #5's 500 as supersession -> bounded status recovery GET #6 fires!
      await waitFor(() => expect(heldGets.length).toBe(1), { timeout: 2000 });
      expect(getCount).toBe(getsBeforeRetry5Fail + 1);
      expect(putBodies).toHaveLength(0);
      expect(store.isBlockedByResyncFailure()).toBe(true);

      // 6. Recovery GET #6 succeeds with a distinct persisted layout (grp_plain renamed) -> updates task:t1 status to done, clears write guard, commits room:r2=620!
      const freshRecoveredLayout = {
        ...publicAckedLayout,
        groups: publicAckedLayout.groups.map((g) =>
          g.id === "grp_plain" ? { ...g, label: "Plain Group Fresh" } : g,
        ),
        updatedAt: "2026-12-30T00:14:25Z",
      };
      act(() => {
        heldGets.shift()!.resolve(
          {
            ...baseSnap,
            layout: freshRecoveredLayout,
            nodes: baseSnap.nodes.map((n) =>
              n.id === "task:t1" ? { ...n, status: "done" } : n,
            ),
            revision: "rev-r30-f5-status-recovered",
          },
          tokFresh,
        );
      });

      await waitFor(() => expect(putBodies).toHaveLength(1), { timeout: 2000 });
      expect(putBodies[0]!.expectedConcurrencyToken).toBe(tokFresh);
      expect(putBodies[0]!.nodes["room:r2"]?.x).toBe(620);
      expect(putBodies[0]!.nodes["task:t1"]?.x).toBe(265);
      expect(
        putBodies[0]!.groups.find((g) => g.id === "grp_plain")?.label,
      ).toBe("Plain Group Fresh");
      await waitFor(() => {
        const cached = qc.getQueryData<OpsCanvasSnapshotResponse>(key);
        expect(cached?.revision).toBe("rev-r30-f5-status-recovered");
        expect(cached?.nodes.find((n) => n.id === "task:t1")?.status).toBe(
          "done",
        );
        expect(store.isBlockedByResyncFailure()).toBe(false);
        expect(store.isQueueBusy()).toBe(false);
      });
    } finally {
      nowSpy?.mockRestore();
      while (heldGets.length > 0) {
        heldGets.shift()!.resolve(baseSnap, tokFresh);
      }
      view.unmount();
    }
    await waitFor(() =>
      expect(peekOpsCanvasTenantSyncStore(qc, tenantId)).toBeUndefined(),
    );
    expect(
      (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
        .size,
    ).toBe(0);
  });

  it("[R31 P2-6] permanently superseded active visibility retry does not suppress bounded status recovery after newer guarded GET fails 500", async () => {
    const tenantId = "t_r31_p26_superseded_retry_no_suppress";
    const key = opsCanvasSnapshotQueryKey(tenantId);
    const qc = new QueryClient({
      defaultOptions: {
        queries: { gcTime: 60_000, retryDelay: 10 },
      },
    });
    const runtime = createTestTeamHubRuntime();
    const baseSnap = makePerfSnapshot();
    let getCount = 0;
    let holdNextGets = false;
    const heldGets: Array<{
      reject: (status: number) => void;
      resolve: (snap: OpsCanvasSnapshotResponse) => void;
    }> = [];
    const putSettlers: Array<(status: number) => void> = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () => {
        getCount += 1;
        if (!holdNextGets) {
          return new Response(
            JSON.stringify({
              ...baseSnap,
              revision: `rev-r31-p26-init-${getCount}`,
            }),
            { headers: { "Content-Type": "application/json" }, status: 200 },
          );
        }
        return new Promise<Response>((resolve) => {
          heldGets.push({
            reject: (status) =>
              resolve(
                new Response(
                  JSON.stringify({
                    error: { code: "INTERNAL_ERROR", message: "boom" },
                  }),
                  {
                    headers: { "Content-Type": "application/json" },
                    status,
                  },
                ),
              ),
            resolve: (snap) =>
              resolve(
                new Response(JSON.stringify(snap), {
                  headers: { "Content-Type": "application/json" },
                  status: 200,
                }),
              ),
          });
        });
      },
    );

    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/ops-canvas/layout",
      () =>
        new Promise<Response>((resolve) => {
          putSettlers.push((status) =>
            resolve(
              new Response(
                JSON.stringify({
                  error: {
                    code: "OPS_CANVAS_PAYLOAD_TOO_LARGE",
                    message: "too large",
                  },
                }),
                {
                  headers: { "Content-Type": "application/json" },
                  status,
                },
              ),
            ),
          );
        }),
    );

    const view = render(
      <QueryClientProvider client={qc}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <InterfaceContext.Provider
            value={
              { simple: false } as unknown as NonNullable<
                React.ContextType<typeof InterfaceContext>
              >
            }
          >
            <MemoryRouter initialEntries={[`/tenants/${tenantId}/studio`]}>
              <Routes>
                <Route
                  element={
                    <OpsCanvasView StudioApprovalDrawer={StubApprovalDrawer} />
                  }
                  path="/tenants/:tenantId/studio"
                />
              </Routes>
            </MemoryRouter>
          </InterfaceContext.Provider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    let nowSpy: { mockRestore(): void } | null = null;
    try {
      await waitFor(() =>
        expect(qc.getQueryData<OpsCanvasSnapshotResponse>(key)?.revision).toBe(
          "rev-r31-p26-init-1",
        ),
      );
      holdNextGets = true;

      // 1. Hold PUT active; emit ops-canvas + work-items; visibility GET attempt 1 fails 500 -> retry #3 held
      const store = getOpsCanvasTenantSyncStore(qc, tenantId);
      store.recordNodePos("task:t1", 195, 80);
      store.scheduleLayoutPut({
        client: runtime.client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        queryClient: qc,
        stageSize: { height: 760, width: 1200 },
      });
      await waitFor(() => expect(putSettlers.length).toBe(1));

      act(() => {
        runtime.events.emitSignal({
          hint: { id: tenantId, resource: "ops-canvas", tenant_id: tenantId },
          type: "resource.invalidated",
        });
        runtime.events.emitSignal({
          hint: { id: tenantId, resource: "work-items", tenant_id: tenantId },
          type: "resource.invalidated",
        });
      });

      void qc.invalidateQueries({ exact: true, queryKey: key });
      await waitFor(() => expect(heldGets.length).toBe(1));
      act(() => {
        heldGets.shift()!.reject(500);
      });
      await waitFor(() => expect(heldGets.length).toBe(1));
      expect(store.isBlockedByResyncFailure()).toBe(true);
      const retryGet3 = heldGets.shift()!;

      // 2. Extra layout invalidation pushes requiredResyncFetchEpoch = 4; PUT settles 413
      act(() => {
        runtime.events.emitSignal({
          hint: { id: tenantId, resource: "ops-canvas", tenant_id: tenantId },
          type: "resource.invalidated",
        });
      });
      act(() => {
        putSettlers.shift()!(413);
      });
      await waitFor(() => expect(store.isQueueBusy()).toBe(false));

      // 3. Past 2s cooldown while retry #3 is STILL held, fresh edit launches guarded GET #4 (latestActiveFetchEpoch = 4)
      const baseNow = Date.now();
      nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow + 2_500);
      store.recordNodePos("room:r2", 520, 320);
      store.scheduleLayoutPut({
        client: runtime.client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        queryClient: qc,
        stageSize: { height: 760, width: 1200 },
      });
      await waitFor(() => expect(heldGets.length).toBe(1), { timeout: 2000 });
      const guardedGet4 = heldGets.shift()!;

      // 4. Guarded GET #4 fails 500 -> MUST ignore permanently superseded retry #3 and schedule bounded recovery!
      const getsBefore4Fail = getCount;
      act(() => {
        guardedGet4.reject(500);
      });
      await waitFor(() => expect(heldGets.length).toBe(1), { timeout: 2000 });
      expect(getCount).toBe(getsBefore4Fail + 1);

      // 5. Superseded retry #3 fails 500 cleanly (ignored), then recovery GET #5 resolves with status "done"
      act(() => {
        retryGet3.reject(500);
      });
      act(() => {
        heldGets.shift()!.resolve({
          ...baseSnap,
          nodes: baseSnap.nodes.map((n) =>
            n.id === "task:t1" ? { ...n, status: "done" } : n,
          ),
          revision: "rev-r31-p26-status-recovered",
        });
      });

      await waitFor(() => {
        const cached = qc.getQueryData<OpsCanvasSnapshotResponse>(key);
        expect(cached?.revision).toBe("rev-r31-p26-status-recovered");
        expect(cached?.nodes.find((n) => n.id === "task:t1")?.status).toBe(
          "done",
        );
        expect(store.isBlockedByResyncFailure()).toBe(false);
        expect(qc.isFetching({ exact: true, queryKey: key })).toBe(0);
      });
    } finally {
      nowSpy?.mockRestore();
      while (putSettlers.length > 0) {
        putSettlers.shift()!(413);
      }
      while (heldGets.length > 0) {
        heldGets.shift()!.resolve(baseSnap);
      }
      view.unmount();
    }
    await waitFor(() =>
      expect(peekOpsCanvasTenantSyncStore(qc, tenantId)).toBeUndefined(),
    );
    expect(
      (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
        .size,
    ).toBe(0);
  });

  it("[R31 P2-7] replacement GET taking ownership mid-wait and completing with older writeEpoch triggers current-epoch follow-up and commits queued edit", async () => {
    const tok0 = "9".repeat(64);
    const tok1 = "a".repeat(64);
    const tokFresh = "b".repeat(64);
    const tokAck = "c".repeat(64);
    const tenantId = "t_r31_p27_replacement_get_mid_wait";
    const key = opsCanvasSnapshotQueryKey(tenantId);
    const qc = new QueryClient({
      defaultOptions: {
        queries: { gcTime: 60_000, retryDelay: 10 },
      },
    });
    const runtime = createTestTeamHubRuntime();
    const baseSnap = makePerfSnapshot();
    let getCount = 0;
    let holdNextGets = false;
    const heldGets: Array<{
      reject: (status: number) => void;
      resolve: (snap: OpsCanvasSnapshotResponse, etag: string) => void;
    }> = [];
    const putBodies: Array<
      OpsCanvasSnapshotResponse["layout"] & {
        readonly expectedConcurrencyToken?: string;
      }
    > = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      ({ request }) => {
        getCount += 1;
        if (!holdNextGets) {
          return new Response(
            JSON.stringify({
              ...baseSnap,
              revision: `rev-r31-p27-init-${getCount}`,
            }),
            {
              headers: {
                "Content-Type": "application/json",
                ETag: `"${tok0}"`,
              },
              status: 200,
            },
          );
        }
        return new Promise<Response>((resolve, reject) => {
          request.signal.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
          heldGets.push({
            reject: (status) =>
              resolve(
                new Response(
                  JSON.stringify({
                    error: { code: "INTERNAL_ERROR", message: "boom" },
                  }),
                  {
                    headers: { "Content-Type": "application/json" },
                    status,
                  },
                ),
              ),
            resolve: (snap, etag) =>
              resolve(
                new Response(JSON.stringify(snap), {
                  headers: {
                    "Content-Type": "application/json",
                    ETag: `"${etag}"`,
                  },
                  status: 200,
                }),
              ),
          });
        });
      },
    );

    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/ops-canvas/layout",
      ({ body }) => {
        const parsed = body as OpsCanvasSnapshotResponse["layout"] & {
          readonly expectedConcurrencyToken?: string;
        };
        putBodies.push(parsed);
        return new Response(
          JSON.stringify({ ...parsed, updatedAt: "2026-12-30T00:58:00Z" }),
          {
            headers: {
              "Content-Type": "application/json",
              ETag: `"${tokAck}"`,
            },
            status: 200,
          },
        );
      },
    );

    const view = render(
      <QueryClientProvider client={qc}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <InterfaceContext.Provider
            value={
              { simple: false } as unknown as NonNullable<
                React.ContextType<typeof InterfaceContext>
              >
            }
          >
            <MemoryRouter initialEntries={[`/tenants/${tenantId}/studio`]}>
              <Routes>
                <Route
                  element={
                    <OpsCanvasView StudioApprovalDrawer={StubApprovalDrawer} />
                  }
                  path="/tenants/:tenantId/studio"
                />
              </Routes>
            </MemoryRouter>
          </InterfaceContext.Provider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    let nowSpy: { mockRestore(): void } | null = null;
    try {
      await waitFor(() =>
        expect(qc.getQueryData<OpsCanvasSnapshotResponse>(key)?.revision).toBe(
          "rev-r31-p27-init-1",
        ),
      );
      holdNextGets = true;

      // 1. Pre-PUT resync GET #2 fails 500 with work-items -> arms bounded recovery GET #3
      const store = getOpsCanvasTenantSyncStore(qc, tenantId);
      store.markPendingResync();
      store.recordNodePos("room:r2", 590, 320);
      store.scheduleLayoutPut({
        client: runtime.client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        queryClient: qc,
        stageSize: { height: 760, width: 1200 },
      });
      await waitFor(() => expect(heldGets.length).toBe(1));
      act(() => {
        runtime.events.emitSignal({
          hint: { id: tenantId, resource: "work-items", tenant_id: tenantId },
          type: "resource.invalidated",
        });
      });
      act(() => {
        heldGets.shift()!.reject(500);
      });
      await waitFor(() => expect(store.isBlockedByResyncFailure()).toBe(true));

      // 2. Bounded recovery GET #3 starts
      await waitFor(() => expect(heldGets.length).toBe(1), { timeout: 2000 });
      heldGets.shift();

      // 3. Past 2s cooldown, second edit room:r2=630 starts standalone drain awaiting GET #3
      const baseNow = Date.now();
      nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow + 2_500);
      store.recordNodePos("room:r2", 630, 320);
      store.scheduleLayoutPut({
        client: runtime.client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        queryClient: qc,
        stageSize: { height: 760, width: 1200 },
      });
      expect(store.isQueueBusy()).toBe(true);

      // 4. Visibility-triggered replacement GET #4 starts and aborts GET #3 while waiter stays parked!
      void qc.refetchQueries(
        { exact: true, queryKey: key },
        { cancelRefetch: true },
      );
      await waitFor(() => expect(heldGets.length).toBe(1), { timeout: 2000 });
      const replacementGet4 = heldGets.shift()!;

      // 5. Public layout ACK bumps writeEpoch, then replacement GET #4 resolves 200 (older writeEpoch)
      const liveCached = qc.getQueryData<OpsCanvasSnapshotResponse>(key)!;
      const publicAckedLayout = {
        ...liveCached.layout,
        nodes: {
          ...liveCached.layout.nodes,
          "task:t1": { height: 144, width: 300, x: 275, y: 80 },
        },
        updatedAt: "2026-12-30T00:57:30Z",
      };
      act(() => {
        commitPublicSaveOpsCanvasLayoutAck(qc, tenantId, {
          baseSnapshot: liveCached,
          layout: publicAckedLayout,
          parsedETag: { kind: "strong", token: tok1 },
        });
      });
      act(() => {
        replacementGet4.resolve(
          { ...baseSnap, revision: "rev-r31-p27-replacement-4-old-epoch" },
          tok0,
        );
      });

      // 6. Drain MUST classify replacement GET #4 as superseded-by-write-epoch and trigger follow-up GET #5!
      await waitFor(() => expect(heldGets.length).toBe(1), { timeout: 2000 });
      expect(putBodies).toHaveLength(0);
      expect(store.isBlockedByResyncFailure()).toBe(true);

      // 7. Follow-up GET #5 resolves 200 with a distinct persisted layout (grp_plain renamed) and tokFresh -> clears write guard and commits room:r2=630!
      const freshFollowupLayout = {
        ...publicAckedLayout,
        groups: publicAckedLayout.groups.map((g) =>
          g.id === "grp_plain" ? { ...g, label: "Plain Group Fresh" } : g,
        ),
        updatedAt: "2026-12-30T00:57:45Z",
      };
      act(() => {
        heldGets.shift()!.resolve(
          {
            ...baseSnap,
            layout: freshFollowupLayout,
            revision: "rev-r31-p27-followup-5-fresh",
          },
          tokFresh,
        );
      });

      await waitFor(() => expect(putBodies).toHaveLength(1), { timeout: 2000 });
      expect(putBodies[0]!.expectedConcurrencyToken).toBe(tokFresh);
      expect(putBodies[0]!.nodes["room:r2"]?.x).toBe(630);
      expect(putBodies[0]!.nodes["task:t1"]?.x).toBe(275);
      expect(
        putBodies[0]!.groups.find((g) => g.id === "grp_plain")?.label,
      ).toBe("Plain Group Fresh");
      await waitFor(() => {
        expect(store.isBlockedByResyncFailure()).toBe(false);
        expect(store.isQueueBusy()).toBe(false);
      });
    } finally {
      nowSpy?.mockRestore();
      while (heldGets.length > 0) {
        heldGets.shift()!.resolve(baseSnap, tokFresh);
      }
      view.unmount();
    }
    await waitFor(() =>
      expect(peekOpsCanvasTenantSyncStore(qc, tenantId)).toBeUndefined(),
    );
    expect(
      (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
        .size,
    ).toBe(0);
  });

  it("[R35 P2-3] public useSaveOpsCanvasLayout returning first strong ETag during in-flight tokenless resync preserves queued store edit with guarded strong-token GET and zero unconditional PUTs", async () => {
    const tok1 = "e351".repeat(16);
    const tok2 = "e352".repeat(16);
    const tok3 = "e353".repeat(16);
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const key = opsCanvasSnapshotQueryKey(tenantId);
    const qc = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });

    const baseSnap: OpsCanvasSnapshotResponse = {
      conflicts: [],
      edges: [],
      generatedAt: "2026-12-30T03:35:00Z",
      handoffWires: [],
      layout: {
        groups: [],
        nodes: {
          "room:r2": { height: 144, width: 300, x: 400, y: 120 },
          "task:t1": { height: 144, width: 300, x: 100, y: 80 },
        },
        updatedAt: "2026-12-30T03:35:00Z",
        version: 1,
        viewMode: "topology",
        viewport: { x: 0, y: 0, zoom: 1 },
      },
      nodes: [
        {
          blockedBy: [],
          id: "task:t1",
          kind: "task",
          status: "working",
          summary: "",
          taskId: "t1",
          title: "Task 1",
          triggers: [],
          updatedAt: "2026-12-30T03:35:00Z",
        },
        {
          blockedBy: [],
          id: "room:r2",
          kind: "room",
          roomId: "r2",
          status: "waiting",
          summary: "",
          title: "Room 2",
          triggers: [],
          updatedAt: "2026-12-30T03:35:00Z",
        },
      ],
      queueRules: [],
      revision: "rev-r35-p2-3-base",
      zones: [],
    };

    const store = getOpsCanvasTenantSyncStore(qc, tenantId);
    const unsub = store.subscribe(() => {});
    const t0 = store.beginAuthoritativeSnapshotFetch();
    const norm0 = store.ingestAuthoritativeSnapshot(baseSnap, t0, {
      concurrencyToken: null,
      etagState: { kind: "absent" },
    });
    store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
    qc.setQueryData(key, norm0);

    let getCalls = 0;
    let resolveTokenlessGet1!: (res: Response) => void;
    const putRecords: Array<{
      readonly body: OpsCanvasSnapshotResponse["layout"] & {
        readonly expectedConcurrencyToken?: string;
      };
      readonly source: "public" | "store";
    }> = [];
    const storeErrors: Array<{ code: string }> = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () => {
        getCalls += 1;
        if (getCalls === 1) {
          return new Promise<Response>((resolve) => {
            resolveTokenlessGet1 = resolve;
          });
        }
        return new Response(
          JSON.stringify({
            ...norm0,
            layout: {
              ...norm0.layout,
              nodes: {
                ...norm0.layout.nodes,
                "room:r2": { height: 144, width: 300, x: 460, y: 120 },
              },
            },
            revision: "rev-r35-p2-3-strong-get2",
          }),
          {
            headers: {
              "Content-Type": "application/json",
              ETag: `"${tok2}"`,
            },
            status: 200,
          },
        );
      },
    );

    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/ops-canvas/layout",
      ({ body }) => {
        const parsed = body as OpsCanvasSnapshotResponse["layout"] & {
          readonly expectedConcurrencyToken?: string;
        };
        const isPublicHookCall = parsed.nodes?.["task:t1"]?.x !== 340;
        putRecords.push({
          body: parsed,
          source: isPublicHookCall ? "public" : "store",
        });
        const responseTok = isPublicHookCall ? tok1 : tok3;
        return new Response(
          JSON.stringify({
            ...parsed,
            updatedAt: "2026-12-30T03:35:10Z",
          }),
          {
            headers: {
              "Content-Type": "application/json",
              ETag: `"${responseTok}"`,
            },
            status: 200,
          },
        );
      },
    );

    let triggerPublicSave!: () => Promise<unknown>;
    function PublicSaveHarness() {
      const saveMutation = useSaveOpsCanvasLayout(tenantId);
      triggerPublicSave = () =>
        saveMutation.mutateAsync({
          groups: [],
          nodes: {
            ...norm0.layout.nodes,
            "room:r2": { height: 144, width: 300, x: 460, y: 120 },
          },
          version: 1,
          viewMode: "topology",
          viewport: { x: 0, y: 0, zoom: 1 },
        });
      return null;
    }

    const view = render(
      <QueryClientProvider client={qc}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <PublicSaveHarness />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    try {
      // 1. Stage store local edit X starting a tokenless pre-PUT resync GET (held)
      store.markPendingResync();
      store.recordNodePos("task:t1", 340, 80);
      store.scheduleLayoutPut({
        client: runtime.client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => storeErrors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });
      await waitFor(() => expect(Boolean(resolveTokenlessGet1)).toBe(true));

      // 2. Real public useSaveOpsCanvasLayout returns the tenant's first strong ETag (tok1)
      await act(async () => {
        await triggerPublicSave();
      });

      // 3. Held tokenless resync GET #1 now settles with NO ETag
      act(() => {
        resolveTokenlessGet1(
          new Response(
            JSON.stringify({
              ...norm0,
              revision: "rev-r35-p2-3-tokenless-get1",
            }),
            {
              headers: { "Content-Type": "application/json" },
              status: 200,
            },
          ),
        );
      });

      // 4. Store MUST run guarded strong GET #2 (tok2) and commit edit X under tok2!
      await waitFor(() => {
        expect(putRecords.filter((r) => r.source === "store").length).toBe(1);
        expect(store.isQueueBusy()).toBe(false);
      });

      const storePuts = putRecords.filter((r) => r.source === "store");
      expect(getCalls).toBe(2);
      expect(storeErrors).toHaveLength(0);
      expect(storePuts).toHaveLength(1);
      expect(storePuts[0]!.body.expectedConcurrencyToken).toBe(tok2);
      expect(storePuts[0]!.body.nodes?.["task:t1"]?.x).toBe(340);
      expect(
        qc.getQueryData<OpsCanvasSnapshotResponse>(key)?.layout.nodes?.[
          "task:t1"
        ]?.x,
      ).toBe(340);
    } finally {
      view.unmount();
      unsub();
    }
    await waitFor(() =>
      expect(peekOpsCanvasTenantSyncStore(qc, tenantId)).toBeUndefined(),
    );
    expect(
      (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
        .size,
    ).toBe(0);
  });
});
