import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { StrictMode, type ComponentProps } from "react";
import { Link, MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { StudioApprovalDrawer } from "@/features/live-studio/studio-approval-drawer";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { translate } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import {
  canStartCanvasWire,
  clampMaxHops,
  classifyWireDropPair,
  computeHandoffWireGeometry,
  countCodePoints,
  deriveHandoffWireVisualState,
  detectLocalHandoffCycle,
  findPendingHandoffByApprovalId,
  findPendingHandoffForNode,
  formatHandoffReasonCode,
  formatOpsCanvasError,
  generateHandoffOperationId,
  isHandoffSourceKind,
  isHandoffTargetKind,
  nodeToHandoffSource,
  nodeToHandoffTarget,
  resolveWireEndpointNodeId,
  safeValidHandoffWires,
  validateHandoffPrompt,
} from "./ops-canvas-handoff-model";
import type {
  OpsCanvasErrorCode,
  OpsCanvasHandoffWire,
  OpsCanvasNode,
  OpsCanvasSnapshotResponse,
} from "./ops-canvas-types";
import OpsCanvasView from "./ops-canvas-view";

let visibilityStateValue: DocumentVisibilityState = "visible";
let mobileMatchMedia = false;
let reducedMotionMatchMedia = false;

function mockMediaQueries(options: {
  mobile?: boolean;
  reducedMotion?: boolean;
}) {
  mobileMatchMedia = options.mobile ?? false;
  reducedMotionMatchMedia = options.reducedMotion ?? false;
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn((query: string) => ({
      addEventListener: vi.fn(),
      addListener: vi.fn(),
      dispatchEvent: vi.fn(),
      matches: query.includes("max-width: 767.98px")
        ? mobileMatchMedia
        : query.includes("prefers-reduced-motion")
          ? reducedMotionMatchMedia
          : false,
      media: query,
      onchange: null,
      removeEventListener: vi.fn(),
      removeListener: vi.fn(),
    })),
  });
}

function makeWire(
  overrides: Partial<OpsCanvasHandoffWire> = {},
): OpsCanvasHandoffWire {
  return {
    createdAt: "2026-12-26T10:00:00Z",
    enabled: true,
    handoffPromptTemplate: "Summarize release checks and hand off to QA.",
    lastRunReceipt: null,
    maxHops: 5,
    operationId: "hwui_seed_1",
    pendingRuns: [],
    requireOwnerApproval: true,
    source: { id: "room-1", kind: "room" },
    target: { id: "agent-1", kind: "agent" },
    trigger: "on_complete",
    updatedAt: "2026-12-26T10:00:00Z",
    wireId: "hwire_01",
    ...overrides,
  };
}

function makeHandoffSnapshot(
  overrides: Partial<OpsCanvasSnapshotResponse> = {},
): OpsCanvasSnapshotResponse {
  return {
    conflicts: [],
    edges: [
      {
        fromNodeId: "room:room-1",
        id: "edge:handoff_wire:hwire_01",
        kind: "handoff_wire",
        toNodeId: "agent:agent-1",
      },
      {
        fromNodeId: "approval:dec-1",
        id: "edge:approval_for:dec-1->task-2",
        kind: "approval_for",
        toNodeId: "task:wi-2",
      },
    ],
    generatedAt: "2026-12-26T10:00:00Z",
    handoffWires: [makeWire()],
    layout: {
      groups: [],
      nodes: {
        "agent:agent-1": { height: 144, width: 300, x: 420, y: 0 },
        "agent:agent-2": { height: 144, width: 300, x: 840, y: 0 },
        "approval:dec-1": { height: 144, width: 300, x: 840, y: 220 },
        "room:room-1": { height: 144, width: 300, x: 0, y: 0 },
        "side_chat:side-1": { height: 144, width: 300, x: 0, y: 220 },
        "task:wi-1": { height: 144, width: 300, x: 420, y: 220 },
        "task:wi-2": { height: 144, width: 300, x: 420, y: 420 },
      },
      updatedAt: "2026-12-26T10:00:00Z",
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
        status: "working",
        summary: "Release room active",
        title: "Release Room",
        triggers: [],
        updatedAt: "2026-12-26T10:00:00Z",
      },
      {
        blockedBy: [],
        id: "side_chat:side-1",
        kind: "side_chat",
        parentRoomId: "room-1",
        roomId: "side-1",
        status: "waiting",
        summary: "Hotfix discussion",
        title: "Hotfix Side Chat",
        triggers: [],
        updatedAt: "2026-12-26T10:00:00Z",
      },
      {
        agentId: "agent-1",
        blockedBy: [],
        id: "agent:agent-1",
        kind: "agent",
        roomId: "room-1",
        status: "working",
        summary: "Reviewing build",
        title: "QA Reviewer",
        triggers: [],
        updatedAt: "2026-12-26T10:00:00Z",
      },
      {
        agentId: "agent-2",
        blockedBy: [],
        id: "agent:agent-2",
        kind: "agent",
        status: "waiting",
        summary: "Ready for release notes",
        title: "Release Writer",
        triggers: [],
        updatedAt: "2026-12-26T10:00:00Z",
      },
      {
        agentId: "agent-1",
        blockedBy: [],
        id: "task:wi-1",
        kind: "task",
        roomId: "room-1",
        status: "working",
        summary: "Run smoke suite",
        taskId: "wi-1",
        title: "Run Smoke Suite",
        triggers: [],
        updatedAt: "2026-12-26T10:00:00Z",
      },
      {
        agentId: "agent-1",
        approvalId: "dec-1",
        blockedBy: ["approval:dec-1"],
        id: "task:wi-2",
        kind: "task",
        roomId: "room-1",
        status: "needs_you",
        summary: "Waiting for standard decision",
        taskId: "wi-2",
        title: "Publish Changelog",
        triggers: [],
        updatedAt: "2026-12-26T10:00:00Z",
      },
      {
        agentId: "agent-1",
        approvalId: "dec-1",
        blockedBy: [],
        id: "approval:dec-1",
        kind: "approval",
        roomId: "room-1",
        status: "needs_you",
        summary: "Confirm changelog publish",
        taskId: "wi-2",
        title: "Changelog Confirmation",
        triggers: [],
        updatedAt: "2026-12-26T10:00:00Z",
      },
    ],
    queueRules: [],
    revision: "rev_a2a_01",
    ...overrides,
  };
}

function StubApprovalDrawer({
  agent,
  onClose,
  onDecisionResolved,
}: ComponentProps<typeof StudioApprovalDrawer>) {
  return (
    <div data-testid="stub-standard-approval-drawer" role="dialog">
      <span>
        {agent.display_name} · {agent.decision_id}
      </span>
      <button
        onClick={() => onDecisionResolved(agent.display_name)}
        type="button"
      >
        Approve standard decision
      </button>
      <button onClick={onClose} type="button">
        Close standard decision
      </button>
    </div>
  );
}

function renderStrictCanvas(options?: {
  runtime?: ReturnType<typeof createTestTeamHubRuntime>;
  simple?: boolean;
  initialEntry?: string;
}) {
  const runtime = options?.runtime ?? createTestTeamHubRuntime();
  const tenantId = runtime.seed.tenant.id;
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const initialEntry = options?.initialEntry ?? `/t/${tenantId}/studio#canvas`;
  const simple = options?.simple ?? true;

  const view = render(
    <StrictMode>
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
                    <OpsCanvasView StudioApprovalDrawer={StubApprovalDrawer} />
                  }
                  path="/t/:tenantId/studio"
                />
                <Route
                  element={<div data-testid="room-chat">Room Chat</div>}
                  path="/t/:tenantId/rooms/:roomId/chat"
                />
              </Routes>
            </MemoryRouter>
          </InterfaceContext.Provider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    </StrictMode>,
  );

  return { queryClient, runtime, tenantId, view };
}

