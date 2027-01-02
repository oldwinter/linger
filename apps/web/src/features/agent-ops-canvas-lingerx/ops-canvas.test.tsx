import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Link, MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LiveStudioPage } from "@/features/live-studio/live-studio-page";
import type { StudioApprovalDrawer } from "@/features/live-studio/studio-approval-drawer";
import { needsYouInboxQueryKey } from "@/features/rooms/action-center/use-needs-you-inbox";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { translate } from "@/i18n/language";
import { defineGlobalProperty } from "@/test/global-properties";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { formatOpsCanvasError } from "./ops-canvas-handoff-model";
import {
  detectLocalCycle,
  generateQueueOperationId,
  isCompletableNodeKind,
  mergeNodeGeometries,
  prepareLayoutUpdatePayload,
  truncateCodePoints,
} from "./ops-canvas-model";
import {
  OPS_CANVAS_COORD_MAX,
  OPS_CANVAS_COORD_MIN,
  OPS_CANVAS_GROUP_MAX_SIZE,
  OPS_CANVAS_GROUP_MIN_SIZE,
  OPS_CANVAS_NODE_MAX_SIZE,
  OPS_CANVAS_NODE_MIN_SIZE,
  OPS_CANVAS_UI_ZOOM_MAX,
  OPS_CANVAS_UI_ZOOM_MIN,
  clampGroupGeometry,
  clampNodeGeometry,
  clampViewportForApi,
  clampViewportForUi,
} from "./ops-canvas-viewport";
import type {
  ObsidianJsonCanvasDocument,
  OpsCanvasErrorCode,
  OpsCanvasNode,
  OpsCanvasSnapshotResponse,
} from "./ops-canvas-types";
import OpsCanvasView from "./ops-canvas-view";
import type { ComponentProps } from "react";

let visibilityStateValue: DocumentVisibilityState = "visible";
let mobileMatchMedia = false;

function mockMatchMedia(isMobile: boolean) {
  mobileMatchMedia = isMobile;
  defineGlobalProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn((query: string) => ({
      addEventListener: vi.fn(),
      addListener: vi.fn(),
      dispatchEvent: vi.fn(),
      matches: query.includes("max-width: 767.98px") ? mobileMatchMedia : false,
      media: query,
      onchange: null,
      removeEventListener: vi.fn(),
      removeListener: vi.fn(),
    })),
  });
}

function makeRichSnapshot(
  overrides: Partial<OpsCanvasSnapshotResponse> = {},
): OpsCanvasSnapshotResponse {
  return {
    conflicts: [
      {
        conflictId: "conf-1",
        nodeA: "task:wi-1",
        nodeB: "task:wi-2",
        reasonKind: "workspace_overlap",
        resourceKey: "comp-1:grant-main",
        severity: "critical",
      },
    ],
    edges: [
      {
        fromNodeId: "room:room-1",
        id: "edge:contains:room-1->agent-1",
        kind: "contains",
        toNodeId: "agent:agent-1",
      },
      {
        fromNodeId: "room:room-1",
        id: "edge:side:room-1->side-1",
        kind: "side_chat_of",
        toNodeId: "side_chat:side-1",
      },
      {
        fromNodeId: "approval:dec-1",
        id: "edge:appr:dec-1->task-2",
        kind: "approval_for",
        toNodeId: "task:wi-2",
      },
      {
        fromNodeId: "task:wi-1",
        id: "edge:conflict:wi-1->wi-2",
        kind: "conflict",
        toNodeId: "task:wi-2",
      },
    ],
    generatedAt: "2026-12-26T09:00:00Z",
    layout: {
      groups: [
        {
          height: 300,
          id: "grp-release",
          label: "Release Train",
          nodeIds: [],
          width: 440,
          x: -20,
          y: -40,
        },
      ],
      nodes: {
        "agent:agent-1": { height: 144, width: 300, x: 400, y: 0 },
        "approval:dec-1": { height: 144, width: 300, x: 800, y: 0 },
        "automation:rtn-1": { height: 144, width: 300, x: 800, y: 200 },
        "room:room-1": { height: 144, width: 300, x: 0, y: 0 },
        "side_chat:side-1": { height: 144, width: 300, x: 0, y: 200 },
        "task:wi-1": { height: 144, width: 300, x: 400, y: 200 },
        "task:wi-2": { height: 144, width: 300, x: 400, y: 400 },
      },
      updatedAt: "2026-12-26T09:00:00Z",
      version: 1,
      viewMode: "topology",
      viewport: { x: 40, y: 40, zoom: 1 },
    },
    nodes: [
      {
        blockedBy: [],
        id: "room:room-1",
        kind: "room",
        roomId: "room-1",
        runId: "th_run_room_01",
        status: "working",
        summary: "Running git worktree sync in daemon",
        title: "Release Room",
        triggers: [],
        updatedAt: "2026-12-26T09:00:00Z",
      },
      {
        blockedBy: [],
        id: "side_chat:side-1",
        kind: "side_chat",
        parentRoomId: "room-1",
        roomId: "side-1",
        status: "waiting",
        summary: "Side discussion ready",
        title: "Hotfix Side Chat",
        triggers: [],
        updatedAt: "2026-12-26T09:00:00Z",
      },
      {
        agentId: "agent-1",
        blockedBy: [],
        id: "agent:agent-1",
        kind: "agent",
        roomId: "room-1",
        runId: "th_run_agent_01",
        status: "working",
        summary: "Checking build logs",
        title: "Builder Alpha",
        triggers: [],
        updatedAt: "2026-12-26T09:00:00Z",
      },
      {
        agentId: "agent-1",
        blockedBy: [],
        id: "task:wi-1",
        kind: "task",
        roomId: "room-1",
        runId: "th_run_task_01",
        status: "working",
        summary: "Preparing deployment checklist",
        taskId: "wi-1",
        title: "Ship Wave A1",
        triggers: [],
        updatedAt: "2026-12-26T09:00:00Z",
      },
      {
        agentId: "agent-1",
        approvalId: "dec-1",
        blockedBy: ["approval:dec-1"],
        id: "task:wi-2",
        kind: "task",
        roomId: "room-1",
        runId: "th_run_task_02",
        status: "needs_you",
        summary: "Waiting for approval to proceed",
        taskId: "wi-2",
        title: "Publish Release Notes",
        triggers: [],
        updatedAt: "2026-12-26T09:00:00Z",
      },
      {
        agentId: "agent-1",
        approvalId: "dec-1",
        blockedBy: [],
        id: "approval:dec-1",
        kind: "approval",
        roomId: "room-1",
        status: "needs_you",
        summary: "Confirm action",
        taskId: "wi-2",
        title: "Release Confirmation",
        triggers: [],
        updatedAt: "2026-12-26T09:00:00Z",
      },
      {
        agentId: "agent-1",
        automationId: "rtn-1",
        blockedBy: [],
        id: "automation:rtn-1",
        kind: "automation",
        roomId: "room-1",
        status: "waiting",
        summary: "Scheduled daily summary",
        title: "Nightly Digest",
        triggers: [{ source: "schedule:daily" }],
        updatedAt: "2026-12-26T09:00:00Z",
      },
    ],
    queueRules: [],
    revision: "rev_001",
    ...overrides,
  };
}

