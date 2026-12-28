import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { StrictMode, type ComponentProps, type ContextType } from "react";
import { Link, MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { StudioApprovalDrawer } from "@/features/live-studio/studio-approval-drawer";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import {
  formatHandoffReasonCode,
  formatOpsCanvasError,
} from "./ops-canvas-handoff-model";
import type {
  OpsCanvasErrorCode,
  OpsCanvasHandoffWire,
  OpsCanvasMobileOutlineResponse,
  OpsCanvasMountedContextResponse,
  OpsCanvasNode,
  OpsCanvasProjectZone,
  OpsCanvasSnapshotResponse,
} from "./ops-canvas-types";
import OpsCanvasView from "./ops-canvas-view";
import { OpsCanvasZoneContextPopover } from "./ops-canvas-zone-context-popover";
import { OpsCanvasZoneInspector } from "./ops-canvas-zone-inspector";
import {
  OPS_CANVAS_ZONE_PRESET_COLORS,
  buildFallbackMobileOutline,
  computeNodeZoneMembershipDiff,
  computeZoneMountedSlotCountClient,
  generateZoneOperationId,
  getZonesForNode,
  nodeToZoneMember,
  normalizeZoneColor,
  reconcileZoneCanvasFrames,
  resolveZoneMemberNodeIds,
  validateZoneTitle,
  validateZoneWikiPageKeyClient,
} from "./ops-canvas-zone-model";

let visibilityStateValue: DocumentVisibilityState = "visible";
let mobileMatchMedia = false;

function mockMediaQueries(options: { mobile?: boolean }) {
  mobileMatchMedia = options.mobile ?? false;
  Object.defineProperty(window, "matchMedia", {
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

function makeZone(
  overrides: Partial<OpsCanvasProjectZone> = {},
): OpsCanvasProjectZone {
  return {
    color: "#2563EB",
    createdAt: "2026-12-26T10:00:00Z",
    memberAgentIds: [],
    memberRoomIds: ["room-1"],
    mountedSlotCount: 1,
    operationId: "pzui_seed_1",
    paused: false,
    sharedWikiRefs: [
      {
        documentId: "doc-launch-spec",
        kind: "document",
        readOnly: true,
        refId: "ref-doc-launch-spec",
        title: "Launch Spec v2",
      },
    ],
    title: "Launch War Room",
    updatedAt: "2026-12-26T10:00:00Z",
    zoneId: "pzone_launch",
    ...overrides,
  };
}

function makeZoneSnapshot(
  overrides: Partial<OpsCanvasSnapshotResponse> = {},
): OpsCanvasSnapshotResponse {
  return {
    conflicts: [],
    edges: [],
    generatedAt: "2026-12-26T10:00:00Z",
    handoffWires: [],
    layout: {
      groups: [
        {
          color: "#2563EB",
          height: 320,
          id: "pzone_launch",
          label: "Launch War Room",
          nodeIds: ["room:room-1"],
          width: 480,
          x: 0,
          y: 0,
        },
        {
          height: 280,
          id: "grp-visual-only",
          label: "Visual Notes",
          nodeIds: [],
          width: 420,
          x: 900,
          y: 0,
        },
      ],
      nodes: {
        "agent:agent-1": { height: 144, width: 300, x: 560, y: 80 },
        "agent:agent-2": { height: 144, width: 300, x: 560, y: 280 },
        "room:room-1": { height: 144, width: 300, x: 40, y: 80 },
        "task:wi-1": { height: 144, width: 300, x: 560, y: 480 },
      },
      updatedAt: "2026-12-26T10:00:00Z",
      version: 1,
      viewMode: "topology",
      viewport: { x: 20, y: 20, zoom: 1 },
    },
    nodes: [
      {
        blockedBy: [],
        id: "room:room-1",
        kind: "room",
        roomId: "room-1",
        status: "working",
        summary: "Coordinating release launch",
        title: "Release Room",
        triggers: [],
        updatedAt: "2026-12-26T10:01:00Z",
      },
      {
        agentId: "agent-1",
        blockedBy: [],
        id: "agent:agent-1",
        kind: "agent",
        status: "working",
        summary: "Running pre-release verification",
        title: "QA Reviewer",
        triggers: [],
        updatedAt: "2026-12-26T10:02:00Z",
      },
      {
        agentId: "agent-2",
        blockedBy: [],
        id: "agent:agent-2",
        kind: "agent",
        status: "waiting",
        summary: "Standing by for release notes",
        title: "Docs Writer",
        triggers: [],
        updatedAt: "2026-12-26T10:00:00Z",
      },
      {
        blockedBy: [],
        id: "task:wi-1",
        kind: "task",
        status: "waiting",
        summary: "Build verification artifact",
        taskId: "wi-1",
        title: "Build Artifact",
        triggers: [],
        updatedAt: "2026-12-26T10:00:00Z",
      },
    ],
    queueRules: [],
    revision: "rev-zone-1",
    zones: [makeZone()],
    ...overrides,
  };
}

function StubApprovalDrawer({
  agent,
  onClose,
}: ComponentProps<typeof StudioApprovalDrawer>) {
  return (
    <div data-testid="stub-approval-drawer">
      <span>{agent.display_name}</span>
      <button onClick={onClose} type="button">
        Close
      </button>
    </div>
  );
}

function renderStrictCanvas(options?: {
  runtime?: ReturnType<typeof createTestTeamHubRuntime>;
  simple?: boolean;
  tenantId?: string;
}) {
  const runtime = options?.runtime ?? createTestTeamHubRuntime();
  const tenantId = options?.tenantId ?? runtime.seed.tenant.id;
  const queryClient = new QueryClient({
    defaultOptions: {
      mutations: { retry: false },
      queries: { retry: false },
    },
  });

  const view = render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <InterfaceContext.Provider
            value={
              {
                simple: options?.simple ?? false,
              } as unknown as NonNullable<ContextType<typeof InterfaceContext>>
            }
          >
            <MemoryRouter initialEntries={[`/t/${tenantId}/studio#canvas`]}>
              <Routes>
                <Route
                  element={
                    <>
                      <Link
                        data-testid="switch-tenant-2"
                        to="/t/ten-beta/studio#canvas"
                      >
                        Switch
                      </Link>
                      <OpsCanvasView
                        StudioApprovalDrawer={StubApprovalDrawer}
                      />
                    </>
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

  return { queryClient, runtime, view };
}

function dragNodeBy(
  nodeEl: HTMLElement,
  stageEl: HTMLElement,
  dx: number,
  dy: number,
) {
  fireEvent.pointerDown(nodeEl, {
    button: 0,
    clientX: 100,
    clientY: 100,
    pointerId: 11,
  });
  fireEvent.pointerMove(stageEl, {
    button: 0,
    clientX: 100 + dx,
    clientY: 100 + dy,
    pointerId: 11,
  });
  fireEvent.pointerUp(stageEl, {
    button: 0,
    clientX: 100 + dx,
    clientY: 100 + dy,
    pointerId: 11,
  });
}

describe("Ops Canvas Track A Wave A2b — Project Context Zones & Dynamic Permissions", () => {
  beforeEach(() => {
    visibilityStateValue = "visible";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibilityStateValue,
    });
    mockMediaQueries({ mobile: false });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("validates pure zone helpers: nodeToZoneMember, reconcileZoneCanvasFrames, UTF-16 emoji titles, wikiPageKey, and buildFallbackMobileOutline", () => {
    const roomNode: OpsCanvasNode = {
      blockedBy: [],
      id: "room:r1",
      kind: "room",
      roomId: "r1",
      status: "working",
      summary: "",
      title: "Room 1",
      triggers: [],
      updatedAt: "2026-12-26T10:00:00Z",
    };
    const sideChatNode: OpsCanvasNode = {
      ...roomNode,
      id: "side_chat:sc1",
      kind: "side_chat",
      roomId: "sc1",
    };
    const agentNode: OpsCanvasNode = {
      ...roomNode,
      agentId: "a1",
      id: "agent:a1",
      kind: "agent",
      roomId: undefined,
    };
    const taskNode: OpsCanvasNode = {
      ...roomNode,
      id: "task:t1",
      kind: "task",
      roomId: undefined,
      taskId: "t1",
    };
    const automationNode: OpsCanvasNode = {
      ...roomNode,
      id: "automation:aut1",
      kind: "automation",
      roomId: undefined,
    };
    const approvalNode: OpsCanvasNode = {
      ...roomNode,
      approvalId: "apr1",
      id: "approval:apr1",
      kind: "approval",
      roomId: undefined,
      status: "needs_you",
    };

    expect(nodeToZoneMember(roomNode)).toEqual({ id: "r1", kind: "room" });
    expect(nodeToZoneMember(sideChatNode)).toEqual({ id: "sc1", kind: "room" });
    expect(nodeToZoneMember(agentNode)).toEqual({ id: "a1", kind: "agent" });
    expect(nodeToZoneMember(taskNode)).toBeNull();
    expect(nodeToZoneMember(automationNode)).toBeNull();
    expect(nodeToZoneMember(approvalNode)).toBeNull();

    // UTF-16 surrogate-pair emoji codepoint limits (120 allowed, 121 rejected)
    const exact120 = "🚀".repeat(120);
    const over121 = "🚀".repeat(121);
    expect(validateZoneTitle(exact120)).toEqual({
      codePoints: 120,
      ok: true,
      trimmed: exact120,
    });
    expect(validateZoneTitle(over121).ok).toBe(false);
    expect(validateZoneTitle(over121).error).toBe("too_long");
    expect(validateZoneTitle("   ").error).toBe("empty");

    // Wiki page key validation matching Go rules
    expect(validateZoneWikiPageKeyClient("Release/Checklist")).toEqual({
      canonical: "release/checklist.md",
      ok: true,
    });
    expect(validateZoneWikiPageKeyClient("")).toMatchObject({ ok: false });
    expect(validateZoneWikiPageKeyClient("a/../b.md")).toMatchObject({
      ok: false,
    });
    expect(validateZoneWikiPageKeyClient("docs//guide.md")).toMatchObject({
      ok: false,
    });
    expect(validateZoneWikiPageKeyClient("docs\\guide.md")).toMatchObject({
      ok: false,
    });
    expect(validateZoneWikiPageKeyClient("docs/*.md")).toMatchObject({
      ok: false,
    });
    expect(validateZoneWikiPageKeyClient("docs/\u0007bad.md")).toMatchObject({
      ok: false,
    });
    expect(validateZoneWikiPageKeyClient("a".repeat(513))).toMatchObject({
      ok: false,
    });

    // OperationId & color normalization & slot count
    expect(generateZoneOperationId()).toMatch(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
    expect(normalizeZoneColor("2")).toBe(OPS_CANVAS_ZONE_PRESET_COLORS[1]);
    expect(normalizeZoneColor("#059669")).toBe("#059669");
    expect(normalizeZoneColor("invalid")).toBe(
      OPS_CANVAS_ZONE_PRESET_COLORS[0],
    );

    const activeZone = makeZone({
      memberAgentIds: ["a1"],
      memberRoomIds: ["r1"],
      title: "Server Authoritative Title",
      zoneId: "pzone_active",
    });
    expect(computeZoneMountedSlotCountClient(activeZone)).toBe(2);
    expect(
      resolveZoneMemberNodeIds(activeZone, [roomNode, agentNode, taskNode]),
    ).toEqual(["room:r1", "agent:a1"]);
    expect(getZonesForNode([activeZone], agentNode)).toHaveLength(1);
    expect(getZonesForNode([activeZone], taskNode)).toHaveLength(0);

    // Reconcile frames: keeps grp_*, hides orphaned pzone_archived, overrides label/nodeIds on pzone_active
    const reconciled = reconcileZoneCanvasFrames(
      [activeZone],
      [roomNode, agentNode, taskNode],
      [
        {
          height: 280,
          id: "grp-keep",
          label: "Keep Visual Group",
          nodeIds: ["task:t1"],
          width: 400,
          x: 10,
          y: 10,
        },
        {
          height: 300,
          id: "pzone_archived_orphan",
          label: "Stale Archived",
          nodeIds: [],
          width: 400,
          x: 20,
          y: 20,
        },
        {
          color: "#DC2626",
          height: 360,
          id: "pzone_active",
          label: "Old Cached Title",
          nodeIds: [],
          width: 500,
          x: 100,
          y: 100,
        },
      ],
      new Map([
        ["room:r1", { height: 144, width: 300, x: 120, y: 180 }],
        ["agent:a1", { height: 144, width: 300, x: 460, y: 180 }],
      ]),
      { x: 0, y: 0, zoom: 1 },
      { height: 800, width: 1280 },
    );
    expect(reconciled.map((g) => g.id)).toEqual(["grp-keep", "pzone_active"]);
    expect(reconciled[1]?.label).toBe("Server Authoritative Title");
    expect(reconciled[1]?.nodeIds).toEqual(["room:r1", "agent:a1"]);

    // Compute membership diff ignores task nodes
    expect(
      computeNodeZoneMembershipDiff(
        taskNode,
        { x: 200, y: 200 },
        [activeZone],
        reconciled,
      ),
    ).toEqual({ enteredZoneIds: [], leftZoneIds: [] });

    // Error & reason formatting for all 5 Track B3 error codes + zone_paused
    const b3Codes: OpsCanvasErrorCode[] = [
      "OPS_CANVAS_ZONE_NOT_FOUND",
      "OPS_CANVAS_ZONE_ARCHIVED",
      "OPS_CANVAS_ZONE_PAUSED",
      "OPS_CANVAS_ZONE_LIMIT_EXCEEDED",
      "OPS_CANVAS_WIKI_REF_NOT_FOUND",
    ];
    for (const code of b3Codes) {
      expect(formatOpsCanvasError({ code }, translate)).not.toBe(
        "Canvas action failed. Please try again.",
      );
    }
    expect(formatHandoffReasonCode("zone_paused", translate)).toContain(
      "Project Context Zone",
    );

    // Fallback mobile outline matches strict sectionOrder and priority sorting
    const fallbackOutline = buildFallbackMobileOutline(
      makeZoneSnapshot({
        nodes: [approvalNode, roomNode, agentNode, taskNode],
        zones: [
          makeZone({
            memberAgentIds: [],
            memberRoomIds: [],
            paused: true,
            title: "Paused Zone",
            zoneId: "pzone_paused",
          }),
          makeZone({
            memberAgentIds: ["a1"],
            memberRoomIds: ["r1"],
            paused: false,
            title: "Active Hot Zone",
            zoneId: "pzone_hot",
          }),
        ],
      }),
    );
    expect(fallbackOutline.sectionOrder).toEqual([
      "needs_you_approvals",
      "zones",
      "active_items",
    ]);
    expect(fallbackOutline.needsYouApprovals).toHaveLength(1);
    expect(fallbackOutline.zones[0]?.zoneId).toBe("pzone_hot");
    expect(fallbackOutline.zones[1]?.zoneId).toBe("pzone_paused");
    expect(fallbackOutline.activeItems.map((it) => it.nodeId)).toEqual([
      "task:wi-1" in fallbackOutline ? "task:wi-1" : "task:t1",
    ]);
  });

  it("creates a Project Context Zone with operationId + Idempotency-Key + hex color and supports inline rename via PATCH", async () => {
    const runtime = createTestTeamHubRuntime();
    let zones: OpsCanvasProjectZone[] = [];
    let createdPayload: Record<string, unknown> | null = null;
    let createdIdempotencyHeader: string | null = null;
    let patchedTitle: string | null = null;

    runtime.server.on("GET", "/v0/tenants/{tenantId}/ops-canvas/snapshot", () =>
      makeZoneSnapshot({ zones }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-wiki/documents",
      () => ({
        items: [
          {
            created_at: "2026-12-20T00:00:00Z",
            id: "doc-prd-1",
            status: "active",
            tenant_id: runtime.seed.tenant.id,
            title: "Q4 Launch PRD",
            updated_at: "2026-12-25T00:00:00Z",
          },
          {
            created_at: "2026-12-20T00:00:00Z",
            id: "doc-archived-ignored",
            status: "archived",
            tenant_id: runtime.seed.tenant.id,
            title: "Archived Draft",
            updated_at: "2026-12-21T00:00:00Z",
          },
        ],
        page: { has_more: false },
      }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/ops-canvas/zones",
      ({ body, request }) => {
        const req = body as {
          color?: string;
          memberAgentIds?: string[];
          memberRoomIds?: string[];
          operationId?: string;
          sharedWikiRefs?: Array<{
            documentId?: string;
            kind: "document" | "wiki_page";
            wikiPageKey?: string;
          }>;
          title: string;
        };
        createdPayload = { ...req };
        createdIdempotencyHeader = request.headers.get("Idempotency-Key");
        const created = makeZone({
          color: req.color ?? "#059669",
          memberAgentIds: req.memberAgentIds ?? [],
          memberRoomIds: req.memberRoomIds ?? [],
          mountedSlotCount:
            ((req.memberAgentIds?.length ?? 0) +
              (req.memberRoomIds?.length ?? 0)) *
            (req.sharedWikiRefs?.length ?? 0),
          operationId: req.operationId,
          sharedWikiRefs: (req.sharedWikiRefs ?? []).map((ref, idx) => ({
            documentId: ref.documentId,
            kind: ref.kind,
            readOnly: true,
            refId: `ref-${idx}`,
            title:
              ref.documentId === "doc-prd-1"
                ? "Q4 Launch PRD"
                : (ref.wikiPageKey ?? ""),
            wikiPageKey: ref.wikiPageKey,
          })),
          title: req.title,
          zoneId: "pzone_created_1",
        });
        zones = [created];
        return { idempotentReplay: false, zone: created };
      },
    );
    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}",
      ({ body }) => {
        const patch = body as { title?: string };
        patchedTitle = patch.title ?? null;
        zones = zones.map((z) =>
          z.zoneId === "pzone_created_1"
            ? { ...z, title: patch.title ?? z.title }
            : z,
        );
        return { zone: zones[0]! };
      },
    );

    renderStrictCanvas({ runtime, simple: false });

    // Open New Zone dialog
    const newZoneBtn = await screen.findByTestId("ops-canvas-new-zone");
    expect(newZoneBtn).toHaveAttribute("data-voice-risk", "confirm");
    fireEvent.click(newZoneBtn);

    expect(
      await screen.findByTestId("ops-canvas-zone-create-dialog"),
    ).toBeInTheDocument();

    // Only active Personal Wiki doc is shown (archived doc filtered out)
    const wikiDocCheckbox = await screen.findByTestId(
      "ops-canvas-zone-wiki-doc-doc-prd-1",
    );
    expect(
      screen.queryByTestId("ops-canvas-zone-wiki-doc-doc-archived-ignored"),
    ).toBeNull();

    fireEvent.change(screen.getByTestId("ops-canvas-zone-title-input"), {
      target: { value: "Release Alpha Zone" },
    });
    fireEvent.click(screen.getByTestId("ops-canvas-zone-color-059669"));
    fireEvent.click(wikiDocCheckbox);
    fireEvent.click(screen.getByTestId("ops-canvas-zone-member-agent-agent-1"));

    fireEvent.click(screen.getByTestId("ops-canvas-zone-dialog-submit"));

    await waitFor(() => {
      expect(createdPayload).not.toBeNull();
    });
    expect(createdPayload).toMatchObject({
      color: "#059669",
      memberAgentIds: ["agent-1"],
      sharedWikiRefs: [{ documentId: "doc-prd-1", kind: "document" }],
      title: "Release Alpha Zone",
    });
    expect(typeof createdPayload!["operationId"]).toBe("string");
    expect(createdIdempotencyHeader).toBe(createdPayload!["operationId"]);

    // Inline rename on zone header routes to PATCH /zones/{zoneId}
    const renameBtn = await screen.findByTestId(
      "ops-canvas-zone-rename-pzone_created_1",
    );
    fireEvent.click(renameBtn);
    const renameInput = await screen.findByTestId(
      "ops-canvas-zone-input-pzone_created_1",
    );
    fireEvent.change(renameInput, {
      target: { value: "Release Beta Zone" },
    });
    fireEvent.keyDown(renameInput, { key: "Enter" });

    await waitFor(() => {
      expect(patchedTitle).toBe("Release Beta Zone");
    });
  });

  it("mounts context on drag-in, proves zero-residual on drag-out, ignores task drags, and preserves cross-zone isolation", async () => {
    const runtime = createTestTeamHubRuntime();
    let zoneA = makeZone({
      memberAgentIds: [],
      memberRoomIds: ["room-1"],
      mountedSlotCount: 1,
      title: "Zone Alpha",
      zoneId: "pzone_alpha",
    });
    const zoneB = makeZone({
      color: "#059669",
      memberAgentIds: ["agent-1"],
      memberRoomIds: [],
      mountedSlotCount: 1,
      sharedWikiRefs: [
        {
          documentId: "doc-security",
          kind: "document",
          readOnly: true,
          refId: "ref-sec",
          title: "Security Handbook",
        },
      ],
      title: "Zone Beta",
      zoneId: "pzone_beta",
    });

    let addMemberCalls = 0;
    let removeMemberCalls = 0;
    let layoutNodes: Record<
      string,
      { x: number; y: number; width: number; height: number }
    > = {
      "agent:agent-1": { height: 144, width: 300, x: 560, y: 80 },
      "agent:agent-2": { height: 144, width: 300, x: 560, y: 280 },
      "room:room-1": { height: 144, width: 300, x: 40, y: 80 },
      "task:wi-1": { height: 144, width: 300, x: 560, y: 480 },
    };

    runtime.server.on("GET", "/v0/tenants/{tenantId}/ops-canvas/snapshot", () =>
      makeZoneSnapshot({
        layout: {
          groups: [
            {
              color: "#2563EB",
              height: 320,
              id: "pzone_alpha",
              label: "Zone Alpha",
              nodeIds: zoneA.memberAgentIds.includes("agent-1")
                ? ["room:room-1", "agent:agent-1"]
                : ["room:room-1"],
              width: 480,
              x: 0,
              y: 0,
            },
            {
              color: "#059669",
              height: 220,
              id: "pzone_beta",
              label: "Zone Beta",
              nodeIds: ["agent:agent-1"],
              width: 420,
              x: 520,
              y: 30,
            },
          ],
          nodes: layoutNodes,
          updatedAt: "2026-12-26T10:00:00Z",
          version: 1,
          viewMode: "topology",
          viewport: { x: 20, y: 20, zoom: 1 },
        },
        zones: [zoneA, zoneB],
      }),
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/ops-canvas/layout",
      ({ body }) => {
        const req = body as { nodes: typeof layoutNodes };
        layoutNodes = req.nodes;
        return {
          ...makeZoneSnapshot().layout,
          nodes: layoutNodes,
        };
      },
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/members",
      ({ body, params }) => {
        addMemberCalls += 1;
        const member = body as { kind: "room" | "agent"; id: string };
        if (params.zoneId === "pzone_alpha" && member.kind === "agent") {
          zoneA = {
            ...zoneA,
            memberAgentIds: [...zoneA.memberAgentIds, member.id],
            mountedSlotCount: 2,
          };
          return {
            changed: true,
            mountedRefCount: 1,
            revokedRefCount: 0,
            zone: zoneA,
          };
        }
        return {
          changed: false,
          mountedRefCount: 0,
          revokedRefCount: 0,
          zone: zoneA,
        };
      },
    );
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/members/{memberKind}/{memberId}",
      ({ params }) => {
        removeMemberCalls += 1;
        if (params.zoneId === "pzone_alpha" && params.memberKind === "agent") {
          zoneA = {
            ...zoneA,
            memberAgentIds: zoneA.memberAgentIds.filter(
              (id) => id !== params.memberId,
            ),
            mountedSlotCount: 1,
          };
          return {
            changed: true,
            mountedRefCount: 0,
            revokedRefCount: 1,
            zone: zoneA,
          };
        }
        if (params.zoneId === "pzone_beta" && params.memberKind === "agent") {
          // Keep zoneB intact for cross-zone test when only leaving alpha
          return {
            changed: false,
            mountedRefCount: 0,
            revokedRefCount: 0,
            zone: zoneB,
          };
        }
        return {
          changed: false,
          mountedRefCount: 0,
          revokedRefCount: 0,
          zone: zoneA,
        };
      },
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/context",
      ({ query }): OpsCanvasMountedContextResponse => {
        const id = query.get("id") ?? "";
        const inAlpha = zoneA.memberAgentIds.includes(id);
        const inBeta = zoneB.memberAgentIds.includes(id);
        const slots: OpsCanvasMountedContextResponse["mountedSlots"] = [];
        const activeZoneIds: string[] = [];
        if (inAlpha) {
          activeZoneIds.push("pzone_alpha");
          slots.push({
            documentId: "doc-launch-spec",
            excerpt: "Ship checklist for v2 release",
            kind: "document",
            provenanceLabel: "Zone Alpha · Read-only",
            readOnly: true,
            refId: "ref-alpha",
            slotId: "slot-alpha-1",
            title: "Launch Spec v2",
            zoneId: "pzone_alpha",
            zoneTitle: "Zone Alpha",
          });
        }
        if (inBeta) {
          activeZoneIds.push("pzone_beta");
          slots.push({
            documentId: "doc-security",
            excerpt: "Never log secrets",
            kind: "document",
            provenanceLabel: "Zone Beta · Read-only",
            readOnly: true,
            refId: "ref-sec",
            slotId: "slot-beta-1",
            title: "Security Handbook",
            zoneId: "pzone_beta",
            zoneTitle: "Zone Beta",
          });
        }
        return {
          activeZoneIds,
          mountedSlots: slots,
          renderedByteCount: slots.length * 128,
          renderedContextBlock: slots.map((s) => s.excerpt ?? "").join("\n"),
          targetId: id,
          targetKind: (query.get("kind") as "agent" | "room") ?? "agent",
        };
      },
    );

    renderStrictCanvas({ runtime, simple: false });
    const stage = await screen.findByTestId("ops-canvas-stage");

    // 1. Drag task:wi-1 into Zone Alpha -> MUST NOT call POST /members
    const taskCard = await screen.findByTestId("ops-canvas-node-task:wi-1");
    dragNodeBy(taskCard, stage, -440, -380);
    await waitFor(() => {
      expect(addMemberCalls).toBe(0);
    });

    // 2. Drag agent:agent-2 (not in any zone) into Zone Alpha (x: 560->100, y: 280->100)
    const agent2Card = screen.getByTestId("ops-canvas-node-agent:agent-2");
    dragNodeBy(agent2Card, stage, -460, -180);
    await waitFor(() => {
      expect(addMemberCalls).toBe(1);
    });

    // Inspect agent:agent-2 mounted context -> sees Launch Spec v2
    const badge2 = await screen.findByTestId(
      "ops-canvas-node-zone-badge-agent:agent-2",
    );
    fireEvent.click(badge2);
    expect(
      await screen.findByTestId("ops-canvas-zone-context-slot-slot-alpha-1"),
    ).toBeInTheDocument();
    expect(screen.getByText("128 bytes rendered")).toBeInTheDocument();

    // Close context popover, then drag agent:agent-2 outside all zones -> zero residual
    fireEvent.click(screen.getByTestId("ops-canvas-zone-context-close"));
    dragNodeBy(agent2Card, stage, 500, 350);
    await waitFor(() => {
      expect(removeMemberCalls).toBe(1);
    });
    expect(await screen.findByText(/0 residual slots/i)).toBeInTheDocument();

    // Cross-zone isolation: agent-1 is in Zone Beta; removing agent-2 from Alpha left Zone Beta 100% intact!
    const badge1 = screen.getByTestId(
      "ops-canvas-node-zone-badge-agent:agent-1",
    );
    fireEvent.click(badge1);
    expect(
      await screen.findByTestId("ops-canvas-zone-context-slot-slot-beta-1"),
    ).toBeInTheDocument();
  });

  it("performs dual rollback (cache + node coordinates) on 409 OPS_CANVAS_ZONE_ARCHIVED during drag-in", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/ops-canvas/snapshot", () =>
      makeZoneSnapshot(),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/members",
      () =>
        teamHubErrorResponse(
          409,
          "OPS_CANVAS_ZONE_ARCHIVED",
          "Zone was archived concurrently",
        ),
    );

    renderStrictCanvas({ runtime, simple: false });
    const stage = await screen.findByTestId("ops-canvas-stage");
    const agent1 = await screen.findByTestId("ops-canvas-node-agent:agent-1");

    expect(agent1.style.transform).toBe("translate3d(560px, 80px, 0)");

    // Drag agent-1 from (560, 80) into pzone_launch (0..480, 0..320)
    dragNodeBy(agent1, stage, -420, 20);

    // Dual rollback: localized error banner + coordinates snap back to (560, 80) + no zone badge mounted
    const errorBanner = await screen.findByTestId("ops-canvas-error-banner");
    expect(errorBanner).toHaveTextContent(
      "This Project Context Zone is archived and can no longer be modified.",
    );
    await waitFor(() => {
      expect(
        screen.getByTestId("ops-canvas-node-agent:agent-1").style.transform,
      ).toBe("translate3d(560px, 80px, 0)");
    });
    expect(
      screen.queryByTestId("ops-canvas-node-zone-badge-agent:agent-1"),
    ).toBeNull();
  });

  it("enforces triple sync useRef double-click locks, cross-tenant StrictMode isolation, and readOnly guards", async () => {
    const runtime = createTestTeamHubRuntime();
    let createCalls = 0;
    let memberCalls = 0;
    let lifecycleCalls = 0;
    let resolveCreate: (() => void) | null = null;
    let resolveMember: (() => void) | null = null;
    let resolveLifecycle: (() => void) | null = null;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      ({ params }) =>
        makeZoneSnapshot({
          zones: [
            makeZone({
              title: `Zone for ${params.tenantId}`,
              zoneId: "pzone_lock",
            }),
          ],
        }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-wiki/documents",
      () => ({ items: [], page: { has_more: false } }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/ops-canvas/zones",
      async () => {
        createCalls += 1;
        await new Promise<void>((r) => {
          resolveCreate = r;
        });
        return {
          idempotentReplay: false,
          zone: makeZone({ title: "Locked Zone", zoneId: "pzone_new" }),
        };
      },
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/members",
      async () => {
        memberCalls += 1;
        await new Promise<void>((r) => {
          resolveMember = r;
        });
        return {
          changed: true,
          mountedRefCount: 1,
          revokedRefCount: 0,
          zone: makeZone({ memberAgentIds: ["agent-1"], zoneId: "pzone_lock" }),
        };
      },
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/pause",
      async () => {
        lifecycleCalls += 1;
        await new Promise<void>((r) => {
          resolveLifecycle = r;
        });
        return {
          cancelledPendingHandoffCount: 1,
          pausedHandoffWireCount: 1,
          pausedRoutineCount: 0,
          untouchedRunningCount: 1,
          zone: makeZone({ paused: true, zoneId: "pzone_lock" }),
        };
      },
    );

    const view = renderStrictCanvas({ runtime, simple: false });

    // Lock 1: Create Zone double-click
    fireEvent.click(await screen.findByTestId("ops-canvas-new-zone"));
    fireEvent.change(await screen.findByTestId("ops-canvas-zone-title-input"), {
      target: { value: "Double Click Zone" },
    });
    const submitBtn = screen.getByTestId("ops-canvas-zone-dialog-submit");
    fireEvent.click(submitBtn);
    fireEvent.click(submitBtn);
    await waitFor(() => expect(createCalls).toBe(1));
    await act(async () => {
      resolveCreate?.();
    });

    // Lock 2: Member Mount double-click in Zone Inspector
    fireEvent.click(
      await screen.findByTestId("ops-canvas-zone-settings-pzone_lock"),
    );
    const mountBtn = await screen.findByTestId(
      "ops-canvas-zone-add-member-agent-agent-1",
    );
    fireEvent.click(mountBtn);
    fireEvent.click(mountBtn);
    await waitFor(() => expect(memberCalls).toBe(1));
    await act(async () => {
      resolveMember?.();
    });

    // Lock 3: Pause Confirm double-click + cross-tenant switch while in flight
    fireEvent.click(
      await screen.findByTestId("ops-canvas-zone-inspector-pause"),
    );
    const pauseDialog = await screen.findByRole("dialog");
    const pauseConfirmBtn = within(pauseDialog).getByRole("button", {
      name: "Pause zone",
    });
    fireEvent.click(pauseConfirmBtn);
    fireEvent.click(pauseConfirmBtn);
    await waitFor(() => expect(lifecycleCalls).toBe(1));

    // Switch tenant while pause is in flight -> stale callback must NOT touch ten-beta
    fireEvent.click(screen.getByTestId("switch-tenant-2"));
    await act(async () => {
      resolveLifecycle?.();
    });
    expect(await screen.findByText("Zone for ten-beta")).toBeInTheDocument();
    expect(screen.queryByTestId("ops-canvas-status-notice")).toBeNull();
    view.view.unmount();

    // Read-only fallback guard: no New Zone button or write controls
    const roRuntime = createTestTeamHubRuntime();
    roRuntime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () => teamHubErrorResponse(503, "OPS_CANVAS_UNAVAILABLE", "Down"),
    );
    renderStrictCanvas({ runtime: roRuntime, simple: true });
    expect(
      await screen.findByTestId("ops-canvas-fallback-banner"),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("ops-canvas-new-zone")).toBeNull();
  });

  it("handles owner-isolated Pause (4-count receipt & 409 OPS_CANVAS_ZONE_PAUSED), Resume, Archive (preservation receipt & lazy archived list), and Delete", async () => {
    const runtime = createTestTeamHubRuntime();
    let currentZone = makeZone({
      memberAgentIds: ["agent-1"],
      memberRoomIds: ["room-1"],
      mountedSlotCount: 2,
      zoneId: "pzone_life",
    });
    let archivedZones: OpsCanvasProjectZone[] = [];
    let archivedListFetched = 0;

    const pausedWire: OpsCanvasHandoffWire = {
      createdAt: "2026-12-26T10:00:00Z",
      enabled: true,
      handoffPromptTemplate: "Hand off release notes",
      lastRunReceipt: null,
      maxHops: 5,
      operationId: "hwui_1",
      pendingRuns: [
        {
          approvalRequestId: "hwapr_z1",
          hopCount: 1,
          operationId: "hwop_z1",
          reasonCode: "owner_approval_required",
          status: "awaiting_approval",
          updatedAt: "2026-12-26T10:05:00Z",
        },
      ],
      requireOwnerApproval: true,
      source: { id: "room-1", kind: "room" },
      target: { id: "agent-1", kind: "agent" },
      trigger: "on_complete",
      updatedAt: "2026-12-26T10:05:00Z",
      wireId: "hwire_z1",
    };

    runtime.server.on("GET", "/v0/tenants/{tenantId}/ops-canvas/snapshot", () =>
      makeZoneSnapshot({
        handoffWires: [pausedWire],
        zones: currentZone.archivedAt ? [] : [currentZone],
      }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-wiki/documents",
      () => ({ items: [], page: { has_more: false } }),
    );
    runtime.server.on("GET", "/v0/tenants/{tenantId}/ops-canvas/zones", () => {
      archivedListFetched += 1;
      return {
        zones: currentZone.archivedAt
          ? archivedZones
          : [currentZone, ...archivedZones],
      };
    });
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/pause",
      () => {
        currentZone = {
          ...currentZone,
          paused: true,
          pausedAt: "2026-12-26T10:10:00Z",
        };
        return {
          cancelledPendingHandoffCount: 2,
          pausedHandoffWireCount: 3,
          pausedRoutineCount: 1,
          untouchedRunningCount: 4,
          zone: currentZone,
        };
      },
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/ops-canvas/handoff-wires/{wireId}/approve",
      () =>
        teamHubErrorResponse(
          409,
          "OPS_CANVAS_ZONE_PAUSED",
          "Cannot approve while zone is paused",
        ),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/resume",
      () => {
        currentZone = { ...currentZone, paused: false, pausedAt: undefined };
        return {
          resumedHandoffWireCount: 3,
          resumedRoutineCount: 1,
          zone: currentZone,
        };
      },
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/archive",
      () => {
        currentZone = {
          ...currentZone,
          archivedAt: "2026-12-26T10:20:00Z",
          memberAgentIds: [],
          memberRoomIds: [],
          mountedSlotCount: 0,
        };
        archivedZones = [currentZone];
        return {
          archived: true,
          preservedAgentCount: 1,
          preservedRoomCount: 1,
          revokedMemberCount: 2,
          revokedSlotCount: 2,
          zone: currentZone,
        };
      },
    );
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}",
      ({ params }) => {
        archivedZones = archivedZones.filter((z) => z.zoneId !== params.zoneId);
        return {
          deleted: true,
          revokedMemberCount: 0,
          revokedSlotCount: 0,
          zoneId: params.zoneId,
        };
      },
    );

    renderStrictCanvas({ runtime, simple: false });

    // 1. Pause via zone header -> ConfirmDialog (voiceRisk="never") -> honest 4-count receipt
    const pauseBtn = await screen.findByTestId(
      "ops-canvas-zone-pause-pzone_life",
    );
    expect(pauseBtn).toHaveAttribute("data-voice-risk", "never");
    fireEvent.click(pauseBtn);
    const pauseConfirmDialog = await screen.findByRole("dialog");
    const confirmPause = within(pauseConfirmDialog).getByRole("button", {
      name: "Pause zone",
    });
    expect(confirmPause).toHaveAttribute("data-voice-risk", "never");
    fireEvent.click(confirmPause);

    const pauseNotice = await screen.findByTestId("ops-canvas-status-notice");
    expect(pauseNotice).toHaveTextContent(
      "Zone paused: 3 handoff wires paused, 2 pending handoffs cancelled, 1 automations paused, 4 running untouched.",
    );

    // Approving a handoff inside the paused zone shows 409 OPS_CANVAS_ZONE_PAUSED
    // Regression: wire approval action pill stays single-line (whitespace-nowrap + shrink-0)
    const wireReviewBtn = await screen.findByTestId(
      "ops-canvas-handoff-review-hwire_z1",
    );
    expect(wireReviewBtn.className).toContain("whitespace-nowrap");
    expect(wireReviewBtn.className).toContain("shrink-0");
    fireEvent.click(wireReviewBtn);
    fireEvent.click(
      await screen.findByTestId("ops-canvas-handoff-approve-btn"),
    );
    expect(
      await screen.findByTestId("ops-canvas-handoff-approval-error"),
    ).toHaveTextContent(
      "This Project Context Zone is paused. Resume the zone before approving handoffs.",
    );
    fireEvent.click(screen.getByTestId("ops-canvas-handoff-approval-close"));

    // 2. Resume zone -> honest 2-count receipt
    const resumeBtn = await screen.findByTestId(
      "ops-canvas-zone-resume-pzone_life",
    );
    expect(resumeBtn).toHaveAttribute("data-voice-risk", "confirm");
    fireEvent.click(resumeBtn);
    await waitFor(() => {
      expect(screen.getByTestId("ops-canvas-status-notice")).toHaveTextContent(
        "Zone resumed: 3 handoff wires and 1 automations eligible again.",
      );
    });

    // 3. Lazy archived zones list NOT fetched until expanded
    expect(archivedListFetched).toBe(0);
    // Add an existing archived zone so we can inspect lazy load & delete in inspector
    archivedZones = [
      makeZone({
        archivedAt: "2026-12-25T10:00:00Z",
        memberAgentIds: [],
        memberRoomIds: [],
        mountedSlotCount: 0,
        title: "Old Archived Zone",
        zoneId: "pzone_old_arch",
      }),
    ];
    fireEvent.click(screen.getByTestId("ops-canvas-zone-settings-pzone_life"));
    fireEvent.click(
      await screen.findByTestId("ops-canvas-zone-archived-toggle"),
    );
    await waitFor(() => expect(archivedListFetched).toBeGreaterThanOrEqual(1));
    const archivedRow = await screen.findByTestId(
      "ops-canvas-zone-archived-row-pzone_old_arch",
    );
    expect(archivedRow).toHaveTextContent("0 mounted slots");

    // 4. Permanent delete archived zone via ConfirmDialog
    fireEvent.click(
      screen.getByTestId("ops-canvas-zone-delete-pzone_old_arch"),
    );
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", {
        name: "Delete zone",
      }),
    );
    await waitFor(() => {
      expect(screen.getByTestId("ops-canvas-status-notice")).toHaveTextContent(
        "Zone deleted: 0 members and 0 slots revoked; all Rooms and Agents preserved.",
      );
    });

    // 5. Archive active zone via ConfirmDialog -> honest preservation receipt
    fireEvent.click(screen.getByTestId("ops-canvas-zone-inspector-archive"));
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", {
        name: "Archive zone",
      }),
    );
    await waitFor(() => {
      expect(screen.getByTestId("ops-canvas-status-notice")).toHaveTextContent(
        "Zone archived: 2 members and 2 slots revoked; 1 Rooms and 1 Agents preserved.",
      );
    });
  });

  it("renders mobile outline in strict DOM order (needs_you -> zones -> active_items), preserves risk reason priority, and falls back gracefully on 404", async () => {
    mockMediaQueries({ mobile: true });

    const handoffWire: OpsCanvasHandoffWire = {
      createdAt: "2026-12-26T10:00:00Z",
      enabled: true,
      handoffPromptTemplate: "Send release digest",
      lastRunReceipt: {
        hopCount: 1,
        operationId: "hwop_old",
        reasonCode: "owner_approved",
        status: "dispatched",
        updatedAt: "2026-12-26T09:50:00Z",
      },
      maxHops: 5,
      operationId: "hwui_mob",
      pendingRuns: [
        {
          approvalRequestId: "hwapr_mob_prio",
          hopCount: 1,
          operationId: "hwop_mob_prio",
          reasonCode: "cross_trust_domain",
          status: "awaiting_approval",
          updatedAt: "2026-12-26T10:03:00Z",
        },
      ],
      requireOwnerApproval: true,
      source: { id: "room-1", kind: "room" },
      target: { id: "agent-1", kind: "agent" },
      trigger: "on_complete",
      updatedAt: "2026-12-26T10:03:00Z",
      wireId: "hwire_mob_prio",
    };

    const mobileOutlinePayload: OpsCanvasMobileOutlineResponse = {
      activeItems: [
        {
          kind: "task",
          nodeId: "task:wi-1",
          status: "waiting",
          summary: "Waiting for build",
          taskId: "wi-1",
          title: "Build Artifact",
          updatedAt: "2026-12-26T10:00:00Z",
        },
      ],
      counts: {
        activeItemCount: 1,
        needsYouCount: 1,
        pausedZoneCount: 0,
        truncated: false,
        zoneCount: 1,
      },
      generatedAt: "2026-12-26T10:03:00Z",
      needsYouApprovals: [
        {
          agentId: "agent-1",
          approvalId: "hwapr_mob_prio",
          kind: "handoff_approval",
          nodeId: "approval:hwapr_mob_prio",
          operationId: "hwop_mob_prio",
          roomId: "room-1",
          summary: "Generic fallback summary",
          title: "Handoff approval required",
          updatedAt: "2026-12-26T10:03:00Z",
          wireId: "hwire_mob_prio",
          zoneId: "pzone_launch",
        },
      ],
      revision: "rev-mob-1",
      sectionOrder: ["needs_you_approvals", "zones", "active_items"],
      zones: [
        {
          activeMemberCount: 1,
          color: "#2563EB",
          items: [
            {
              kind: "room",
              nodeId: "room:room-1",
              roomId: "room-1",
              status: "working",
              summary: "Working",
              title: "Release Room",
              updatedAt: "2026-12-26T10:01:00Z",
            },
          ],
          memberAgentCount: 1,
          memberRoomCount: 1,
          paused: false,
          redLightCount: 1,
          sharedWikiRefCount: 2,
          title: "Launch War Room",
          zoneId: "pzone_launch",
        },
        {
          activeMemberCount: 4,
          color: "#059669",
          items: [],
          memberAgentCount: 2,
          memberRoomCount: 2,
          paused: false,
          redLightCount: 0,
          sharedWikiRefCount: 3,
          title: "Platform Squad Zone",
          zoneId: "pzone_plural",
        },
      ],
    };

    const runtime1 = createTestTeamHubRuntime();
    runtime1.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () => makeZoneSnapshot({ handoffWires: [handoffWire] }),
    );
    runtime1.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/mobile-outline",
      () => mobileOutlinePayload,
    );

    const view1 = renderStrictCanvas({ runtime: runtime1, simple: false });
    const needsSection = await screen.findByTestId(
      "ops-canvas-mobile-section-needs-you",
    );
    const zonesSection = screen.getByTestId("ops-canvas-mobile-section-zones");
    const activeSection = screen.getByTestId(
      "ops-canvas-mobile-section-active-items",
    );

    // Strict DOM order via Node.DOCUMENT_POSITION_FOLLOWING
    expect(
      needsSection.compareDocumentPosition(zonesSection) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeGreaterThan(0);
    expect(
      zonesSection.compareDocumentPosition(activeSection) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeGreaterThan(0);

    // Wave A2a risk-reason priority preserved on BOTH needs_you_approvals AND mobile-handoff-reason
    expect(
      screen.getByTestId(
        "ops-canvas-mobile-approval-reason-approval:hwapr_mob_prio",
      ),
    ).toHaveTextContent(
      "Crosses a privacy or trust boundary between workspaces, computers, or rooms.",
    );
    expect(
      screen.getByTestId("ops-canvas-mobile-handoff-reason-hwire_mob_prio"),
    ).toHaveTextContent(
      "Crosses a privacy or trust boundary between workspaces, computers, or rooms.",
    );

    // Exact singular/plural English grammar in Mobile Outline zone cards (Engineering mode: Agent/Agents)
    expect(
      screen.getByTestId("ops-canvas-mobile-zone-meta-pzone_launch"),
    ).toHaveTextContent("1 Room · 1 Agent · 2 RO");
    expect(
      screen.getByTestId("ops-canvas-mobile-zone-meta-pzone_plural"),
    ).toHaveTextContent("2 Rooms · 2 Agents · 3 RO");
    view1.view.unmount();

    // Everyday mode singular/plural check (Assistant / Assistants)
    const runtimeEveryday = createTestTeamHubRuntime();
    runtimeEveryday.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () => makeZoneSnapshot({ handoffWires: [handoffWire] }),
    );
    runtimeEveryday.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/mobile-outline",
      () => mobileOutlinePayload,
    );
    const viewEveryday = renderStrictCanvas({
      runtime: runtimeEveryday,
      simple: true,
    });
    expect(
      await screen.findByTestId("ops-canvas-mobile-zone-meta-pzone_launch"),
    ).toHaveTextContent("1 Room · 1 Assistant · 2 RO");
    expect(
      screen.getByTestId("ops-canvas-mobile-zone-meta-pzone_plural"),
    ).toHaveTextContent("2 Rooms · 2 Assistants · 3 RO");
    viewEveryday.view.unmount();

    // Graceful 404 fallback on /mobile-outline: still renders sections cleanly with ZERO error alert!
    const runtime404 = createTestTeamHubRuntime();
    runtime404.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () => makeZoneSnapshot({ handoffWires: [handoffWire] }),
    );
    runtime404.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/mobile-outline",
      () => teamHubErrorResponse(404, "NOT_FOUND", "Not deployed"),
    );

    renderStrictCanvas({ runtime: runtime404, simple: false });
    expect(
      await screen.findByTestId("ops-canvas-mobile-zone-pzone_launch"),
    ).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("renders desktop and mobile cleanly when snapshot contains malformed null zones and nullable zone fields (#2695 chaos defense)", async () => {
    const buildChaosSnapshot = () => ({
      ...makeZoneSnapshot(),
      zones: [
        null,
        undefined,
        { zoneId: null },
        {
          color: null,
          memberAgentIds: [null, 42, "agent-qa"],
          memberRoomIds: [null, "room-release"],
          mountedSlotCount: null,
          paused: null,
          sharedWikiRefs: [
            null,
            { kind: "document", refId: null },
            {
              documentId: "doc-launch-spec",
              kind: "document",
              readOnly: true,
              refId: "ref-valid",
              title: null,
            },
          ],
          title: null,
          zoneId: "pzone_chaos_valid",
        },
      ],
    });

    // Desktop canvas under StrictMode
    const desktopRuntime = createTestTeamHubRuntime();
    desktopRuntime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () => buildChaosSnapshot(),
    );
    const desktopView = renderStrictCanvas({
      runtime: desktopRuntime,
      simple: false,
    });
    expect(
      await screen.findByTestId("ops-canvas-zone-pzone_chaos_valid"),
    ).toBeInTheDocument();
    desktopView.view.unmount();

    // Mobile outline under StrictMode (with 404 fallback hitting buildFallbackMobileOutline)
    mobileMatchMedia = true;
    const mobileRuntime = createTestTeamHubRuntime();
    mobileRuntime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () => buildChaosSnapshot(),
    );
    mobileRuntime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/mobile-outline",
      () => teamHubErrorResponse(404, "NOT_FOUND", "Fallback"),
    );
    renderStrictCanvas({ runtime: mobileRuntime, simple: false });
    expect(
      await screen.findByTestId("ops-canvas-mobile-zone-pzone_chaos_valid"),
    ).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("renders removable draft wikiPageKeys chips and remove affordance for mounted documents outside candidate list in ZoneInspectorWikiSection (Gate R1 P1-1)", async () => {
    const runtime = createTestTeamHubRuntime();
    let patchPayloads: Array<Record<string, unknown>> = [];
    let currentZone = makeZone({
      sharedWikiRefs: [
        {
          documentId: "doc-unlisted-legacy",
          kind: "document",
          readOnly: true,
          refId: "ref-unlisted",
          title: "Legacy Archived Runbook",
        },
        {
          kind: "wiki_page",
          readOnly: true,
          refId: "ref-page-1",
          title: "guides/existing-runbook",
          wikiPageKey: "guides/existing-runbook",
        },
      ],
      zoneId: "pzone_wiki_edit",
    });

    runtime.server.on("GET", "/v0/tenants/{tenantId}/ops-canvas/snapshot", () =>
      makeZoneSnapshot({ zones: [currentZone] }),
    );
    // Candidate list intentionally omits "doc-unlisted-legacy"
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-wiki/documents",
      () => ({
        items: [
          {
            id: "doc-launch-spec",
            status: "active",
            tenant_id: "ten-1",
            title: "Launch Spec",
            updated_at: "2026-12-26T09:00:00Z",
          },
        ],
      }),
    );
    runtime.server.on(
      "PATCH",
      "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}",
      ({ body }) => {
        const req = body as {
          sharedWikiRefs?: Array<{
            kind: "document" | "wiki_page";
            documentId?: string;
            wikiPageKey?: string;
          }>;
        };
        patchPayloads = [...patchPayloads, req];
        if (req.sharedWikiRefs) {
          currentZone = {
            ...currentZone,
            sharedWikiRefs: req.sharedWikiRefs.map((ref, idx) => ({
              documentId: ref.documentId,
              kind: ref.kind,
              readOnly: true,
              refId: `ref-saved-${idx}`,
              title: ref.wikiPageKey ?? ref.documentId ?? "Ref",
              wikiPageKey: ref.wikiPageKey,
            })),
          };
        }
        return { zone: currentZone };
      },
    );

    renderStrictCanvas({ runtime, simple: false });
    fireEvent.click(
      await screen.findByTestId("ops-canvas-zone-settings-pzone_wiki_edit"),
    );

    // Unlisted mounted document renders with a working remove affordance
    expect(
      await screen.findByTestId(
        "ops-canvas-zone-inspector-unlisted-doc-doc-unlisted-legacy",
      ),
    ).toHaveTextContent("Legacy Archived Runbook");
    // Existing wiki_page ref renders as removable chip
    expect(
      screen.getByTestId(
        "ops-canvas-zone-inspector-page-key-guides/existing-runbook",
      ),
    ).toBeInTheDocument();

    // Add a new draft wikiPageKey -> chip appears -> remove existing key & unlisted doc -> save
    fireEvent.change(
      screen.getByTestId("ops-canvas-zone-inspector-page-key-input"),
      { target: { value: "ops/release-checklist" } },
    );
    fireEvent.click(
      screen.getByTestId("ops-canvas-zone-inspector-page-key-add"),
    );
    expect(
      screen.getByTestId(
        "ops-canvas-zone-inspector-page-key-ops/release-checklist.md",
      ),
    ).toBeInTheDocument();

    fireEvent.click(
      screen.getByTestId(
        "ops-canvas-zone-inspector-remove-page-key-guides/existing-runbook",
      ),
    );
    expect(
      screen.queryByTestId(
        "ops-canvas-zone-inspector-page-key-guides/existing-runbook",
      ),
    ).toBeNull();

    fireEvent.click(
      screen.getByTestId(
        "ops-canvas-zone-inspector-remove-doc-doc-unlisted-legacy",
      ),
    );
    expect(
      screen.queryByTestId(
        "ops-canvas-zone-inspector-unlisted-doc-doc-unlisted-legacy",
      ),
    ).toBeNull();

    fireEvent.click(screen.getByTestId("ops-canvas-zone-inspector-save-refs"));
    await waitFor(() => {
      expect(patchPayloads).toHaveLength(1);
    });
    expect(patchPayloads[0]).toEqual({
      sharedWikiRefs: [
        { kind: "wiki_page", wikiPageKey: "ops/release-checklist.md" },
      ],
    });
  });

  it("blocks × and Escape close while submitting and allows IME-safe Escape from inputs when idle in OpsCanvasZoneDialog (Gate R1 P1-2)", async () => {
    const runtime = createTestTeamHubRuntime();
    let resolveCreate: ((value: unknown) => void) | null = null;

    runtime.server.on("GET", "/v0/tenants/{tenantId}/ops-canvas/snapshot", () =>
      makeZoneSnapshot({ zones: [] }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-wiki/documents",
      () => ({ items: [] }),
    );
    runtime.server.on("POST", "/v0/tenants/{tenantId}/ops-canvas/zones", () => {
      return new Promise((resolve) => {
        resolveCreate = resolve;
      });
    });

    renderStrictCanvas({ runtime, simple: false });

    // Open dialog -> press Escape inside input WITH IME composition -> MUST stay open
    fireEvent.click(await screen.findByTestId("ops-canvas-new-zone"));
    const titleInput = await screen.findByTestId("ops-canvas-zone-title-input");
    titleInput.focus();
    fireEvent.keyDown(titleInput, { isComposing: true, key: "Escape" });
    expect(
      screen.getByTestId("ops-canvas-zone-create-dialog"),
    ).toBeInTheDocument();
    fireEvent.keyDown(titleInput, { key: "Escape", keyCode: 229 });
    expect(
      screen.getByTestId("ops-canvas-zone-create-dialog"),
    ).toBeInTheDocument();

    // Non-IME Escape inside input while idle -> closes dialog cleanly
    fireEvent.keyDown(titleInput, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByTestId("ops-canvas-zone-create-dialog")).toBeNull();
    });

    // Re-open, fill title, submit -> while in-flight, × is disabled and Escape does NOT close
    fireEvent.click(screen.getByTestId("ops-canvas-new-zone"));
    const nextInput = await screen.findByTestId("ops-canvas-zone-title-input");
    fireEvent.change(nextInput, { target: { value: "In-Flight Zone" } });
    fireEvent.click(screen.getByTestId("ops-canvas-zone-dialog-submit"));

    await waitFor(() => {
      expect(screen.getByTestId("ops-canvas-zone-dialog-close")).toBeDisabled();
    });
    fireEvent.click(screen.getByTestId("ops-canvas-zone-dialog-close"));
    fireEvent.keyDown(nextInput, { key: "Escape" });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(
      screen.getByTestId("ops-canvas-zone-create-dialog"),
    ).toBeInTheDocument();

    // Resolve in-flight create cleanly
    await act(async () => {
      resolveCreate?.({
        idempotentReplay: false,
        zone: makeZone({ title: "In-Flight Zone", zoneId: "pzone_created" }),
      });
    });
    await waitFor(() => {
      expect(screen.queryByTestId("ops-canvas-zone-create-dialog")).toBeNull();
    });
  });

  it("re-syncs clean inspector drafts when server zone snapshot updates while preserving dirty local edits (Gate R1 P2-1)", () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-wiki/documents",
      () => ({ items: [] }),
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const baseZone = makeZone({
      title: "Server Title v1",
      zoneId: "pzone_sync",
    });

    const wrap = (zone: OpsCanvasProjectZone) => (
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <OpsCanvasZoneInspector
              memberBusyKey={null}
              onAddMember={vi.fn()}
              onClearServerError={vi.fn()}
              onClose={vi.fn()}
              onInspectMemberContext={vi.fn()}
              onRemoveMember={vi.fn()}
              onRequestArchiveZone={vi.fn()}
              onRequestDeleteZone={vi.fn()}
              onRequestPauseZone={vi.fn()}
              onResumeZone={vi.fn()}
              onSaveZone={vi.fn()}
              pausing={false}
              projectedNodes={[]}
              readOnly={false}
              resuming={false}
              saving={false}
              serverError={null}
              simple={false}
              tenantId="ten-1"
              zone={zone}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>
    );

    const { rerender } = render(wrap(baseZone));
    const titleInput = screen.getByTestId(
      "ops-canvas-zone-inspector-title-input",
    );
    expect(titleInput).toHaveValue("Server Title v1");

    // 1. Clean inspector re-syncs automatically when server snapshot updates title
    rerender(wrap({ ...baseZone, title: "Server Title v2" }));
    expect(titleInput).toHaveValue("Server Title v2");

    // 2. Dirty inspector retains unsaved local edits when server snapshot updates again
    fireEvent.change(titleInput, { target: { value: "My Unsaved Draft" } });
    expect(titleInput).toHaveValue("My Unsaved Draft");

    rerender(wrap({ ...baseZone, title: "Server Title v3" }));
    expect(titleInput).toHaveValue("My Unsaved Draft");
  });

  it("mounts enteredZoneIds BEFORE revoking leftZoneIds on cross-zone drag and never revokes source Zone A when target Zone B returns 409 (Gate R1 P2-2)", async () => {
    const runtime = createTestTeamHubRuntime();
    const zoneA = makeZone({
      memberAgentIds: ["agent-1"],
      memberRoomIds: ["room-1"],
      title: "Zone A",
      zoneId: "pzone_a",
    });
    const zoneB = makeZone({
      memberAgentIds: [],
      memberRoomIds: [],
      title: "Zone B",
      zoneId: "pzone_b",
    });
    const addCalls: string[] = [];
    const removeCalls: string[] = [];

    runtime.server.on("GET", "/v0/tenants/{tenantId}/ops-canvas/snapshot", () =>
      makeZoneSnapshot({
        layout: {
          groups: [
            {
              color: "#2563EB",
              height: 280,
              id: "pzone_a",
              label: "Zone A",
              nodeIds: ["room:room-1", "agent:agent-1"],
              width: 480,
              x: 20,
              y: 20,
            },
            {
              color: "#059669",
              height: 280,
              id: "pzone_b",
              label: "Zone B",
              nodeIds: [],
              width: 480,
              x: 620,
              y: 20,
            },
          ],
          nodes: {
            "agent:agent-1": { height: 144, width: 300, x: 100, y: 100 },
            "room:room-1": { height: 144, width: 300, x: 40, y: 100 },
          },
          updatedAt: "2026-12-26T10:00:00Z",
          version: 1,
          viewMode: "topology",
          viewport: { x: 0, y: 0, zoom: 1 },
        },
        zones: [zoneA, zoneB],
      }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/members",
      ({ params }) => {
        addCalls.push(params.zoneId ?? "");
        return teamHubErrorResponse(
          409,
          "OPS_CANVAS_ZONE_LIMIT_EXCEEDED",
          "Target zone full",
        );
      },
    );
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/members/{memberKind}/{memberId}",
      ({ params }) => {
        removeCalls.push(params.zoneId ?? "");
        return {
          changed: true,
          mountedRefCount: 0,
          revokedRefCount: 2,
          zone: zoneA,
        };
      },
    );

    renderStrictCanvas({ runtime, simple: false });
    const stageEl = await screen.findByTestId("ops-canvas-stage");
    const agentNode = await screen.findByTestId(
      "ops-canvas-node-agent:agent-1",
    );
    expect(agentNode.style.transform).toBe("translate3d(100px, 100px, 0)");

    // Drag agent-1 from Zone A (x=100) into Zone B (dx=+600 -> x=700, inside pzone_b [620..1100])
    dragNodeBy(agentNode, stageEl, 600, 0);

    await waitFor(() => {
      expect(addCalls).toEqual(["pzone_b"]);
    });
    // Source Zone A MUST NOT have been revoked!
    expect(removeCalls).toEqual([]);
    // Node position snaps back to Zone A and Zone A badge remains intact
    await waitFor(() => {
      expect(
        screen.getByTestId("ops-canvas-node-agent:agent-1").style.transform,
      ).toBe("translate3d(100px, 100px, 0)");
    });
    expect(
      screen.getByTestId("ops-canvas-node-zone-badge-agent:agent-1"),
    ).toHaveTextContent("Zone A");
    expect(
      await screen.findByTestId("ops-canvas-error-banner"),
    ).toBeInTheDocument();
  });

  it("renders OpsCanvasZoneContextPopover cleanly when mountedSlots contains null or malformed entries", async () => {
    const runtime = createTestTeamHubRuntime();
    let payloadMode: "null-only" | "mixed" = "null-only";
    runtime.server.on("GET", "/v0/tenants/{tenantId}/ops-canvas/context", () =>
      payloadMode === "null-only"
        ? {
            activeZoneIds: ["pzone_launch", null],
            mountedSlots: [null],
            renderedByteCount: 128,
            renderedContextBlock: "",
            targetId: "agent-1",
            targetKind: "agent",
          }
        : {
            activeZoneIds: [null, "pzone_launch"],
            mountedSlots: [
              null,
              { bad: true },
              {
                documentId: "doc-launch-spec",
                excerpt: "Verify rollback checklist before ship.",
                kind: "document",
                provenanceLabel: "Launch War Room · Read-only",
                readOnly: true,
                refId: "ref-doc-1",
                slotId: "slot-valid-1",
                title: "Launch Spec v2",
                zoneId: "pzone_launch",
                zoneTitle: "Launch War Room",
              },
            ],
            renderedByteCount: 256,
            renderedContextBlock: "Verify rollback checklist before ship.",
            targetId: "agent-2",
            targetKind: "agent",
          },
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { unmount } = render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <OpsCanvasZoneContextPopover
              onClose={vi.fn()}
              onOpenZoneSettings={vi.fn()}
              simple={false}
              target={{ id: "agent-1", kind: "agent", title: "QA Reviewer" }}
              tenantId={runtime.seed.tenant.id}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    expect(
      await screen.findByTestId("ops-canvas-zone-context-empty"),
    ).toBeInTheDocument();
    expect(screen.getByText("Active zones: 1")).toBeInTheDocument();
    expect(screen.getByText("128 bytes rendered")).toBeInTheDocument();
    expect(
      screen.getByTestId("ops-canvas-zone-context-open-settings"),
    ).toBeInTheDocument();

    unmount();
    payloadMode = "mixed";

    render(
      <StrictMode>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <OpsCanvasZoneContextPopover
              onClose={vi.fn()}
              onOpenZoneSettings={vi.fn()}
              simple={false}
              target={{ id: "agent-2", kind: "agent", title: "Docs Writer" }}
              tenantId={runtime.seed.tenant.id}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    expect(
      await screen.findByTestId("ops-canvas-zone-context-slot-slot-valid-1"),
    ).toBeInTheDocument();
    expect(screen.getByText("Launch Spec v2")).toBeInTheDocument();
    expect(screen.getByText("256 bytes rendered")).toBeInTheDocument();
  });

  it("closes OpsCanvasZoneInspector on Escape while inputs are focused, respects IME composition, and closes inner confirm dialog first", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/ops-canvas/snapshot", () =>
      makeZoneSnapshot(),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-wiki/documents",
      () => ({ items: [] }),
    );

    renderStrictCanvas({ runtime, simple: false });

    // Open Zone Inspector
    const inspectBtn = await screen.findByTestId(
      "ops-canvas-zone-settings-pzone_launch",
    );
    fireEvent.click(inspectBtn);
    expect(
      await screen.findByTestId("ops-canvas-zone-inspector"),
    ).toBeInTheDocument();

    // Focus title input: IME Escape MUST NOT close inspector
    const titleInput = screen.getByTestId(
      "ops-canvas-zone-inspector-title-input",
    );
    titleInput.focus();
    fireEvent.keyDown(titleInput, { isComposing: true, key: "Escape" });
    expect(screen.getByTestId("ops-canvas-zone-inspector")).toBeInTheDocument();
    fireEvent.keyDown(titleInput, { key: "Escape", keyCode: 229 });
    expect(screen.getByTestId("ops-canvas-zone-inspector")).toBeInTheDocument();

    // Non-IME Escape while title input is focused closes inspector cleanly
    fireEvent.keyDown(titleInput, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByTestId("ops-canvas-zone-inspector")).toBeNull();
    });

    // Re-open inspector and verify Escape closes from Wiki page key input too
    fireEvent.click(
      screen.getByTestId("ops-canvas-zone-settings-pzone_launch"),
    );
    const pageKeyInput = await screen.findByTestId(
      "ops-canvas-zone-inspector-page-key-input",
    );
    pageKeyInput.focus();
    fireEvent.keyDown(pageKeyInput, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByTestId("ops-canvas-zone-inspector")).toBeNull();
    });

    // Re-open inspector, open Pause ConfirmDialog on top: first Escape closes ConfirmDialog only, second closes inspector
    fireEvent.click(
      screen.getByTestId("ops-canvas-zone-settings-pzone_launch"),
    );
    fireEvent.click(
      await screen.findByTestId("ops-canvas-zone-inspector-pause"),
    );
    const confirmDialog = await screen.findByRole("dialog");
    expect(confirmDialog).toBeInTheDocument();

    fireEvent.keyDown(confirmDialog, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(screen.getByTestId("ops-canvas-zone-inspector")).toBeInTheDocument();

    const titleAgain = screen.getByTestId(
      "ops-canvas-zone-inspector-title-input",
    );
    titleAgain.focus();
    fireEvent.keyDown(titleAgain, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByTestId("ops-canvas-zone-inspector")).toBeNull();
    });
  });

  it("assigns distinct target-scoped accessible names to every button in OpsCanvasZoneInspector (en and zh-CN)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/personal-wiki/documents",
      () => ({ items: [] }),
    );
    runtime.server.on("GET", "/v0/tenants/{tenantId}/ops-canvas/zones", () => ({
      zones: [
        makeZone({
          archivedAt: "2026-12-20T00:00:00Z",
          title: "Old Sprint A",
          zoneId: "pzone_arch_1",
        }),
        makeZone({
          archivedAt: "2026-12-21T00:00:00Z",
          title: "Old Sprint B",
          zoneId: "pzone_arch_2",
        }),
      ],
    }));

    const zone = makeZone({
      memberAgentIds: ["agent-1"],
      memberRoomIds: ["room-1"],
      sharedWikiRefs: [
        {
          documentId: "doc-unlisted-a",
          kind: "document",
          readOnly: true,
          refId: "ref-doc-a",
          title: "Architecture ADR",
        },
        {
          documentId: "doc-unlisted-b",
          kind: "document",
          readOnly: true,
          refId: "ref-doc-b",
          title: "Incident Playbook",
        },
        {
          kind: "wiki_page",
          readOnly: true,
          refId: "ref-page-a",
          title: "release/checklist.md",
          wikiPageKey: "release/checklist.md",
        },
        {
          kind: "wiki_page",
          readOnly: true,
          refId: "ref-page-b",
          title: "ops/runbook.md",
          wikiPageKey: "ops/runbook.md",
        },
      ],
    });

    const projectedNodes = makeZoneSnapshot().nodes.map((node) => ({
      activeQueueRule: null,
      blockedByCount: 0,
      completable: node.kind === "agent" || node.kind === "task",
      hasConflict: false,
      node,
      queuedBehindTitle: null,
      runBadgeId: null,
      summary: node.summary,
      title: node.title,
      triggerCount: 0,
    }));

    const checkDistinctAccessibleNames = async (lang: "en" | "zh-CN") => {
      if (lang === "zh-CN") {
        await setLanguage("zh-CN");
      } else {
        resetLanguageForTest();
      }
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const { unmount } = render(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <OpsCanvasZoneInspector
                memberBusyKey={null}
                onAddMember={vi.fn()}
                onClearServerError={vi.fn()}
                onClose={vi.fn()}
                onInspectMemberContext={vi.fn()}
                onRemoveMember={vi.fn()}
                onRequestArchiveZone={vi.fn()}
                onRequestDeleteZone={vi.fn()}
                onRequestPauseZone={vi.fn()}
                onResumeZone={vi.fn()}
                onSaveZone={vi.fn()}
                pausing={false}
                projectedNodes={projectedNodes}
                readOnly={false}
                resuming={false}
                saving={false}
                serverError={null}
                simple={false}
                tenantId={runtime.seed.tenant.id}
                zone={zone}
              />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );

      fireEvent.click(screen.getByTestId("ops-canvas-zone-archived-toggle"));
      await screen.findByTestId("ops-canvas-zone-delete-pzone_arch_2");

      const inspector = screen.getByTestId("ops-canvas-zone-inspector");
      const buttons = within(inspector).getAllByRole("button");
      const accessibleNames = buttons.map((button) => {
        const explicit = button.getAttribute("aria-label")?.trim();
        return explicit || button.textContent?.trim() || "";
      });

      // Every button must have a non-empty, unique accessible name.
      expect(accessibleNames.every((name) => name.length > 0)).toBe(true);
      expect(new Set(accessibleNames).size).toBe(accessibleNames.length);

      if (lang === "en") {
        expect(
          screen.getByTestId(
            "ops-canvas-zone-inspector-remove-doc-doc-unlisted-a",
          ),
        ).toHaveAttribute("aria-label", "Remove document Architecture ADR");
        expect(
          screen.getByTestId(
            "ops-canvas-zone-inspector-remove-page-key-release/checklist.md",
          ),
        ).toHaveAttribute(
          "aria-label",
          "Remove Wiki page release/checklist.md",
        );
        expect(
          screen.getByTestId("ops-canvas-zone-inspect-context-room-room-1"),
        ).toHaveAttribute("aria-label", "Inspect context for Release Room");
        expect(
          screen.getByTestId("ops-canvas-zone-remove-member-room-room-1"),
        ).toHaveAttribute("aria-label", "Revoke Release Room");
        expect(
          screen.getByTestId("ops-canvas-zone-add-member-agent-agent-2"),
        ).toHaveAttribute("aria-label", "Mount Docs Writer");
        expect(
          screen.getByTestId("ops-canvas-zone-delete-pzone_arch_1"),
        ).toHaveAttribute("aria-label", "Delete zone Old Sprint A permanently");
      } else {
        expect(
          screen.getByTestId(
            "ops-canvas-zone-inspector-remove-doc-doc-unlisted-a",
          ),
        ).toHaveAttribute(
          "aria-label",
          "\u79fb\u9664\u6587\u6863\u300cArchitecture ADR\u300d",
        );
        expect(
          screen.getByTestId(
            "ops-canvas-zone-inspector-remove-page-key-release/checklist.md",
          ),
        ).toHaveAttribute(
          "aria-label",
          "\u79fb\u9664 Wiki \u9875\u9762\u300crelease/checklist.md\u300d",
        );
        expect(
          screen.getByTestId("ops-canvas-zone-inspect-context-room-room-1"),
        ).toHaveAttribute(
          "aria-label",
          "\u67e5\u770b\u300cRelease Room\u300d\u7684\u4e0a\u4e0b\u6587",
        );
        expect(
          screen.getByTestId("ops-canvas-zone-remove-member-room-room-1"),
        ).toHaveAttribute(
          "aria-label",
          "\u79fb\u9664\u6210\u5458\u300cRelease Room\u300d",
        );
      }

      unmount();
    };

    try {
      await checkDistinctAccessibleNames("en");
      await checkDistinctAccessibleNames("zh-CN");
    } finally {
      resetLanguageForTest();
    }
  });

  it("interpolates mobile zone card room/agent/ref counts without literal placeholders even when server counts are missing (en and zh-CN)", async () => {
    mockMediaQueries({ mobile: true });
    const runtime = createTestTeamHubRuntime();
    let payloadVariant: "partial" | "plural" = "partial";

    const launchZone = makeZone({
      memberAgentIds: ["agent-1"],
      memberRoomIds: ["room-1"],
      sharedWikiRefs: [
        {
          documentId: "doc-1",
          kind: "document",
          readOnly: true,
          refId: "ref-1",
          title: "ADR 1",
        },
        {
          documentId: "doc-2",
          kind: "document",
          readOnly: true,
          refId: "ref-2",
          title: "ADR 2",
        },
        {
          kind: "wiki_page",
          readOnly: true,
          refId: "ref-3",
          title: "release/checklist.md",
          wikiPageKey: "release/checklist.md",
        },
        {
          kind: "wiki_page",
          readOnly: true,
          refId: "ref-4",
          title: "ops/runbook.md",
          wikiPageKey: "ops/runbook.md",
        },
      ],
      title: "Launch War Room",
      zoneId: "pzone_launch",
    });

    runtime.server.on("GET", "/v0/tenants/{tenantId}/ops-canvas/snapshot", () =>
      makeZoneSnapshot({ zones: [launchZone] }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/mobile-outline",
      () => ({
        activeItems: [],
        counts: {
          activeItemCount: 0,
          needsYouCount: 0,
          pausedZoneCount: 0,
          truncated: false,
          zoneCount: 1,
        },
        generatedAt: "2026-12-26T10:05:00Z",
        needsYouApprovals: [],
        revision: "rev-mobile-counts",
        sectionOrder: ["needs_you_approvals", "zones", "active_items"],
        zones: [
          payloadVariant === "partial"
            ? {
                color: "#2563EB",
                items: [
                  {
                    kind: "room",
                    nodeId: "room:room-1",
                    roomId: "room-1",
                    status: "working",
                    summary: "Coordinating release",
                    title: "Release Room",
                    updatedAt: "2026-12-26T10:04:00Z",
                  },
                  {
                    agentId: "agent-1",
                    kind: "agent",
                    nodeId: "agent:agent-1",
                    status: "working",
                    summary: "Running QA",
                    title: "QA Reviewer",
                    updatedAt: "2026-12-26T10:05:00Z",
                  },
                ],
                memberAgentCount: null,
                memberRoomCount: undefined,
                paused: false,
                redLightCount: undefined,
                sharedWikiRefCount: undefined,
                title: "Launch War Room",
                zoneId: "pzone_launch",
              }
            : {
                activeMemberCount: 5,
                color: "#2563EB",
                items: [],
                memberAgentCount: 3,
                memberRoomCount: 2,
                paused: false,
                redLightCount: 0,
                sharedWikiRefCount: 4,
                title: "Launch War Room",
                zoneId: "pzone_launch",
              },
        ],
      }),
    );

    try {
      // 1. English singular fallback from malformed/partial counts -> "1 Room · 1 Agent · 4 RO"
      resetLanguageForTest();
      const first = renderStrictCanvas({ runtime, simple: false });
      const metaEn = await screen.findByTestId(
        "ops-canvas-mobile-zone-meta-pzone_launch",
      );
      expect(metaEn.textContent).toBe("1 Room · 1 Agent · 4 RO");
      expect(metaEn.textContent).not.toMatch(/\{[^}]+\}/);
      first.view.unmount();

      // 2. English plural counts -> "2 Rooms · 3 Agents · 4 RO"
      payloadVariant = "plural";
      const second = renderStrictCanvas({ runtime, simple: false });
      const metaEnPlural = await screen.findByTestId(
        "ops-canvas-mobile-zone-meta-pzone_launch",
      );
      expect(metaEnPlural.textContent).toBe("2 Rooms · 3 Agents · 4 RO");
      expect(metaEnPlural.textContent).not.toMatch(/\{[^}]+\}/);
      second.view.unmount();

      // 3. zh-CN Everyday & Engineering -> zero literal "{count}" placeholders
      payloadVariant = "partial";
      await setLanguage("zh-CN");
      const third = renderStrictCanvas({ runtime, simple: true });
      const metaZhSimple = await screen.findByTestId(
        "ops-canvas-mobile-zone-meta-pzone_launch",
      );
      expect(metaZhSimple.textContent).toBe(
        "1 \u4e2a Room \u00b7 1 \u4f4d\u52a9\u624b \u00b7 4 \u4efd\u53ea\u8bfb",
      );
      expect(metaZhSimple.textContent).not.toMatch(/\{[^}]+\}/);
      third.view.unmount();

      const fourth = renderStrictCanvas({ runtime, simple: false });
      const metaZhEng = await screen.findByTestId(
        "ops-canvas-mobile-zone-meta-pzone_launch",
      );
      expect(metaZhEng.textContent).toBe(
        "1 \u4e2a Room \u00b7 1 \u4e2a Agent \u00b7 4 \u4efd\u53ea\u8bfb",
      );
      expect(metaZhEng.textContent).not.toMatch(/\{[^}]+\}/);
      fourth.view.unmount();
    } finally {
      resetLanguageForTest();
      mockMediaQueries({ mobile: false });
    }
  });
});