function dragWire(
  stage: HTMLElement,
  sourceNodeId: string,
  targetNodeId: string,
  pointerId = 11,
) {
  const port = screen.getByTestId(`ops-canvas-port-${sourceNodeId}`);
  const targetCard = screen.getByTestId(`ops-canvas-node-${targetNodeId}`);
  const originalElementsFromPoint = document.elementsFromPoint;
  Object.defineProperty(document, "elementsFromPoint", {
    configurable: true,
    value: () => [targetCard],
  });
  try {
    fireEvent.pointerDown(port, {
      button: 0,
      clientX: 100,
      clientY: 100,
      pointerId,
    });
    fireEvent.pointerMove(stage, {
      clientX: 460,
      clientY: 100,
      pointerId,
    });
    fireEvent.pointerUp(stage, {
      clientX: 460,
      clientY: 100,
      pointerId,
    });
  } finally {
    Object.defineProperty(document, "elementsFromPoint", {
      configurable: true,
      value: originalElementsFromPoint,
    });
  }
}

describe("Agent Ops Canvas Live Handoff Wire UI (Wave A2a)", () => {
  beforeEach(() => {
    visibilityStateValue = "visible";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibilityStateValue,
    });
    mockMediaQueries({ mobile: false, reducedMotion: false });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("verifies pure model mapping, drop classification, alias-aware DAG cycles, parallel Bezier lanes, Emoji codepoints, and error/reason localization", () => {
    const roomNode: OpsCanvasNode = {
      agentId: "agent-dm",
      blockedBy: [],
      id: "room:dm-1",
      kind: "room",
      roomId: "dm-1",
      status: "working",
      summary: "",
      title: "DM Room",
      triggers: [],
      updatedAt: "2026-12-26T10:00:00Z",
    };
    const sideChatNode: OpsCanvasNode = {
      blockedBy: [],
      id: "side_chat:sc-1",
      kind: "side_chat",
      parentRoomId: "dm-1",
      roomId: "sc-1",
      status: "waiting",
      summary: "",
      title: "Side Chat",
      triggers: [],
      updatedAt: "2026-12-26T10:00:00Z",
    };
    const agentNode: OpsCanvasNode = {
      agentId: "agent-dm",
      blockedBy: [],
      id: "agent:agent-dm",
      kind: "agent",
      status: "working",
      summary: "",
      title: "DM Agent",
      triggers: [],
      updatedAt: "2026-12-26T10:00:00Z",
    };
    const taskNode: OpsCanvasNode = {
      blockedBy: [],
      id: "task:t-1",
      kind: "task",
      status: "working",
      summary: "",
      taskId: "t-1",
      title: "Task 1",
      triggers: [],
      updatedAt: "2026-12-26T10:00:00Z",
    };
    const autoNode: OpsCanvasNode = {
      automationId: "auto-1",
      blockedBy: [],
      id: "automation:auto-1",
      kind: "automation",
      status: "waiting",
      summary: "",
      title: "Auto",
      triggers: [],
      updatedAt: "2026-12-26T10:00:00Z",
    };
    const approvalNode: OpsCanvasNode = {
      approvalId: "hwapr_1",
      blockedBy: [],
      id: "approval:hwapr_1",
      kind: "approval",
      status: "needs_you",
      summary: "",
      title: "Approval",
      triggers: [],
      updatedAt: "2026-12-26T10:00:00Z",
    };

    // 1. Endpoint mapping including side_chat <-> kind:"room"
    expect(nodeToHandoffSource(sideChatNode)).toEqual({
      id: "sc-1",
      kind: "room",
    });
    expect(nodeToHandoffTarget(sideChatNode)).toEqual({
      id: "sc-1",
      kind: "room",
    });
    expect(nodeToHandoffSource(taskNode)).toEqual({ id: "t-1", kind: "task" });
    expect(nodeToHandoffTarget(taskNode)).toBeNull();

    const geomMap = new Map([
      ["room:dm-1", { height: 144, width: 300, x: 0, y: 0 }],
      ["side_chat:sc-1", { height: 144, width: 300, x: 0, y: 200 }],
      ["agent:agent-dm", { height: 144, width: 300, x: 400, y: 0 }],
    ]);
    expect(
      resolveWireEndpointNodeId({ id: "sc-1", kind: "room" }, geomMap, [
        roomNode,
        sideChatNode,
        agentNode,
      ]),
    ).toBe("side_chat:sc-1");

    // 2. Capability & drop classification matrix
    expect(canStartCanvasWire("room")).toBe(true);
    expect(canStartCanvasWire("side_chat")).toBe(true);
    expect(canStartCanvasWire("approval")).toBe(false);
    expect(isHandoffSourceKind("task")).toBe(true);
    expect(isHandoffTargetKind("task")).toBe(false);
    expect(classifyWireDropPair(roomNode, agentNode)).toBe("handoff_only");
    expect(classifyWireDropPair(taskNode, agentNode)).toBe("handoff_or_queue");
    expect(classifyWireDropPair(taskNode, taskNode)).toBe("queue_only");
    expect(classifyWireDropPair(autoNode, agentNode)).toBe("queue_only");
    expect(classifyWireDropPair(roomNode, taskNode)).toBe("unsupported");
    expect(classifyWireDropPair(roomNode, approvalNode)).toBe("unsupported");

    // 3. Alias-aware local DAG cycle pre-check (enabled:false ignored, excludeWireId supported)
    const nodes = [roomNode, sideChatNode, agentNode];
    // Direct DM room <-> direct agent alias self-loop
    expect(
      detectLocalHandoffCycle(
        [],
        nodes,
        { id: "dm-1", kind: "room" },
        { id: "agent-dm", kind: "agent" },
      )?.kind,
    ).toBe("self");

    // Multi-hop cycle through enabled wire + direct room alias
    const existingWires: OpsCanvasHandoffWire[] = [
      makeWire({
        enabled: true,
        source: { id: "agent-dm", kind: "agent" },
        target: { id: "agent-b", kind: "agent" },
        wireId: "w-1",
      }),
      makeWire({
        enabled: false,
        source: { id: "agent-b", kind: "agent" },
        target: { id: "room-x", kind: "room" },
        wireId: "w-disabled",
      }),
    ];
    // Adding agent-b -> dm-1 closes agent-dm -> agent-b -> dm-1 (alias of agent-dm)!
    expect(
      detectLocalHandoffCycle(
        existingWires,
        nodes,
        { id: "agent-b", kind: "agent" },
        { id: "dm-1", kind: "room" },
      )?.kind,
    ).toBe("cycle");
    // Excluding w-1 breaks the cycle
    expect(
      detectLocalHandoffCycle(
        existingWires,
        nodes,
        { id: "agent-b", kind: "agent" },
        { id: "dm-1", kind: "room" },
        "w-1",
      ),
    ).toBeNull();
    // Disabled wire w-disabled is ignored when testing room-x -> agent-b
    expect(
      detectLocalHandoffCycle(
        existingWires,
        nodes,
        { id: "room-x", kind: "room" },
        { id: "agent-b", kind: "agent" },
      ),
    ).toBeNull();

    // 4. Parallel multi-wire Bezier geometry lane separation
    const fromG = { height: 144, width: 300, x: 0, y: 0 };
    const toG = { height: 144, width: 300, x: 420, y: 0 };
    const lane0 = computeHandoffWireGeometry(
      { wireId: "w0" },
      fromG,
      toG,
      300,
      144,
      0,
      2,
    );
    const lane1 = computeHandoffWireGeometry(
      { wireId: "w1" },
      fromG,
      toG,
      300,
      144,
      1,
      2,
    );
    expect(lane0.d).not.toBe(lane1.d);
    expect(lane1.midY).toBeGreaterThan(lane0.midY);

    // 5. Emoji codepoint counting, prompt bounds, maxHops clamping, operationId regex
    const emojiStr = "\u{1F680}".repeat(2000);
    expect(countCodePoints(emojiStr)).toBe(2000);
    expect(validateHandoffPrompt(emojiStr).ok).toBe(true);
    expect(validateHandoffPrompt(`${emojiStr}\u{1F680}`)).toMatchObject({
      codePoints: 2001,
      error: "too_long",
      ok: false,
    });
    expect(validateHandoffPrompt("   ")).toMatchObject({
      error: "empty",
      ok: false,
    });
    expect(clampMaxHops(0)).toBe(1);
    expect(clampMaxHops(99)).toBe(5);
    expect(generateHandoffOperationId()).toMatch(
      /^[A-Za-z0-9][A-Za-z0-9._:-]*$/,
    );

    // 6. Visual state & approval lookup helpers
    const pendingWire = makeWire({
      pendingRuns: [
        {
          approvalRequestId: "hwapr_1",
          hopCount: 1,
          operationId: "op_1",
          reasonCode: "cross_trust_domain",
          status: "awaiting_approval",
          updatedAt: "2026-12-26T10:01:00Z",
        },
      ],
    });
    expect(deriveHandoffWireVisualState(pendingWire)).toBe("awaiting_approval");
    expect(
      findPendingHandoffByApprovalId([pendingWire], "hwapr_1")?.wire.wireId,
    ).toBe("hwire_01");
    expect(
      findPendingHandoffForNode([pendingWire], approvalNode)?.run.operationId,
    ).toBe("op_1");

    // 7. All 16 Track B2 error codes & all 16 reason codes localize without raw code leaks
    const b2Codes: OpsCanvasErrorCode[] = [
      "OPS_CANVAS_WIRE_CYCLE_DETECTED",
      "OPS_CANVAS_WIRE_NOT_FOUND",
      "OPS_CANVAS_DUPLICATE_HANDOFF_WIRE",
      "OPS_CANVAS_WIRE_LIMIT_EXCEEDED",
      "OPS_CANVAS_WIRE_DISABLED",
      "OPS_CANVAS_WIRE_CUT",
      "OPS_CANVAS_HANDOFF_RUN_NOT_FOUND",
      "OPS_CANVAS_HANDOFF_RUN_NOT_AWAITING_APPROVAL",
      "OPS_CANVAS_HANDOFF_RUN_ALREADY_DISPATCHED",
      "OPS_CANVAS_HANDOFF_RUN_IN_FLIGHT",
      "OPS_CANVAS_MAX_HOPS_EXCEEDED",
      "OPS_CANVAS_TARGET_UNAUTHORIZED",
      "OPS_CANVAS_TARGET_UNAVAILABLE",
      "IDEMPOTENCY_KEY_REUSED",
      "OPS_CANVAS_NODE_NOT_FOUND",
      "INVALID_REQUEST",
    ];
    for (const code of b2Codes) {
      const text = formatOpsCanvasError(
        { code, detailReason: "Cycle path: [restricted-node]" },
        translate,
      );
      expect(text.length).toBeGreaterThan(8);
      expect(text).not.toContain(code);
    }

    const reasonCodes = [
      "owner_approval_required",
      "external_channel_target",
      "cross_trust_domain",
      "external_egress_risk",
      "policy_approval_required",
      "policy_evaluation_failed",
      "risk_evaluation_failed",
      "owner_approved",
      "owner_rejected",
      "wire_cut",
      "max_hops_exceeded",
      "runtime_cycle_detected",
      "target_unauthorized",
      "target_unavailable",
      "dispatcher_unavailable",
      "dispatch_failed",
    ];
    for (const reason of reasonCodes) {
      const text = formatHandoffReasonCode(reason, translate);
      expect(text.length).toBeGreaterThan(8);
      expect(text).not.toContain(reason);
    }
  });

  it("creates persistent handoff wires with unprefixed payload + Idempotency-Key, supports handoff_or_queue switching, and preserves queue_only fallback", async () => {
    const runtime = createTestTeamHubRuntime();
    let wires: OpsCanvasHandoffWire[] = [];
    const createdPayloads: {
      body: Record<string, unknown>;
      idempotencyKey: string | null;
    }[] = [];
    const queuedPayloads: Record<string, unknown>[] = [];

    runtime.server.on("GET", "/v0/tenants/{tenantId}/ops-canvas/snapshot", () =>
      makeHandoffSnapshot({ edges: [], handoffWires: wires }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/ops-canvas/handoff-wires",
      ({ body, request }) => {
        const req = body as Record<string, unknown>;
        createdPayloads.push({
          body: req,
          idempotencyKey: request.headers.get("Idempotency-Key"),
        });
        const wire = makeWire({
          handoffPromptTemplate: String(req.handoffPromptTemplate),
          maxHops: Number(req.maxHops),
          operationId: String(req.operationId),
          requireOwnerApproval: Boolean(req.requireOwnerApproval),
          source: req.source as OpsCanvasHandoffWire["source"],
          target: req.target as OpsCanvasHandoffWire["target"],
          trigger: req.trigger as OpsCanvasHandoffWire["trigger"],
          wireId: "hwire_created_1",
        });
        wires = [...wires, wire];
        return Response.json(
          { idempotentReplay: false, wire },
          { status: 201 },
        );
      },
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/ops-canvas/queue-after",
      ({ body }) => {
        const req = body as Record<string, unknown>;
        queuedPayloads.push(req);
        return Response.json(
          {
            idempotentReplay: false,
            rule: {
              createdAt: "2026-12-26T10:05:00Z",
              operationId: String(req.operationId),
              queuedNodeId: String(req.queuedNodeId),
              ruleId: "qrule_a2a_1",
              status: "queued",
              updatedAt: "2026-12-26T10:05:00Z",
              waitForNodeId: String(req.waitForNodeId),
            },
          },
          { status: 201 },
        );
      },
    );

    renderStrictCanvas({ runtime, simple: true });
    const stage = await screen.findByTestId("ops-canvas-stage");

    // 1. room:room-1 -> agent:agent-1 (handoff_only)
    dragWire(stage, "room:room-1", "agent:agent-1", 10);
    expect(
      await screen.findByTestId("ops-canvas-handoff-config-popover"),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("ops-canvas-handoff-mode-queue")).toBeNull();
    expect(
      screen.getByTestId("ops-canvas-handoff-require-approval"),
    ).toBeChecked();

    fireEvent.change(screen.getByTestId("ops-canvas-handoff-prompt-input"), {
      target: { value: "Verify release checklist and summarize gaps." },
    });
    fireEvent.click(screen.getByTestId("ops-canvas-handoff-config-submit"));

    await waitFor(() => {
      expect(createdPayloads).toHaveLength(1);
    });
    expect(createdPayloads[0]!.body).toMatchObject({
      enabled: true,
      handoffPromptTemplate: "Verify release checklist and summarize gaps.",
      maxHops: 5,
      requireOwnerApproval: true,
      source: { id: "room-1", kind: "room" },
      target: { id: "agent-1", kind: "agent" },
      trigger: "on_complete",
    });
    expect(createdPayloads[0]!.idempotencyKey).toBe(
      createdPayloads[0]!.body.operationId,
    );
    expect(
      await screen.findByTestId("ops-canvas-handoff-pill-hwire_created_1"),
    ).toBeInTheDocument();

    // 2. task:wi-1 -> agent:agent-2 (handoff_or_queue) -> switch to One-Time Queue After
    dragWire(stage, "task:wi-1", "agent:agent-2", 11);
    expect(
      await screen.findByTestId("ops-canvas-handoff-mode-queue"),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("ops-canvas-handoff-mode-queue"));
    expect(
      await screen.findByTestId("ops-canvas-wire-confirm"),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("ops-canvas-wire-confirm-submit"));
    await waitFor(() => {
      expect(queuedPayloads).toHaveLength(1);
    });
    expect(queuedPayloads[0]).toMatchObject({
      queuedNodeId: "agent:agent-2",
      waitForNodeId: "task:wi-1",
    });

    // 3. task:wi-1 -> task:wi-2 (queue_only) opens Wave A1 wire confirm directly
    dragWire(stage, "task:wi-1", "task:wi-2", 12);
    expect(
      await screen.findByTestId("ops-canvas-wire-confirm"),
    ).toBeInTheDocument();
    expect(
      screen.queryByTestId("ops-canvas-handoff-config-popover"),
    ).toBeNull();
  });

  it("preserves draft text on server 409 OPS_CANVAS_WIRE_CYCLE_DETECTED with [restricted-node] and guides recovery on blocked_max_hops", async () => {
    const runtime = createTestTeamHubRuntime();
    const blockedWire = makeWire({
      lastRunReceipt: {
        chainId: "hchain_maxhop",
        hopCount: 3,
        operationId: "hwop_maxhop",
        reasonCode: "max_hops_exceeded",
        status: "blocked_max_hops",
        updatedAt: "2026-12-26T10:02:00Z",
      },
      maxHops: 3,
      wireId: "hwire_blocked",
    });
    let patchedMaxHops: number | null = null;

    runtime.server.on("GET", "/v0/tenants/{tenantId}/ops-canvas/snapshot", () =>
      makeHandoffSnapshot({ handoffWires: [blockedWire] }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/ops-canvas/handoff-wires",
      () =>
        Response.json(
          {
            error: {
              code: "OPS_CANVAS_WIRE_CYCLE_DETECTED",
              details: [
                {
                  code: "wire_cycle",
                  field: "target",
                  reason:
                    "Cycle path: agent:agent-2 -> [restricted-node] -> agent:agent-2",
                },
              ],
              message: "Cycle detected",
              request_id: "test-cycle",
            },
          },
          { status: 409 },
        ),
    );
    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/ops-canvas/handoff-wires/{wireId}",
      ({ body }) => {
        const req = body as { maxHops?: number };
        patchedMaxHops = req.maxHops ?? null;
        return {
          cancelledPendingCount: 0,
          untouchedRunningDownstreamCount: 0,
          wire: { ...blockedWire, maxHops: req.maxHops ?? blockedWire.maxHops },
        };
      },
    );

    renderStrictCanvas({ runtime, simple: false });
    const stage = await screen.findByTestId("ops-canvas-stage");

    // 1. Server 409 cycle rejection preserves user's prompt draft verbatim
    dragWire(stage, "agent:agent-2", "room:room-1", 15);
    const promptInput = await screen.findByTestId(
      "ops-canvas-handoff-prompt-input",
    );
    fireEvent.change(promptInput, {
      target: { value: "Keep this exact draft text intact!" },
    });
    fireEvent.click(screen.getByTestId("ops-canvas-handoff-config-submit"));

    const errorBanner = await screen.findByTestId(
      "ops-canvas-handoff-config-error",
    );
    expect(errorBanner).toHaveTextContent("[restricted-node]");
    expect(promptInput).toHaveValue("Keep this exact draft text intact!");
    fireEvent.click(screen.getByTestId("ops-canvas-handoff-config-cancel"));

    // 2. Inspect blocked_max_hops wire -> recovery hint & raise maxHops to 5
    fireEvent.click(
      screen.getByTestId("ops-canvas-handoff-pill-body-hwire_blocked"),
    );
    expect(
      await screen.findByTestId("ops-canvas-handoff-max-hops-hint"),
    ).toBeInTheDocument();
    fireEvent.click(
      screen.getByTestId("ops-canvas-handoff-inspector-max-hops-5"),
    );
    fireEvent.click(screen.getByTestId("ops-canvas-handoff-inspector-save"));
    await waitFor(() => {
      expect(patchedMaxHops).toBe(5);
    });
  });

  it("routes approval:hwapr_... to OpsCanvasHandoffApprovalCard with data-voice-risk=never while keeping approval:dec_... on StudioApprovalDrawer", async () => {
    const runtime = createTestTeamHubRuntime();
    let approved = false;
    let currentWire = makeWire({
      pendingRuns: [
        {
          approvalRequestId: "hwapr_cross_1",
          hopCount: 2,
          operationId: "hwop_cross_1",
          reasonCode: "cross_trust_domain",
          status: "awaiting_approval",
          updatedAt: "2026-12-26T10:03:00Z",
        },
      ],
      wireId: "hwire_needs_approval",
    });

    runtime.server.on("GET", "/v0/tenants/{tenantId}/ops-canvas/snapshot", () =>
      makeHandoffSnapshot({
        handoffWires: [currentWire],
        nodes: [
          ...makeHandoffSnapshot().nodes,
          {
            agentId: "agent-1",
            approvalId: "hwapr_cross_1",
            blockedBy: [],
            id: "approval:hwapr_cross_1",
            kind: "approval",
            roomId: "room-1",
            status: "needs_you",
            summary: "Awaiting owner approval for live handoff",
            title: "Handoff approval required",
            triggers: [],
            updatedAt: "2026-12-26T10:03:00Z",
          },
        ],
      }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/ops-canvas/handoff-wires/{wireId}/approve",
      ({ body }) => {
        approved = true;
        const req = body as { operationId: string };
        const receipt = {
          approvalRequestId: "hwapr_cross_1",
          hopCount: 2,
          operationId: req.operationId,
          reasonCode: "owner_approved",
          status: "dispatched" as const,
          updatedAt: "2026-12-26T10:04:00Z",
        };
        currentWire = {
          ...currentWire,
          lastRunReceipt: receipt,
          pendingRuns: [],
        };
        return {
          idempotentReplay: false,
          receipt,
          wire: currentWire,
        };
      },
    );

    renderStrictCanvas({ runtime });
    await screen.findByTestId("ops-canvas-stage");

    // 1. Standard approval:dec-1 STILL routes to StudioApprovalDrawer
    fireEvent.click(screen.getByTestId("ops-canvas-handle-approval:dec-1"));
    expect(
      await screen.findByTestId("stub-standard-approval-drawer"),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("ops-canvas-handoff-approval-card")).toBeNull();

    // 2. Handoff approval:hwapr_cross_1 routes to OpsCanvasHandoffApprovalCard
    fireEvent.click(
      screen.getByTestId("ops-canvas-handle-approval:hwapr_cross_1"),
    );
    expect(
      await screen.findByTestId("ops-canvas-handoff-approval-card"),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("stub-standard-approval-drawer")).toBeNull();

    const approveBtn = screen.getByTestId("ops-canvas-handoff-approve-btn");
    const rejectBtn = screen.getByTestId("ops-canvas-handoff-reject-btn");
    expect(approveBtn).toHaveAttribute("data-voice-risk", "never");
    expect(rejectBtn).toHaveAttribute("data-voice-risk", "never");

    fireEvent.click(approveBtn);
    await waitFor(() => {
      expect(approved).toBe(true);
      expect(
        screen.queryByTestId("ops-canvas-handoff-approval-card"),
      ).toBeNull();
    });
  });

  it("handles Cut-to-Cancel via ConfirmDialog DELETE and PATCH enabled=false with honest pending/running counts", async () => {
    const runtime = createTestTeamHubRuntime();
    let wires = [makeWire({ wireId: "hwire_cut_me" })];

    runtime.server.on("GET", "/v0/tenants/{tenantId}/ops-canvas/snapshot", () =>
      makeHandoffSnapshot({ handoffWires: wires }),
    );
    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/ops-canvas/handoff-wires/{wireId}",
      () => {
        wires = wires.map((w) => ({ ...w, enabled: false }));
        return {
          cancelledPendingCount: 2,
          untouchedRunningDownstreamCount: 1,
          wire: wires[0]!,
        };
      },
    );
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/ops-canvas/handoff-wires/{wireId}",
      ({ params }) => {
        wires = wires.filter((w) => w.wireId !== params.wireId);
        return {
          cancelledPendingCount: 3,
          deleted: true,
          untouchedRunningDownstreamCount: 2,
          wireId: params.wireId ?? "hwire_cut_me",
        };
      },
    );

    renderStrictCanvas({ runtime });
    await screen.findByTestId("ops-canvas-handoff-pill-hwire_cut_me");

    // 1. Pause wire via Inspector -> PATCH enabled:false shows honest counts
    fireEvent.click(
      screen.getByTestId("ops-canvas-handoff-pill-body-hwire_cut_me"),
    );
    const toggleBtn = await screen.findByTestId(
      "ops-canvas-handoff-toggle-enabled",
    );
    expect(toggleBtn).toHaveAttribute("data-voice-risk", "never");
    fireEvent.click(toggleBtn);
    const pauseNotice = await screen.findByTestId("ops-canvas-status-notice");
    expect(pauseNotice).toHaveTextContent("2");
    expect(pauseNotice).toHaveTextContent("1");

    // 2. Cut & delete via ConfirmDialog -> DELETE removes wire & shows honest counts
    const cutBtn = screen.getByTestId("ops-canvas-handoff-inspector-cut");
    expect(cutBtn).toHaveAttribute("data-voice-risk", "never");
    fireEvent.click(cutBtn);

    const confirmCutBtn = await screen.findByRole("button", {
      name: "Cut & delete",
    });
    expect(confirmCutBtn).toHaveAttribute("data-voice-risk", "never");
    fireEvent.click(confirmCutBtn);

    await waitFor(() => {
      expect(
        screen.queryByTestId("ops-canvas-handoff-pill-hwire_cut_me"),
      ).toBeNull();
    });
    const cutNotice = await screen.findByTestId("ops-canvas-status-notice");
    expect(cutNotice).toHaveTextContent("3");
    expect(cutNotice).toHaveTextContent("2");
  });

  it("gates CSS wire flow animation strictly on visibility and prefers-reduced-motion, with zero SMIL <animate>, animate-pulse, or animate-ping", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/ops-canvas/snapshot", () =>
      makeHandoffSnapshot({
        handoffWires: [makeWire({ wireId: "hwire_anim" })],
      }),
    );

    // 1. Visible + normal motion -> CSS flow animation active, 0 SMIL <animate>, 0 animate-pulse/ping
    const normalView = renderStrictCanvas({ runtime });
    await screen.findByTestId("ops-canvas-handoff-wires-svg");
    expect(
      normalView.view.container.querySelectorAll(
        '[data-ops-wire-animated="true"].ops-canvas-wire-flow',
      ).length,
    ).toBe(1);
    expect(normalView.view.container.querySelectorAll("animate").length).toBe(
      0,
    );
    expect(
      normalView.view.container.querySelectorAll(
        ".animate-pulse, .animate-ping",
      ).length,
    ).toBe(0);

    // 2. Hidden tab -> 0 animated wires
    visibilityStateValue = "hidden";
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => {
      expect(
        normalView.view.container.querySelectorAll(
          '[data-ops-wire-animated="true"]',
        ).length,
      ).toBe(0);
    });
    normalView.view.unmount();

    // 3. prefers-reduced-motion: reduce -> 0 animated wires even while visible
    visibilityStateValue = "visible";
    mockMediaQueries({ mobile: false, reducedMotion: true });
    const reducedView = renderStrictCanvas({ runtime });
    await screen.findByTestId("ops-canvas-handoff-wires-svg");
    expect(
      reducedView.view.container.querySelectorAll(
        '[data-ops-wire-animated="true"]',
      ).length,
    ).toBe(0);
  });

  it("isolates tenant switches, hides write controls in readOnly fallback, and renders Mobile Auto-handoffs at 390px", async () => {
    // 1. Cross-tenant switch clears open inspector state
    const multiRuntime = createTestTeamHubRuntime();
    multiRuntime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      ({ params }) =>
        makeHandoffSnapshot({
          handoffWires: [makeWire({ wireId: `hwire_${params.tenantId}` })],
        }),
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const switchView = render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={multiRuntime}>
            <MemoryRouter initialEntries={["/t/ten-1/studio#canvas"]}>
              <Routes>
                <Route
                  element={
                    <>
                      <OpsCanvasView
                        StudioApprovalDrawer={StubApprovalDrawer}
                      />
                      <Link data-testid="go-ten-2" to="/t/ten-2/studio#canvas">
                        Tenant 2
                      </Link>
                    </>
                  }
                  path="/t/:tenantId/studio"
                />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    fireEvent.click(
      await screen.findByTestId("ops-canvas-handoff-pill-body-hwire_ten-1"),
    );
    expect(
      await screen.findByTestId("ops-canvas-handoff-inspector"),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("go-ten-2"));
    expect(
      await screen.findByTestId("ops-canvas-handoff-pill-hwire_ten-2"),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("ops-canvas-handoff-inspector")).toBeNull();
    switchView.unmount();

    // 2. Read-only fallback hides wire ports and quick-cut controls
    const roRuntime = createTestTeamHubRuntime();
    roRuntime.server.allowUnhandledRoutes();
    roRuntime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () => teamHubErrorResponse(503, "OPS_CANVAS_UNAVAILABLE", "Unavailable"),
    );
    const roView = renderStrictCanvas({ runtime: roRuntime });
    expect(
      await screen.findByTestId("ops-canvas-fallback-banner"),
    ).toBeInTheDocument();
    expect(
      roView.view.container.querySelectorAll("[data-ops-port-out]").length,
    ).toBe(0);
    roView.view.unmount();

    // 3. Mobile 390px outline renders Auto-handoffs with approve, pause/resume, and cut
    mockMediaQueries({ mobile: true, reducedMotion: false });
    const mobileRuntime = createTestTeamHubRuntime();
    const mobileWire = makeWire({
      pendingRuns: [
        {
          approvalRequestId: "hwapr_mob_1",
          hopCount: 1,
          operationId: "hwop_mob_1",
          reasonCode: "owner_approval_required",
          status: "awaiting_approval",
          updatedAt: "2026-12-26T10:00:00Z",
        },
      ],
      wireId: "hwire_mob_1",
    });
    mobileRuntime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () => makeHandoffSnapshot({ handoffWires: [mobileWire] }),
    );
    renderStrictCanvas({ runtime: mobileRuntime });
    expect(
      await screen.findByTestId("ops-canvas-mobile-handoffs"),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("ops-canvas-mobile-handoff-toggle-hwire_mob_1"),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("ops-canvas-mobile-handoff-cut-hwire_mob_1"),
    ).toBeInTheDocument();

    fireEvent.click(
      screen.getByTestId("ops-canvas-mobile-handoff-approve-hwire_mob_1"),
    );
    expect(
      await screen.findByTestId("ops-canvas-handoff-approval-card"),
    ).toBeInTheDocument();
  });

  it("hardens forward-compatible unknown enums, null snapshot/mutation fields, rapid double-click locks, and synchronous group creation (#2619)", async () => {
    const runtime = createTestTeamHubRuntime();
    let queuePostCalls = 0;
    let cancelDeleteCalls = 0;
    let exportGetCalls = 0;
    const layoutGroupCounts: number[] = [];

    let resolveQueuePost: (() => void) | null = null;
    let resolveCancelDelete: (() => void) | null = null;
    let resolveExportGet: (() => void) | null = null;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () => {
        const base = makeHandoffSnapshot({
          conflicts: [
            {
              conflictId: "conf-null-test",
              nodeA: "task:wi-1",
              nodeB: "task:wi-2",
              reasonKind:
                "unknown_future_conflict" as unknown as "resource_lock",
              resourceKey: "comp-1:lock-1",
              severity: "warning",
            },
            null as unknown as OpsCanvasSnapshotResponse["conflicts"][number],
          ],
          handoffWires: [
            makeWire({ wireId: "hwire_null_guard" }),
            null as unknown as OpsCanvasHandoffWire,
          ],
          nodes: [
            ...makeHandoffSnapshot().nodes,
            null as unknown as OpsCanvasNode,
            {
              blockedBy: [],
              id: "workflow:wf-future-1",
              kind: "workflow" as unknown as OpsCanvasNode["kind"],
              status: "paused" as unknown as OpsCanvasNode["status"],
              summary: "Forward-compatible node",
              title: "Future Workflow Node",
              triggers: [],
              updatedAt: "2026-12-26T10:00:00Z",
            },
          ],
          queueRules: [
            null as unknown as OpsCanvasSnapshotResponse["queueRules"][number],
            {
              createdAt: "2026-12-26T10:00:00Z",
              operationId: "op_existing_1",
              queuedNodeId: "task:wi-2",
              ruleId: "qrule_existing_1",
              status: "queued",
              updatedAt: "2026-12-26T10:00:00Z",
              waitForNodeId: "task:wi-1",
            },
          ],
        });
        return {
          ...base,
          layout: {
            ...base.layout,
            groups: [
              {
                height: 280,
                id: "grp_null_label",
                label: null as unknown as string,
                nodeIds: [],
                width: 420,
                x: -10,
                y: -20,
              },
              null as unknown as OpsCanvasSnapshotResponse["layout"]["groups"][number],
            ],
            nodes: {
              ...base.layout.nodes,
              "workflow:wf-future-1": {
                height: 144,
                width: 300,
                x: 420,
                y: 600,
              },
            },
          },
        };
      },
    );

    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/ops-canvas/queue-after",
      async () => {
        queuePostCalls += 1;
        await new Promise<void>((resolve) => {
          resolveQueuePost = resolve;
        });
        // Malformed null rule response must degrade gracefully with zero TypeError
        return Response.json(
          { idempotentReplay: false, rule: null },
          { status: 201 },
        );
      },
    );

    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/ops-canvas/queue-after/{ruleId}",
      async ({ params }) => {
        cancelDeleteCalls += 1;
        await new Promise<void>((resolve) => {
          resolveCancelDelete = resolve;
        });
        return {
          cancelledAt: "2026-12-26T10:05:00Z",
          rule: null,
          ruleId: params.ruleId ?? "qrule_existing_1",
          status: "cancelled",
        };
      },
    );

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/export.canvas",
      async () => {
        exportGetCalls += 1;
        await new Promise<void>((resolve) => {
          resolveExportGet = resolve;
        });
        return { edges: [], nodes: [] };
      },
    );

    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/ops-canvas/layout",
      ({ body }) => {
        const payload = body as OpsCanvasSnapshotResponse["layout"];
        layoutGroupCounts.push(payload.groups.length);
        return {
          ...payload,
          updatedAt: "2026-12-26T10:06:00Z",
          version: 1,
          viewMode: payload.viewMode ?? "topology",
        };
      },
    );

    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:ops-2619");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(
      () => undefined,
    );

    const { view } = renderStrictCanvas({ runtime, simple: true });

    // 1. Unknown forward-compatible node kind="workflow" & status="paused" renders with zero crash
    expect(
      await screen.findByTestId("ops-canvas-node-workflow:wf-future-1"),
    ).toBeInTheDocument();
    expect(screen.getByText("Future Workflow Node")).toBeInTheDocument();

    // 2. Group with label: null renames + Enter cleanly with zero TypeError
    fireEvent.click(
      screen.getByTestId("ops-canvas-group-rename-grp_null_label"),
    );
    const renameInput = await screen.findByTestId(
      "ops-canvas-group-input-grp_null_label",
    );
    fireEvent.change(renameInput, { target: { value: "Renamed Group" } });
    fireEvent.keyDown(renameInput, { key: "Enter" });
    await waitFor(() => {
      expect(screen.getByText("Renamed Group")).toBeInTheDocument();
    });

    // 3. Rapid synchronous double-click on New group from 1 existing group -> produces 3 total groups (1 -> 2 -> 3)
    const newGroupBtn = screen.getByTestId("ops-canvas-new-group");
    layoutGroupCounts.length = 0;
    fireEvent.click(newGroupBtn);
    fireEvent.click(newGroupBtn);
    await waitFor(() => {
      expect(
        view.container.querySelectorAll("[data-ops-group-id]").length,
      ).toBe(3);
    });
    expect(layoutGroupCounts).toEqual([2, 3]);

    // 4. Rapid synchronous double-clicks on submitQueueAfter fire strictly 1 POST + handle { rule: null }
    fireEvent.click(screen.getByTestId("ops-canvas-conflict-toggle"));
    const conflictQueueBtn = screen.getByTestId(
      "ops-canvas-conflict-queue-conf-null-test",
    );
    fireEvent.click(conflictQueueBtn);
    fireEvent.click(conflictQueueBtn);
    await waitFor(() => {
      expect(queuePostCalls).toBe(1);
    });
    act(() => {
      resolveQueuePost?.();
    });
    expect(
      await screen.findByTestId("ops-canvas-status-notice"),
    ).toBeInTheDocument();

    // 5. Rapid synchronous double-clicks on handleCancelQueueRule fire strictly 1 DELETE
    const cancelQueueBtn = screen.getByTestId(
      "ops-canvas-cancel-queue-qrule_existing_1",
    );
    fireEvent.click(cancelQueueBtn);
    fireEvent.click(cancelQueueBtn);
    await waitFor(() => {
      expect(cancelDeleteCalls).toBe(1);
    });
    act(() => {
      resolveCancelDelete?.();
    });

    // 6. Rapid synchronous double-clicks on handleExportCanvas fire strictly 1 GET
    const exportBtn = screen.getByTestId("ops-canvas-export");
    fireEvent.click(exportBtn);
    fireEvent.click(exportBtn);
    await waitFor(() => {
      expect(exportGetCalls).toBe(1);
    });
    act(() => {
      resolveExportGet?.();
    });
  });

  it("survives chaos snapshots and { wire: null } mutation payloads across cut, toggle, create, and approve (Gate P1-1)", async () => {
    const runtime = createTestTeamHubRuntime();
    let patchCalls = 0;
    let createCalls = 0;
    let approveCalls = 0;
    let deleteCalls = 0;

    const approvalWire = makeWire({
      pendingRuns: [
        {
          approvalRequestId: "hwapr_chaos_1",
          hopCount: 1,
          operationId: "hwop_chaos_1",
          reasonCode: "cross_trust_domain",
          status: "awaiting_approval",
          updatedAt: "2026-12-26T10:03:00Z",
        },
      ],
      wireId: "hwire_chaos_primary",
    });
    const missingPendingWire = {
      ...makeWire({
        source: { id: "side-1", kind: "room" },
        target: { id: "agent-2", kind: "agent" },
        wireId: "hwire_missing_pending",
      }),
      pendingRuns: undefined as unknown as OpsCanvasHandoffWire["pendingRuns"],
    };

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () => {
        const base = makeHandoffSnapshot();
        return {
          ...base,
          edges: [
            ...base.edges,
            null as unknown as OpsCanvasSnapshotResponse["edges"][number],
          ],
          handoffWires: [
            null as unknown as OpsCanvasHandoffWire,
            missingPendingWire,
            approvalWire,
          ],
          nodes: [
            null as unknown as OpsCanvasNode,
            ...base.nodes.map((node, index) =>
              index === 0
                ? {
                    ...node,
                    blockedBy:
                      undefined as unknown as OpsCanvasNode["blockedBy"],
                  }
                : node,
            ),
            {
              agentId: "agent-1",
              approvalId: "hwapr_chaos_1",
              blockedBy: undefined as unknown as OpsCanvasNode["blockedBy"],
              id: "approval:hwapr_chaos_1",
              kind: "approval",
              roomId: "room-1",
              status: "needs_you",
              summary: "Awaiting owner approval",
              title: "Chaos approval",
              triggers: [],
              updatedAt: "2026-12-26T10:03:00Z",
            },
          ],
        };
      },
    );
    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/ops-canvas/handoff-wires/{wireId}",
      () => {
        patchCalls += 1;
        return Response.json({
          cancelledPendingCount: 1,
          untouchedRunningDownstreamCount: 0,
          wire: null,
        });
      },
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/ops-canvas/handoff-wires",
      () => {
        createCalls += 1;
        return Response.json(
          { idempotentReplay: false, wire: null },
          { status: 201 },
        );
      },
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/ops-canvas/handoff-wires/{wireId}/approve",
      () => {
        approveCalls += 1;
        return Response.json({
          idempotentReplay: false,
          receipt: {
            hopCount: 1,
            operationId: "hwop_chaos_1",
            status: "dispatched",
            updatedAt: "2026-12-26T10:04:00Z",
          },
          wire: null,
        });
      },
    );
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/ops-canvas/handoff-wires/{wireId}",
      ({ params }) => {
        deleteCalls += 1;
        return {
          cancelledPendingCount: 1,
          deleted: true,
          untouchedRunningDownstreamCount: 1,
          wireId: params.wireId ?? "hwire_chaos_primary",
        };
      },
    );

    renderStrictCanvas({ runtime });
    const stage = await screen.findByTestId("ops-canvas-stage");

    // 1. Toggle on chaos snapshot with { wire: null } response
    fireEvent.click(
      await screen.findByTestId(
        "ops-canvas-handoff-pill-body-hwire_chaos_primary",
      ),
    );
    fireEvent.click(
      await screen.findByTestId("ops-canvas-handoff-toggle-enabled"),
    );
    await waitFor(() => {
      expect(patchCalls).toBe(1);
    });

    // 2. Approve on chaos snapshot with { wire: null } response
    fireEvent.click(
      screen.getByTestId("ops-canvas-handoff-inspector-review-hwop_chaos_1"),
    );
    fireEvent.click(
      await screen.findByTestId("ops-canvas-handoff-approve-btn"),
    );
    await waitFor(() => {
      expect(approveCalls).toBe(1);
    });

    // 3. Create wire with { wire: null } response
    dragWire(stage, "task:wi-1", "agent:agent-2", 21);
    fireEvent.change(
      await screen.findByTestId("ops-canvas-handoff-prompt-input"),
      { target: { value: "Chaos create check" } },
    );
    fireEvent.click(screen.getByTestId("ops-canvas-handoff-config-submit"));
    await waitFor(() => {
      expect(createCalls).toBe(1);
    });

    // 4. Cut & delete executes optimistic removeWireFromSnapshot over null nodes/wires and missing pendingRuns/blockedBy
    fireEvent.click(
      screen.getByTestId("ops-canvas-handoff-pill-body-hwire_missing_pending"),
    );
    fireEvent.click(
      await screen.findByTestId("ops-canvas-handoff-inspector-cut"),
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Cut & delete" }),
    );
    await waitFor(() => {
      expect(deleteCalls).toBe(1);
    });
  });

  it("never misreports unknown/undefined reasonCode and prioritizes pendingApproval reason over stale lastRunReceipt (Gate P1-2)", async () => {
    const ownerApprovalLabel = formatHandoffReasonCode(
      "owner_approval_required",
      translate,
    );
    expect(formatHandoffReasonCode(undefined, translate)).not.toBe(
      ownerApprovalLabel,
    );
    expect(formatHandoffReasonCode("future_policy_gate", translate)).not.toBe(
      ownerApprovalLabel,
    );
    expect(formatHandoffReasonCode(undefined, translate, "dispatched")).toBe(
      "Handoff dispatched.",
    );
    expect(
      formatHandoffReasonCode(
        "future_policy_gate",
        translate,
        "awaiting_approval",
      ),
    ).toBe("Waiting for your approval before sending.");

    const wireWithBoth = makeWire({
      lastRunReceipt: {
        chainId: "hchain_prev_1",
        hopCount: 1,
        operationId: "hwop_prev_1",
        reasonCode: "owner_approved",
        status: "dispatched",
        updatedAt: "2026-12-26T09:58:00Z",
      },
      pendingRuns: [
        {
          approvalRequestId: "hwapr_prio_1",
          hopCount: 2,
          operationId: "hwop_prio_1",
          reasonCode: "cross_trust_domain",
          status: "awaiting_approval",
          updatedAt: "2026-12-26T10:03:00Z",
        },
      ],
      wireId: "hwire_prio_1",
    });

    // 1. Desktop inspector shows pendingApproval risk reason prominently
    const desktopRuntime = createTestTeamHubRuntime();
    desktopRuntime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () => makeHandoffSnapshot({ handoffWires: [wireWithBoth] }),
    );
    const desktop = renderStrictCanvas({ runtime: desktopRuntime });
    fireEvent.click(
      await screen.findByTestId("ops-canvas-handoff-pill-body-hwire_prio_1"),
    );
    const pendingBox = await screen.findByTestId(
      "ops-canvas-handoff-inspector-pending-approval",
    );
    expect(pendingBox).toHaveTextContent(
      "Crosses a privacy or trust boundary between workspaces, computers, or rooms.",
    );
    expect(pendingBox).not.toHaveTextContent("Approved by owner and sent.");
    desktop.view.unmount();

    // 2. Mobile outline card displays pendingApproval reason instead of stale lastRunReceipt
    mockMediaQueries({ mobile: true, reducedMotion: false });
    const mobileRuntime = createTestTeamHubRuntime();
    mobileRuntime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () => makeHandoffSnapshot({ handoffWires: [wireWithBoth] }),
    );
    renderStrictCanvas({ runtime: mobileRuntime });
    const mobileReason = await screen.findByTestId(
      "ops-canvas-mobile-handoff-reason-hwire_prio_1",
    );
    expect(mobileReason).toHaveTextContent(
      "Crosses a privacy or trust boundary between workspaces, computers, or rooms.",
    );
    expect(mobileReason).not.toHaveTextContent("Approved by owner and sent.");
  });

  it("preserves unsaved prompt draft across updatedAt/pause refreshes and wraps full Cut-to-Cancel notice without truncation (Gate P2-1 & P2-2)", async () => {
    const runtime = createTestTeamHubRuntime();
    let currentWire = makeWire({
      handoffPromptTemplate: "Initial saved prompt.",
      updatedAt: "2026-12-26T10:00:00Z",
      wireId: "hwire_draft_preserve",
    });
    let savedPrompts: string[] = [];

    runtime.server.on("GET", "/v0/tenants/{tenantId}/ops-canvas/snapshot", () =>
      makeHandoffSnapshot({ handoffWires: [currentWire] }),
    );
    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/ops-canvas/handoff-wires/{wireId}",
      ({ body }) => {
        const req = body as {
          enabled?: boolean;
          handoffPromptTemplate?: string;
        };
        if (typeof req.handoffPromptTemplate === "string") {
          savedPrompts = [...savedPrompts, req.handoffPromptTemplate];
        }
        currentWire = {
          ...currentWire,
          enabled: req.enabled ?? currentWire.enabled,
          handoffPromptTemplate:
            req.handoffPromptTemplate ?? currentWire.handoffPromptTemplate,
          updatedAt:
            req.enabled === false
              ? "2026-12-26T10:15:00Z"
              : "2026-12-26T10:20:00Z",
        };
        return {
          cancelledPendingCount: req.enabled === false ? 2 : 0,
          untouchedRunningDownstreamCount: req.enabled === false ? 1 : 0,
          wire: currentWire,
        };
      },
    );
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/ops-canvas/handoff-wires/{wireId}",
      ({ params }) => ({
        cancelledPendingCount: 2,
        deleted: true,
        untouchedRunningDownstreamCount: 1,
        wireId: params.wireId ?? "hwire_draft_preserve",
      }),
    );

    renderStrictCanvas({ runtime });
    fireEvent.click(
      await screen.findByTestId(
        "ops-canvas-handoff-pill-body-hwire_draft_preserve",
      ),
    );

    const promptInput = await screen.findByTestId(
      "ops-canvas-handoff-inspector-prompt",
    );
    fireEvent.change(promptInput, {
      target: { value: "Unsaved operator draft must survive pause toggle." },
    });

    // Toggle pause -> updates wire.enabled and wire.updatedAt + triggers snapshot refetch
    fireEvent.click(screen.getByTestId("ops-canvas-handoff-toggle-enabled"));
    const pauseNotice = await screen.findByTestId("ops-canvas-status-notice");
    expect(pauseNotice).toHaveTextContent(
      "Wire paused: 2 pending handoff cancelled; 1 running downstream untouched.",
    );
    expect(pauseNotice.className).not.toContain("truncate");
    const noticeTextEl = pauseNotice.querySelector("span");
    expect(noticeTextEl?.className ?? "").not.toContain("truncate");
    expect(noticeTextEl?.className ?? "").toContain("whitespace-normal");

    // Unsaved draft MUST remain intact after wire.updatedAt changed
    expect(
      screen.getByTestId("ops-canvas-handoff-inspector-prompt"),
    ).toHaveValue("Unsaved operator draft must survive pause toggle.");

    // Saving persists the unsaved draft
    fireEvent.click(screen.getByTestId("ops-canvas-handoff-inspector-save"));
    await waitFor(() => {
      expect(savedPrompts).toEqual([
        "Unsaved operator draft must survive pause toggle.",
      ]);
    });

    // Cut & delete also renders full unclipped notice ending with "untouched."
    fireEvent.click(screen.getByTestId("ops-canvas-handoff-inspector-cut"));
    fireEvent.click(
      await screen.findByRole("button", { name: "Cut & delete" }),
    );
    const cutNotice = await screen.findByTestId("ops-canvas-status-notice");
    await waitFor(() => {
      expect(cutNotice).toHaveTextContent(
        "Wire cut: 2 pending handoff cancelled; 1 running downstream untouched.",
      );
    });
    expect(cutNotice.className).not.toContain("truncate");
  });

  it("defends resolveWireEndpointNodeId, countCodePoints, validateHandoffPrompt, and safeValidHandoffWires against null/malformed chaos inputs (#2695)", () => {
    const geomMap = new Map([
      ["room:room-1", { height: 152, width: 296, x: 0, y: 0 }],
      ["agent:agent-1", { height: 152, width: 296, x: 400, y: 0 }],
    ]);
    const nodes = makeHandoffSnapshot().nodes;

    expect(resolveWireEndpointNodeId(null, geomMap, nodes)).toBeNull();
    expect(resolveWireEndpointNodeId(undefined, geomMap, nodes)).toBeNull();
    expect(
      resolveWireEndpointNodeId(
        { kind: "room" } as unknown as OpsCanvasHandoffWire["source"],
        geomMap,
        nodes,
      ),
    ).toBeNull();
    expect(
      resolveWireEndpointNodeId(
        {
          id: null,
          kind: "room",
        } as unknown as OpsCanvasHandoffWire["source"],
        geomMap,
        nodes,
      ),
    ).toBeNull();
    expect(
      resolveWireEndpointNodeId(
        { id: 123, kind: "agent" } as unknown as OpsCanvasHandoffWire["target"],
        geomMap,
        nodes,
      ),
    ).toBeNull();
    expect(
      resolveWireEndpointNodeId({ id: "   ", kind: "room" }, geomMap, nodes),
    ).toBeNull();

    expect(countCodePoints(null)).toBe(0);
    expect(countCodePoints(undefined)).toBe(0);
    expect(countCodePoints(42)).toBe(0);
    expect(countCodePoints({ text: "x" })).toBe(0);
    expect(validateHandoffPrompt(null)).toEqual({
      codePoints: 0,
      error: "empty",
      ok: false,
      trimmed: "",
    });
    expect(validateHandoffPrompt(undefined)).toEqual({
      codePoints: 0,
      error: "empty",
      ok: false,
      trimmed: "",
    });

    const sanitized = safeValidHandoffWires([
      null,
      undefined,
      {
        source: { kind: "room" },
        target: { id: "agent-1", kind: "agent" },
        wireId: "hw-missing-source-id",
      },
      {
        source: { id: null, kind: "room" },
        target: { id: "agent-1", kind: "agent" },
        wireId: "hw-null-source-id",
      },
      {
        source: { id: "room-1", kind: "room" },
        target: { kind: "agent" },
        wireId: "hw-missing-target-id",
      },
      {
        source: { id: "room-1", kind: "room" },
        target: null,
        wireId: "hw-null-target",
      },
      {
        ...makeWire({ wireId: "hw-null-prompt" }),
        handoffPromptTemplate: null,
      },
    ]);
    expect(sanitized).toHaveLength(1);
    expect(sanitized[0]?.wireId).toBe("hw-null-prompt");
    expect(sanitized[0]?.handoffPromptTemplate).toBe("");
  });

  it("renders desktop and mobile cleanly with malformed wires missing source.id/target.id and opens/edits handoffPromptTemplate:null wire in Inspector (#2695)", async () => {
    let savedPrompts: string[] = [];
    let currentNullPromptWire: Record<string, unknown> = {
      ...makeWire({ wireId: "hw-null-prompt" }),
      handoffPromptTemplate: null,
    };
    const buildChaosWires = () => [
      null,
      {
        enabled: true,
        handoffPromptTemplate: "Broken missing source.id",
        maxHops: 5,
        pendingRuns: [],
        requireOwnerApproval: false,
        source: { kind: "room" },
        target: { id: "agent-1", kind: "agent" },
        trigger: "on_complete",
        wireId: "hw-missing-source-id",
      },
      {
        enabled: true,
        handoffPromptTemplate: "Broken null source.id",
        maxHops: 5,
        pendingRuns: [],
        requireOwnerApproval: false,
        source: { id: null, kind: "room" },
        target: { id: "agent-1", kind: "agent" },
        trigger: "on_complete",
        wireId: "hw-null-source-id",
      },
      {
        enabled: true,
        handoffPromptTemplate: "Broken missing target.id",
        maxHops: 5,
        pendingRuns: [],
        requireOwnerApproval: false,
        source: { id: "room-1", kind: "room" },
        target: { kind: "agent" },
        trigger: "on_complete",
        wireId: "hw-missing-target-id",
      },
      {
        enabled: true,
        handoffPromptTemplate: "Broken null target",
        maxHops: 5,
        pendingRuns: [],
        requireOwnerApproval: false,
        source: { id: "room-1", kind: "room" },
        target: null,
        trigger: "on_complete",
        wireId: "hw-null-target",
      },
      currentNullPromptWire,
      {
        ...makeWire({ wireId: "hw-undef-prompt" }),
        handoffPromptTemplate: undefined,
      },
    ];

    // 1. Desktop canvas under StrictMode: malformed wires dropped, valid hw-null-prompt renders & opens Inspector cleanly
    const desktopRuntime = createTestTeamHubRuntime();
    desktopRuntime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () => ({
        ...makeHandoffSnapshot(),
        handoffWires: buildChaosWires(),
      }),
    );
    desktopRuntime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/ops-canvas/handoff-wires/{wireId}",
      ({ body }) => {
        const req = body as { handoffPromptTemplate?: string };
        if (typeof req.handoffPromptTemplate === "string") {
          savedPrompts = [...savedPrompts, req.handoffPromptTemplate];
          currentNullPromptWire = {
            ...currentNullPromptWire,
            handoffPromptTemplate: req.handoffPromptTemplate,
            updatedAt: "2026-12-26T10:30:00Z",
          };
        }
        return {
          cancelledPendingCount: 0,
          untouchedRunningDownstreamCount: 0,
          wire: currentNullPromptWire,
        };
      },
    );

    const desktopView = renderStrictCanvas({ runtime: desktopRuntime });
    const nullPromptPill = await screen.findByTestId(
      "ops-canvas-handoff-pill-body-hw-null-prompt",
    );
    expect(
      screen.queryByTestId("ops-canvas-handoff-pill-body-hw-missing-source-id"),
    ).toBeNull();
    expect(
      screen.queryByTestId("ops-canvas-handoff-pill-body-hw-null-source-id"),
    ).toBeNull();
    expect(
      screen.queryByTestId("ops-canvas-handoff-pill-body-hw-missing-target-id"),
    ).toBeNull();

    // Clicking the null-prompt wire opens Handoff Inspector with 0 codepoints and allows editing + saving
    fireEvent.click(nullPromptPill);
    const inspector = await screen.findByTestId("ops-canvas-handoff-inspector");
    expect(inspector).toHaveTextContent("0 / 2,000");
    const promptInput = screen.getByTestId(
      "ops-canvas-handoff-inspector-prompt",
    );
    expect(promptInput).toHaveValue("");

    fireEvent.change(promptInput, {
      target: { value: "Recovered prompt template after null snapshot." },
    });
    fireEvent.click(screen.getByTestId("ops-canvas-handoff-inspector-save"));
    await waitFor(() => {
      expect(savedPrompts).toEqual([
        "Recovered prompt template after null snapshot.",
      ]);
    });
    desktopView.view.unmount();

    // 2. Mobile outline (<768px) under StrictMode: renders cleanly with zero crash
    mobileMatchMedia = true;
    const mobileRuntime = createTestTeamHubRuntime();
    mobileRuntime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () => ({
        ...makeHandoffSnapshot(),
        handoffWires: buildChaosWires(),
      }),
    );

    renderStrictCanvas({ runtime: mobileRuntime });
    expect(
      await screen.findByTestId("ops-canvas-mobile-handoff-hw-null-prompt"),
    ).toBeInTheDocument();
    expect(
      screen.queryByTestId("ops-canvas-mobile-handoff-hw-missing-source-id"),
    ).toBeNull();
  });
});