function StubApprovalDrawer({
  agent,
  onClose,
  onDecisionResolved,
}: ComponentProps<typeof StudioApprovalDrawer>) {
  return (
    <div data-testid="stub-approval-drawer" role="dialog">
      <span>
        {agent.display_name} · {agent.decision_id}
      </span>
      <button
        onClick={() => onDecisionResolved(agent.display_name)}
        type="button"
      >
        Approve stub
      </button>
      <button onClick={onClose} type="button">
        Close stub
      </button>
    </div>
  );
}

function renderCanvas(options?: {
  runtime?: ReturnType<typeof createTestTeamHubRuntime>;
  simple?: boolean;
  initialEntry?: string;
  useLiveStudioPage?: boolean;
}) {
  const runtime = options?.runtime ?? createTestTeamHubRuntime();
  const tenantId = runtime.seed.tenant.id;
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const initialEntry = options?.initialEntry ?? `/t/${tenantId}/studio#canvas`;
  const simple = options?.simple ?? true;

  const ui = (
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <InterfaceContext.Provider
          value={
            {
              simple,
            } as unknown as NonNullable<
              React.ContextType<typeof InterfaceContext>
            >
          }
        >
          <MemoryRouter initialEntries={[initialEntry]}>
            <Routes>
              <Route
                element={
                  options?.useLiveStudioPage ? (
                    <LiveStudioPage />
                  ) : (
                    <OpsCanvasView StudioApprovalDrawer={StubApprovalDrawer} />
                  )
                }
                path="/t/:tenantId/studio"
              />
              <Route
                element={<div data-testid="room-chat-route">Room Chat</div>}
                path="/t/:tenantId/rooms/:roomId/chat"
              />
            </Routes>
          </MemoryRouter>
        </InterfaceContext.Provider>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>
  );

  const view = render(ui);
  return { queryClient, runtime, tenantId, view };
}

describe("Agent Ops Canvas (Track A Wave A1)", () => {
  beforeEach(() => {
    visibilityStateValue = "visible";
    defineGlobalProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibilityStateValue,
    });
    mockMatchMedia(false);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("routes seamlessly between /studio (2D), #canvas, and preserves the 3D entry link", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/ops-canvas/snapshot", () =>
      makeRichSnapshot({ conflicts: [] }),
    );
    runtime.server.on("GET", "/v0/tenants/{tenantId}/studio/snapshot", () => ({
      agents: [],
      generated_at: "2026-12-26T09:00:00Z",
      handoff_edges: [],
      studio_lighting: "day",
    }));
    runtime.server.on("GET", "/v0/tenants/{tenantId}/studio/timelapse", () => ({
      events: [],
      redacted: true,
      summary: {
        active_duration_sec: 0,
        completed_work_items: 0,
        local_savings_usd: 0,
        look_around_sweeps: 0,
        merged_prs: 0,
        quota_waits: 0,
      },
      window_end: "2026-12-26T09:00:00Z",
      window_start: "2026-12-26T00:00:00Z",
    }));

    const { tenantId } = renderCanvas({
      initialEntry: `/t/${runtime.seed.tenant.id}/studio`,
      runtime,
      useLiveStudioPage: true,
    });

    expect(await screen.findByTestId("live-studio-page")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /^3D/ })).toHaveAttribute(
      "href",
      `/t/${tenantId}/studio#tower`,
    );

    fireEvent.click(screen.getByRole("link", { name: /Canvas/ }));
    expect(await screen.findByTestId("ops-canvas-stage")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("link", { name: "2D" }));
    expect(await screen.findByTestId("live-studio-page")).toBeInTheDocument();
  });

  it("switches semantic zoom tiers (<0.65 compact vs >=0.65 detail), culls 200 nodes via AABB, and clamps bounds", async () => {
    // 1. Pure viewport & payload clamping + prototype-pollution safety
    expect(
      clampNodeGeometry({
        height: 99_999,
        width: 5,
        x: -2_000_000,
        y: 2_000_000,
      }),
    ).toEqual({
      height: OPS_CANVAS_NODE_MAX_SIZE,
      width: OPS_CANVAS_NODE_MIN_SIZE,
      x: OPS_CANVAS_COORD_MIN,
      y: OPS_CANVAS_COORD_MAX,
    });
    expect(
      clampGroupGeometry({
        height: 10,
        id: "g1",
        label: "G",
        width: 99_999,
        x: 0,
        y: 0,
      }),
    ).toMatchObject({
      height: OPS_CANVAS_GROUP_MIN_SIZE,
      width: OPS_CANVAS_GROUP_MAX_SIZE,
    });
    expect(clampViewportForUi({ x: 0, y: 0, zoom: 5 }).zoom).toBe(
      OPS_CANVAS_UI_ZOOM_MAX,
    );
    expect(clampViewportForUi({ x: 0, y: 0, zoom: 0.01 }).zoom).toBe(
      OPS_CANVAS_UI_ZOOM_MIN,
    );
    expect(clampViewportForApi({ x: 0, y: 0, zoom: 12 }).zoom).toBe(8);

    // Prototype pollution safety on mergeNodeGeometries & prepareLayoutUpdatePayload
    const evilPersisted = JSON.parse(
      '{"__proto__":{"x":1,"y":2,"width":300,"height":144},"constructor":{"x":10,"y":20,"width":300,"height":144},"task:a":{"x":50,"y":60,"width":300,"height":144}}',
    ) as Record<
      string,
      { x: number; y: number; width: number; height: number }
    >;
    const merged = mergeNodeGeometries(
      [
        {
          blockedBy: [],
          id: "task:a",
          kind: "task",
          status: "working",
          summary: "",
          title: "A",
          triggers: [],
          updatedAt: "2026-12-26T09:00:00Z",
        },
      ],
      [],
      [],
      evilPersisted,
      "topology",
    );
    expect(merged.get("task:a")?.x).toBe(50);
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();

    const dedupMap = new Map([
      [" task:a ", { height: 144, width: 300, x: 10, y: 20 }],
      ["task:a", { height: 144, width: 300, x: 99, y: 99 }],
    ]);
    const prepared = prepareLayoutUpdatePayload(
      dedupMap,
      [],
      { x: 0, y: 0, zoom: 1 },
      "topology",
    );
    expect(prepared.ok).toBe(true);
    if (prepared.ok) {
      expect(Object.getPrototypeOf(prepared.payload.nodes)).toBeNull();
      expect(Object.keys(prepared.payload.nodes)).toEqual(["task:a"]);
    }

    // 2. 200-node AABB viewport culling & semantic zoom rendering
    const manyNodes: OpsCanvasNode[] = [];
    const manyGeom: Record<
      string,
      { x: number; y: number; width: number; height: number }
    > = {};
    for (let i = 0; i < 200; i += 1) {
      const id = `task:bulk-${i}`;
      const col = i % 20;
      const row = Math.floor(i / 20);
      manyNodes.push({
        blockedBy: [],
        id,
        kind: "task",
        status: "working",
        summary: `Task ${i}`,
        title: `Task ${i}`,
        triggers: [],
        updatedAt: "2026-12-26T09:00:00Z",
      });
      manyGeom[id] = {
        height: 144,
        width: 300,
        x: col * 380,
        y: row * 220,
      };
    }

    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/ops-canvas/snapshot", () =>
      makeRichSnapshot({
        conflicts: [],
        edges: [],
        layout: {
          groups: [],
          nodes: manyGeom,
          updatedAt: "2026-12-26T09:00:00Z",
          version: 1,
          viewMode: "topology",
          viewport: { x: 0, y: 0, zoom: 1 },
        },
        nodes: manyNodes,
      }),
    );

    const { view } = renderCanvas({ runtime });
    await screen.findByTestId("ops-canvas-stage");

    const renderedNodes = view.container.querySelectorAll("[data-ops-node-id]");
    expect(renderedNodes.length).toBeGreaterThan(0);
    expect(renderedNodes.length).toBeLessThanOrEqual(40);
    expect(renderedNodes[0]).toHaveAttribute("data-ops-node-tier", "detail");

    // Zoom out below 0.65 -> switches to compact traffic-light pill tier
    const zoomOutBtn = screen.getByTestId("ops-canvas-zoom-out");
    for (let step = 0; step < 5; step += 1) {
      fireEvent.click(zoomOutBtn);
    }
    await waitFor(() => {
      const compactNode = view.container.querySelector("[data-ops-node-id]");
      expect(compactNode).toHaveAttribute("data-ops-node-tier", "compact");
    });
  });

  it("supports Red-Light Flight, in-place StudioApprovalDrawer resolution, and auto-close on external inbox resolution", async () => {
    const runtime = createTestTeamHubRuntime();
    let snapshotFetches = 0;
    let currentSnapshot = makeRichSnapshot({ conflicts: [] });

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () => {
        snapshotFetches += 1;
        return currentSnapshot;
      },
    );

    renderCanvas({ runtime });
    await screen.findByTestId("ops-canvas-stage");

    // Trigger Red-Light Flight via keyboard shortcut N
    fireEvent.keyDown(window, { key: "n" });
    expect(
      await screen.findByTestId("stub-approval-drawer"),
    ).toBeInTheDocument();

    const fetchesBefore = snapshotFetches;
    fireEvent.click(screen.getByRole("button", { name: "Approve stub" }));
    await waitFor(() => {
      expect(screen.queryByTestId("stub-approval-drawer")).toBeNull();
      expect(snapshotFetches).toBeGreaterThan(fetchesBefore);
    });

    // Re-open drawer, then resolve externally via SSE snapshot update -> auto-closes
    fireEvent.click(screen.getByTestId("ops-canvas-red-light-flight"));
    expect(
      await screen.findByTestId("stub-approval-drawer"),
    ).toBeInTheDocument();

    currentSnapshot = makeRichSnapshot({
      conflicts: [],
      nodes: currentSnapshot.nodes.map((n) =>
        n.id === "task:wi-2"
          ? { ...n, status: "working" }
          : n.id === "approval:dec-1"
            ? { ...n, kind: "task", status: "done" }
            : n,
      ),
      revision: "rev_002",
    });

    act(() => {
      runtime.events.emitSignal({
        hint: {
          id: runtime.seed.tenant.id,
          resource: "ops-canvas",
          tenant_id: runtime.seed.tenant.id,
        },
        type: "resource.invalidated",
      });
    });

    await waitFor(() => {
      expect(screen.queryByTestId("stub-approval-drawer")).toBeNull();
    });
  });

  it("enforces completable ports, local cycle pre-check, all 14 error codes, conflict queue-after, cancel, groups, room preview, and .canvas export", async () => {
    // 1. Completable kinds & OpenAPI operationId pattern
    expect(isCompletableNodeKind("task")).toBe(true);
    expect(isCompletableNodeKind("agent")).toBe(true);
    expect(isCompletableNodeKind("automation")).toBe(true);
    expect(isCompletableNodeKind("room")).toBe(false);
    expect(isCompletableNodeKind("side_chat")).toBe(false);
    expect(isCompletableNodeKind("approval")).toBe(false);
    expect(generateQueueOperationId()).toMatch(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);

    // 2. Local BFS self & multi-hop cycle pre-check
    expect(detectLocalCycle([], [], "task:a", "task:a")).toEqual({
      kind: "self",
    });
    const cycleRes = detectLocalCycle(
      [
        {
          fromNodeId: "task:a",
          id: "e1",
          kind: "queued_after",
          toNodeId: "task:b",
        },
        {
          fromNodeId: "task:b",
          id: "e2",
          kind: "queued_after",
          toNodeId: "task:c",
        },
      ],
      [],
      "task:c",
      "task:a",
    );
    expect(cycleRes?.kind).toBe("cycle");

    // 3. All 14 Track B1 error codes map cleanly without raw code leaks
    const allCodes: OpsCanvasErrorCode[] = [
      "OPS_CANVAS_SELF_DEPENDENCY",
      "OPS_CANVAS_DEPENDENCY_CYCLE",
      "IDEMPOTENCY_KEY_REUSED",
      "OPS_CANVAS_DUPLICATE_QUEUE_RULE",
      "OPS_CANVAS_RULE_ALREADY_DISPATCHED",
      "OPS_CANVAS_QUEUE_LIMIT_EXCEEDED",
      "OPS_CANVAS_NODE_NOT_FOUND",
      "OPS_CANVAS_RULE_NOT_FOUND",
      "OPS_CANVAS_PAYLOAD_TOO_LARGE",
      "OPS_CANVAS_LAYOUT_LIMIT_EXCEEDED",
      "INVALID_REQUEST",
      "UNAUTHENTICATED",
      "NOT_FOUND",
      "OPS_CANVAS_UNAVAILABLE",
    ];
    for (const code of allCodes) {
      const msg = formatOpsCanvasError(
        { code, detailReason: "A -> B -> A" },
        translate,
      );
      expect(msg.length).toBeGreaterThan(8);
      expect(msg).not.toContain(code);
    }

    // 4. Live UI interactions: ports, conflict queue-after, cancel queue, room preview, export
    const runtime = createTestTeamHubRuntime();
    let createdRules: OpsCanvasSnapshotResponse["queueRules"] = [];
    const cancelledRuleIds: string[] = [];
    let roomMessagesFetches = 0;

    runtime.server.on("GET", "/v0/tenants/{tenantId}/ops-canvas/snapshot", () =>
      makeRichSnapshot({ queueRules: createdRules }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/ops-canvas/queue-after",
      ({ body }) => {
        const req = body as {
          operationId: string;
          waitForNodeId: string;
          queuedNodeId: string;
        };
        const rule = {
          createdAt: "2026-12-26T09:05:00Z",
          operationId: req.operationId,
          queuedNodeId: req.queuedNodeId,
          ruleId: "qrule_1",
          status: "queued" as const,
          updatedAt: "2026-12-26T09:05:00Z",
          waitForNodeId: req.waitForNodeId,
        };
        createdRules = [rule];
        return Response.json(
          { idempotentReplay: false, rule },
          { status: 201 },
        );
      },
    );
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/ops-canvas/queue-after/{ruleId}",
      ({ params }) => {
        const ruleId = params.ruleId ?? "";
        cancelledRuleIds.push(ruleId);
        createdRules = [];
        return {
          cancelledAt: "2026-12-26T09:06:00Z",
          rule: {
            createdAt: "2026-12-26T09:05:00Z",
            operationId: "op-1",
            queuedNodeId: "task:wi-2",
            ruleId,
            status: "cancelled" as const,
            updatedAt: "2026-12-26T09:06:00Z",
            waitForNodeId: "task:wi-1",
          },
          ruleId,
          status: "cancelled" as const,
        };
      },
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/ops-canvas/layout",
      ({ body }) => ({
        ...(body as OpsCanvasSnapshotResponse["layout"]),
        updatedAt: "2026-12-26T09:07:00Z",
        version: 1,
        viewMode: "topology",
      }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/export.canvas",
      () =>
        ({
          edges: [],
          nodes: [
            {
              height: 144,
              id: "task:wi-1",
              text: "## Ship Wave A1",
              type: "text",
              width: 300,
              x: 0,
              y: 0,
            },
          ],
        }) satisfies ObsidianJsonCanvasDocument,
    );
    runtime.server.on("GET", "/v0/rooms/{roomId}/messages", () => {
      roomMessagesFetches += 1;
      return {
        items: [
          {
            attachments: [],
            author: {
              display_name: "Builder Alpha",
              id: "agent-1",
              kind: "agent",
              tenant_id: runtime.seed.tenant.id,
            },
            created_at: "2026-12-26T09:00:00Z",
            id: "msg-1",
            message_kind: "conversation",
            raw_message: "Latest status update from room",
            room_id: "room-1",
            room_seq: 1,
            segments: [
              { text: "Latest status update from room", type: "text" },
            ],
            tenant_id: runtime.seed.tenant.id,
          },
        ],
        page: { has_more: false },
        snapshot_room_seq: 1,
      };
    });

    const createObjectUrlSpy = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:ops-canvas-test");
    const revokeObjectUrlSpy = vi
      .spyOn(URL, "revokeObjectURL")
      .mockImplementation(() => undefined);
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => undefined);

    renderCanvas({ runtime });
    // Conflict radar starts cleanly collapsed as a bottom-left corner pill
    // so it never covers underlying card action buttons; clicking expands it.
    fireEvent.click(await screen.findByTestId("ops-canvas-conflict-toggle"));
    await screen.findByTestId("ops-canvas-conflict-radar");

    // Ports on all connectable nodes (task, agent, automation, room, side_chat), never on approval
    expect(screen.getByTestId("ops-canvas-port-task:wi-1")).toBeInTheDocument();
    expect(
      screen.getByTestId("ops-canvas-port-agent:agent-1"),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("ops-canvas-port-automation:rtn-1"),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("ops-canvas-port-room:room-1"),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("ops-canvas-port-side_chat:side-1"),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("ops-canvas-port-approval:dec-1")).toBeNull();

    // Zero eager Room message fetches before expanding
    expect(roomMessagesFetches).toBe(0);
    fireEvent.click(
      screen.getByTestId("ops-canvas-preview-toggle-room:room-1"),
    );
    expect(
      await screen.findByText(/Latest status update from room/),
    ).toBeInTheDocument();
    expect(roomMessagesFetches).toBe(1);

    // One-click conflict queue-after + inline cancel
    fireEvent.click(screen.getByTestId("ops-canvas-conflict-queue-conf-1"));
    expect(
      await screen.findByTestId("ops-canvas-cancel-queue-qrule_1"),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("ops-canvas-cancel-queue-qrule_1"));
    await waitFor(() => {
      expect(cancelledRuleIds).toEqual(["qrule_1"]);
    });

    // Delete empty group
    expect(
      screen.getByTestId("ops-canvas-group-grp-release"),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("ops-canvas-group-delete-grp-release"));
    expect(screen.queryByTestId("ops-canvas-group-grp-release")).toBeNull();

    // Export .canvas downloads and revokes blob URL immediately
    fireEvent.click(screen.getByTestId("ops-canvas-export"));
    await waitFor(() => {
      expect(createObjectUrlSpy).toHaveBeenCalledTimes(1);
      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(revokeObjectUrlSpy).toHaveBeenCalledWith("blob:ops-canvas-test");
    });
  });

  it("enforces Everyday zero-jargon vs Engineering detail, surrogate-safe truncation, and zh-CN glossary compliance", async () => {
    // Surrogate-pair safe O(n) truncation
    const emojiTitle = "\u{1F680}\u{1F680}\u{1F680}\u{1F680}\u{1F680}";
    expect(truncateCodePoints(emojiTitle, 3)).toBe(
      "\u{1F680}\u{1F680}\u{1F680}\u2026",
    );

    // zh-CN shard glossary compliance (zero forbidden Chinese terms)
    const zhShardPath = path.resolve(
      import.meta.dirname,
      "../../i18n/locales/lingerx/agent-ops-canvas.zh-CN.json",
    );
    const zhRaw = readFileSync(zhShardPath, "utf8");
    const forbidden = [
      /\u667a\u80fd\u4f53/u,
      /\u623f\u95f4/u,
      /\u4f8b\u7a0b/u,
      /\u4f8b\u884c/u,
      /\u5b9a\u65f6\u4efb\u52a1/u,
      /\u60a8/u,
      /\.\.\./u,
    ];
    for (const pattern of forbidden) {
      expect(zhRaw).not.toMatch(pattern);
    }

    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/ops-canvas/snapshot", () =>
      makeRichSnapshot(),
    );

    // Everyday mode hides runId, resourceKey, workspace_overlap, and jargon summary
    const everyday = renderCanvas({ runtime, simple: true });
    fireEvent.click(await screen.findByTestId("ops-canvas-conflict-toggle"));
    await screen.findByTestId("ops-canvas-conflict-radar");
    expect(screen.getByTestId("ops-canvas-workspace")).toHaveAttribute(
      "data-ops-mode",
      "everyday",
    );
    expect(screen.getByText("Task Canvas")).toBeInTheDocument();
    expect(screen.queryByText(/th_run_/)).toBeNull();
    expect(screen.queryByText(/workspace_overlap/)).toBeNull();
    expect(screen.queryByText(/comp-1:grant-main/)).toBeNull();
    expect(screen.queryByText(/git worktree/)).toBeNull();
    everyday.view.unmount();

    // Engineering mode shows Ops Canvas title, runId, reasonKind, and resourceKey
    renderCanvas({ runtime, simple: false });
    fireEvent.click(await screen.findByTestId("ops-canvas-conflict-toggle"));
    await screen.findByTestId("ops-canvas-conflict-radar");
    expect(screen.getByText("Ops Canvas")).toBeInTheDocument();
    expect(screen.getByText(/workspace_overlap/)).toBeInTheDocument();
    expect(screen.getByText(/comp-1:grant-main/)).toBeInTheDocument();
    expect(screen.getAllByText(/Run th_run_/).length).toBeGreaterThan(0);
  });

  it("falls back to read-only legacy view on 503, isolates tenant switches, pauses SSE while hidden, and renders mobile outline < 768px", async () => {
    // 1. 503 OPS_CANVAS_UNAVAILABLE read-only fallback
    const fallbackRuntime = createTestTeamHubRuntime();
    fallbackRuntime.server.allowUnhandledRoutes();
    fallbackRuntime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () =>
        teamHubErrorResponse(
          503,
          "OPS_CANVAS_UNAVAILABLE",
          "Ops canvas temporarily unavailable",
        ),
    );
    const fallbackView = renderCanvas({ runtime: fallbackRuntime });
    expect(
      await screen.findByTestId("ops-canvas-fallback-banner"),
    ).toBeInTheDocument();
    expect(screen.getByTestId("ops-canvas-workspace")).toHaveAttribute(
      "data-ops-readonly",
      "true",
    );
    expect(screen.queryByTestId("ops-canvas-new-group")).toBeNull();
    expect(screen.queryByTestId("ops-canvas-export")).toBeNull();
    fallbackView.view.unmount();

    // 2. Hidden tab pauses SSE-triggered snapshot invalidations
    const sseRuntime = createTestTeamHubRuntime();
    let fetches = 0;
    sseRuntime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () => {
        fetches += 1;
        return makeRichSnapshot({ conflicts: [] });
      },
    );
    const sseView = renderCanvas({ runtime: sseRuntime });
    await screen.findByTestId("ops-canvas-stage");
    const countAfterMount = fetches;

    visibilityStateValue = "hidden";
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
      sseRuntime.events.emitSignal({
        hint: {
          id: sseRuntime.seed.tenant.id,
          resource: "ops-canvas",
          tenant_id: sseRuntime.seed.tenant.id,
        },
        type: "resource.invalidated",
      });
    });
    await new Promise((resolve) => setTimeout(resolve, 320));
    expect(fetches).toBe(countAfterMount);
    sseView.view.unmount();

    // 3. Tenant switch complete state isolation (key={tenantId})
    const multiRuntime = createTestTeamHubRuntime();
    multiRuntime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      ({ params }) =>
        makeRichSnapshot({
          conflicts: [],
          nodes: [
            {
              blockedBy: [],
              id: `task:only-${params.tenantId}`,
              kind: "task",
              status: "working",
              summary: "Tenant scoped task",
              title: `Task for ${params.tenantId}`,
              triggers: [],
              updatedAt: "2026-12-26T09:00:00Z",
            },
          ],
        }),
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const switchView = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={multiRuntime}>
          <MemoryRouter initialEntries={["/t/ten-alpha/studio#canvas"]}>
            <Routes>
              <Route
                element={
                  <>
                    <OpsCanvasView StudioApprovalDrawer={StubApprovalDrawer} />
                    <Link
                      data-testid="switch-tenant-beta"
                      to="/t/ten-beta/studio#canvas"
                    >
                      Switch to Beta
                    </Link>
                  </>
                }
                path="/t/:tenantId/studio"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    expect(await screen.findByText("Task for ten-alpha")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("switch-tenant-beta"));
    expect(await screen.findByText("Task for ten-beta")).toBeInTheDocument();
    expect(screen.queryByText("Task for ten-alpha")).toBeNull();
    switchView.unmount();

    // 4. Mobile (< 768px) outline view
    mockMatchMedia(true);
    const mobileRuntime = createTestTeamHubRuntime();
    mobileRuntime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () => makeRichSnapshot(),
    );
    renderCanvas({ runtime: mobileRuntime });
    expect(
      await screen.findByTestId("ops-canvas-mobile-outline"),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("ops-canvas-stage")).toBeNull();
  });

  it("handles P1-3 approval auto-close state machine: no-approvalId stays open, last decision -> [] closes, snapshot clear prevents ghost reopen", async () => {
    // (a) Node without approvalId stays open cleanly when inbox has other decisions
    const runtimeA = createTestTeamHubRuntime();
    runtimeA.server.on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
      decisions: [
        {
          card: {
            kind: "room_creation",
            requester: {
              display_name: "Other Agent",
              id: "agent-other",
              kind: "agent",
              tenant_id: runtimeA.seed.tenant.id,
            },
            status: "pending",
            title: "Other room",
            version: 1,
          },
          created_at: "2026-12-26T09:00:00Z",
          decision_id: "dec-other",
          message_id: "msg-other",
          room_id: "room-1",
          room_name: "Release Room",
          tenant_id: runtimeA.seed.tenant.id,
        },
      ],
      waiting_work_items: [],
    }));
    runtimeA.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () =>
        makeRichSnapshot({
          conflicts: [],
          nodes: [
            {
              agentId: "agent-1",
              blockedBy: [],
              id: "task:wait-no-approval-id",
              kind: "task",
              roomId: "room-1",
              status: "needs_you",
              summary: "Waiting for human reply",
              taskId: "wait-no-approval-id",
              title: "Reply Needed Task",
              triggers: [],
              updatedAt: "2026-12-26T09:00:00Z",
            },
          ],
        }),
    );
    const viewA = renderCanvas({ runtime: runtimeA });
    await screen.findByTestId("ops-canvas-stage");
    fireEvent.click(
      screen.getByTestId("ops-canvas-handle-task:wait-no-approval-id"),
    );
    expect(
      await screen.findByTestId("stub-approval-drawer"),
    ).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(screen.getByTestId("stub-approval-drawer")).toBeInTheDocument();
    viewA.view.unmount();

    // (b) Resolving the very last pending decision (decisions transitions [dec-1] -> []) auto-closes
    const runtimeB = createTestTeamHubRuntime();
    let pendingDecisions = [
      {
        card: {
          kind: "room_creation",
          requester: {
            display_name: "Builder Alpha",
            id: "agent-1",
            kind: "agent",
            tenant_id: runtimeB.seed.tenant.id,
          },
          status: "pending",
          title: "Create Room",
          version: 1,
        },
        created_at: "2026-12-26T09:00:00Z",
        decision_id: "dec-1",
        message_id: "msg-dec-1",
        room_id: "room-1",
        room_name: "Release Room",
        tenant_id: runtimeB.seed.tenant.id,
      },
    ];
    runtimeB.server.on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => ({
      decisions: pendingDecisions,
      waiting_work_items: [],
    }));
    runtimeB.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () => makeRichSnapshot({ conflicts: [] }),
    );
    const viewB = renderCanvas({ runtime: runtimeB });
    await screen.findByTestId("ops-canvas-stage");
    fireEvent.click(screen.getByTestId("ops-canvas-handle-task:wi-2"));
    expect(
      await screen.findByTestId("stub-approval-drawer"),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(
        runtimeB.server.requestsTo(
          "GET",
          "/v0/tenants/{tenantId}/inbox/needs-you",
        ).length,
      ).toBeGreaterThan(0);
    });

    pendingDecisions = [];
    await act(async () => {
      await viewB.queryClient.invalidateQueries({
        queryKey: needsYouInboxQueryKey(runtimeB.seed.tenant.id),
      });
    });
    await waitFor(() => {
      expect(screen.queryByTestId("stub-approval-drawer")).toBeNull();
    });
    viewB.view.unmount();

    // (c) Snapshot transitioning node out of attention genuinely clears approvalTarget (no ghost reopen)
    const runtimeC = createTestTeamHubRuntime();
    let nodeStatus: "needs_you" | "working" = "needs_you";
    runtimeC.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () =>
        makeRichSnapshot({
          conflicts: [],
          nodes: [
            {
              agentId: "agent-1",
              approvalId: "dec-1",
              blockedBy: [],
              id: "task:wi-2",
              kind: "task",
              roomId: "room-1",
              status: nodeStatus,
              summary: "Approval task",
              taskId: "wi-2",
              title: "Publish Release Notes",
              triggers: [],
              updatedAt: "2026-12-26T09:00:00Z",
            },
          ],
          revision: `rev_${nodeStatus}`,
        }),
    );
    const viewC = renderCanvas({ runtime: runtimeC });
    await screen.findByTestId("ops-canvas-stage");
    fireEvent.click(screen.getByTestId("ops-canvas-handle-task:wi-2"));
    expect(
      await screen.findByTestId("stub-approval-drawer"),
    ).toBeInTheDocument();

    nodeStatus = "working";
    await act(async () => {
      await viewC.queryClient.invalidateQueries({
        queryKey: ["teamhub", runtimeC.seed.tenant.id, "ops-canvas-snapshot"],
      });
    });
    await waitFor(() => {
      expect(screen.queryByTestId("stub-approval-drawer")).toBeNull();
    });

    // Transition back to needs_you — drawer must NOT ghost-reopen!
    nodeStatus = "needs_you";
    await act(async () => {
      await viewC.queryClient.invalidateQueries({
        queryKey: ["teamhub", runtimeC.seed.tenant.id, "ops-canvas-snapshot"],
      });
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(screen.queryByTestId("stub-approval-drawer")).toBeNull();
    viewC.view.unmount();
  });

  it("ignores Cmd/Ctrl/Alt modifiers, form inputs, and external modal dialogs for global canvas shortcuts (P1-4)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/ops-canvas/snapshot", () =>
      makeRichSnapshot({ conflicts: [] }),
    );
    renderCanvas({ runtime });
    const stage = await screen.findByTestId("ops-canvas-stage");
    expect(stage).toHaveAttribute("data-ops-zoom", "1.00");

    // System modifiers must not hijack zoom or Red-Light Flight
    fireEvent.keyDown(window, { key: "+", metaKey: true });
    fireEvent.keyDown(window, { ctrlKey: true, key: "-" });
    fireEvent.keyDown(window, { altKey: true, key: "n" });
    fireEvent.keyDown(window, { ctrlKey: true, key: "0" });
    expect(stage).toHaveAttribute("data-ops-zoom", "1.00");
    expect(screen.queryByTestId("stub-approval-drawer")).toBeNull();

    // Typing inside an input element must not fire shortcuts
    const input = document.createElement("input");
    document.body.appendChild(input);
    fireEvent.keyDown(input, { key: "n" });
    fireEvent.keyDown(input, { key: "+" });
    expect(stage).toHaveAttribute("data-ops-zoom", "1.00");
    expect(screen.queryByTestId("stub-approval-drawer")).toBeNull();
    input.remove();

    // Open external modal dialog outside canvas must block shortcuts
    const externalModal = document.createElement("div");
    externalModal.setAttribute("role", "dialog");
    externalModal.setAttribute("aria-modal", "true");
    document.body.appendChild(externalModal);
    fireEvent.keyDown(window, { key: "n" });
    fireEvent.keyDown(window, { key: "+" });
    expect(stage).toHaveAttribute("data-ops-zoom", "1.00");
    expect(screen.queryByTestId("stub-approval-drawer")).toBeNull();
    externalModal.remove();
  });

  it("prevents pointercancel commits, preserves unsaved drag coordinates across resize, avoids drag-end SSE snapback, and elevates expanded rooms (P1-1, P1-5, P2-1)", async () => {
    // Non-completable source error messages localize for Everyday vs Engineering
    expect(
      formatOpsCanvasError(
        { code: "OPS_CANVAS_NON_COMPLETABLE_SOURCE" },
        translate,
        true,
      ),
    ).toContain("assistants");
    expect(
      formatOpsCanvasError(
        { code: "OPS_CANVAS_NON_COMPLETABLE_SOURCE" },
        translate,
        false,
      ),
    ).toContain("Agents");

    let resizeCallback: ResizeObserverCallback | null = null;
    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        resizeCallback = cb;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", MockResizeObserver);

    const runtime = createTestTeamHubRuntime();
    let layoutPutCalls = 0;
    let lastSavedX = 400;
    let remoteSnapshot = makeRichSnapshot({ conflicts: [] });

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () => remoteSnapshot,
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/ops-canvas/layout",
      ({ body }) => {
        layoutPutCalls += 1;
        const payload = body as OpsCanvasSnapshotResponse["layout"];
        lastSavedX = payload.nodes["task:wi-1"]?.x ?? lastSavedX;
        remoteSnapshot = {
          ...remoteSnapshot,
          layout: {
            ...payload,
            updatedAt: "2026-12-26T09:10:00Z",
            version: 1,
            viewMode: payload.viewMode ?? "topology",
          },
        };
        return remoteSnapshot.layout;
      },
    );

    const { queryClient } = renderCanvas({ runtime });
    const stage = await screen.findByTestId("ops-canvas-stage");
    const taskCard = screen.getByTestId("ops-canvas-node-task:wi-1");

    // P1-1: Detail card renders single dot inside StatusPill (zero outer CalmStatusDot)
    expect(taskCard.querySelectorAll("[data-calm-status]").length).toBe(0);

    // P1-1: Expanding Room elevates z-index to z-20
    const roomCard = screen.getByTestId("ops-canvas-node-room:room-1");
    expect(roomCard.className).not.toContain("z-20");
    runtime.server.on("GET", "/v0/rooms/{roomId}/messages", () => ({
      items: [],
      page: { has_more: false },
      snapshot_room_seq: 1,
    }));
    fireEvent.click(
      screen.getByTestId("ops-canvas-preview-toggle-room:room-1"),
    );
    expect(roomCard.className).toContain("z-20");

    // P1-5a: pointercancel mid-drag restores position and commits 0 PUT /layout
    fireEvent.pointerDown(taskCard, {
      button: 0,
      clientX: 100,
      clientY: 100,
      pointerId: 1,
    });
    fireEvent.pointerMove(stage, { clientX: 250, clientY: 180, pointerId: 1 });
    fireEvent.pointerCancel(stage, {
      clientX: 250,
      clientY: 180,
      pointerId: 1,
    });
    expect(layoutPutCalls).toBe(0);
    expect(taskCard.style.transform).toContain("translate3d(400px, 200px, 0)");

    // P1-5b: pointercancel mid-wire-drag clears preview and never opens confirm dialog
    const portBtn = screen.getByTestId("ops-canvas-port-task:wi-1");
    fireEvent.pointerDown(portBtn, {
      button: 0,
      clientX: 100,
      clientY: 100,
      pointerId: 2,
    });
    fireEvent.pointerMove(stage, { clientX: 220, clientY: 220, pointerId: 2 });
    fireEvent.pointerCancel(stage, {
      clientX: 220,
      clientY: 220,
      pointerId: 2,
    });
    expect(screen.queryByTestId("ops-canvas-wire-confirm")).toBeNull();

    // P1-5c: Drag node while a stale SSE snapshot arrives -> pointerup commits without snapping back
    fireEvent.pointerDown(taskCard, {
      button: 0,
      clientX: 100,
      clientY: 100,
      pointerId: 3,
    });
    fireEvent.pointerMove(stage, { clientX: 220, clientY: 140, pointerId: 3 });
    expect(taskCard.style.transform).toContain("translate3d(520px, 240px, 0)");

    // Simulate stale remote snapshot update arriving mid-drag
    remoteSnapshot = { ...remoteSnapshot, revision: "rev_stale_mid_drag" };
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: ["teamhub", runtime.seed.tenant.id, "ops-canvas-snapshot"],
      });
    });

    // Release pointer -> must commit 520 and NOT snap back to 400
    fireEvent.pointerUp(stage, { clientX: 220, clientY: 140, pointerId: 3 });
    await waitFor(() => {
      expect(layoutPutCalls).toBe(1);
      expect(lastSavedX).toBe(520);
    });
    expect(taskCard.style.transform).toContain("translate3d(520px, 240px, 0)");

    // P1-5d: Stage resize must preserve unsaved local drag position
    fireEvent.pointerDown(taskCard, {
      button: 0,
      clientX: 100,
      clientY: 100,
      pointerId: 4,
    });
    fireEvent.pointerMove(stage, { clientX: 160, clientY: 100, pointerId: 4 });
    expect(taskCard.style.transform).toContain("translate3d(580px, 240px, 0)");
    vi.spyOn(stage, "getBoundingClientRect").mockReturnValue({
      bottom: 700,
      height: 700,
      left: 0,
      right: 900,
      toJSON: () => ({}),
      top: 0,
      width: 900,
      x: 0,
      y: 0,
    });
    act(() => {
      resizeCallback?.([], {} as ResizeObserver);
    });
    expect(taskCard.style.transform).toContain("translate3d(580px, 240px, 0)");
    fireEvent.pointerCancel(stage, {
      clientX: 160,
      clientY: 100,
      pointerId: 4,
    });
  });
});
