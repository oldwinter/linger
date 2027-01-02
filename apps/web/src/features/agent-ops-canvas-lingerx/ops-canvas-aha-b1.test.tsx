import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { OpsCanvasConflictBar } from "./ops-canvas-conflict-bar";
import { OpsCanvasGroupLayer } from "./ops-canvas-group-layer";
import { mergeNodeGeometries } from "./ops-canvas-model";
import type {
  OpsCanvasEdge,
  OpsCanvasGroupGeometry,
  OpsCanvasNode,
  OpsCanvasNodeGeometry,
  OpsCanvasProjectZone,
  OpsCanvasProjectedNode,
} from "./ops-canvas-types";
import { reconcileZoneCanvasFrames } from "./ops-canvas-zone-model";

afterEach(() => {
  vi.restoreAllMocks();
});

function makeNode(
  id: string,
  kind: OpsCanvasNode["kind"],
  extra: Partial<OpsCanvasNode> = {},
): OpsCanvasNode {
  return {
    blockedBy: [],
    id,
    kind,
    status: kind === "approval" ? "needs_you" : "working",
    summary: id,
    title: id,
    triggers: [],
    updatedAt: "2027-01-01T00:00:00Z",
    ...extra,
  };
}

function makeZone(
  zoneId: string,
  title: string,
  memberRoomIds: string[],
  memberAgentIds: string[] = [],
): OpsCanvasProjectZone {
  return {
    color: "#2563EB",
    createdAt: "2027-01-01T00:00:00Z",
    memberAgentIds,
    memberRoomIds,
    mountedSlotCount: 0,
    paused: false,
    sharedWikiRefs: [],
    title,
    updatedAt: "2027-01-01T00:00:00Z",
    zoneId,
  };
}

describe("Ops Canvas Slice B-1 R2 (Zone clearance, Approval de-overlap & Conflict Bar a11y)", () => {
  it("preserves legacy zone:<id> frames, keeps auto zones below HUD without height bloat, and never mutates ordinary groups (M6 P1-1, P2-4..6)", () => {
    const r1 = makeNode("room:r1", "room", { roomId: "r1" });
    const r2 = makeNode("room:r2", "room", { roomId: "r2" });
    const r3 = makeNode("room:r3", "room", { roomId: "r3" });
    const zA = makeZone("pzone_a", "Zone A", ["r1"]);
    const zB = makeZone("pzone_b", "Zone B", ["r2"]);
    const zC = makeZone("pzone_c", "Zone C", ["r3"]);

    const legacySaved: OpsCanvasGroupGeometry = {
      height: 500,
      id: "zone:pzone_a",
      label: "Old Zone A",
      nodeIds: ["room:r1"],
      width: 700,
      x: 900,
      y: 900,
    };
    const ordinaryGroup: OpsCanvasGroupGeometry = {
      height: 240,
      id: "grp-user",
      label: "User Group",
      nodeIds: ["room:r1"],
      width: 400,
      x: 900,
      y: 910,
    };
    const geoms = new Map<string, OpsCanvasNodeGeometry>([
      ["room:r1", { height: 144, width: 300, x: 100, y: 120 }],
      ["room:r2", { height: 144, width: 300, x: 120, y: 120 }],
      ["room:r3", { height: 144, width: 300, x: 140, y: 120 }],
    ]);
    const legacyRes = reconcileZoneCanvasFrames(
      [zA],
      [r1],
      [legacySaved, ordinaryGroup],
      geoms,
      { x: 0, y: 0, zoom: 1 },
      { height: 900, width: 1440 },
    );
    expect(legacyRes.map((g) => g.id)).toEqual(["grp-user", "pzone_a"]);
    expect(legacyRes[1]).toMatchObject({
      height: 500,
      width: 700,
      x: 900,
      y: 900,
    });
    expect(legacyRes[0]?.y).toBe(910);

    render(
      <OpsCanvasGroupLayer
        groupContextExtension={{
          activeZonesById: new Map([[zA.zoneId, zA]]),
        }}
        groups={legacyRes}
        onDeleteEmptyGroup={vi.fn()}
        onGroupPointerDown={vi.fn()}
        onRenameGroup={vi.fn()}
        readOnly
        simple={false}
      />,
    );
    const groupSection = screen.getByTestId("ops-canvas-group-grp-user");
    expect(groupSection.style.transform).toBe("translate3d(900px, 910px, 0)");
    const groupHeader = groupSection.querySelector("header");
    expect(Number.parseInt(groupHeader?.style.marginTop || "0", 10)).toBe(38);

    const autoRes = reconcileZoneCanvasFrames(
      [zA, zB, zC],
      [r1, r2, r3],
      [],
      geoms,
      { x: 0, y: 0, zoom: 1 },
      { height: 900, width: 1440 },
    );
    expect(autoRes).toHaveLength(3);
    for (const frame of autoRes) {
      expect(frame.y).toBeGreaterThanOrEqual(4);
    }
    const ys = autoRes.map((f) => f.y).sort((a, b) => a - b);
    expect(ys[1]! - ys[0]!).toBeGreaterThanOrEqual(44);
    expect(ys[2]! - ys[1]!).toBeGreaterThanOrEqual(44);
    const shiftedUp = autoRes.find((f) => f.y < 60)!;
    expect(shiftedUp.y + shiftedUp.height).toBe(380);
  });

  it("keeps de-overlapped approval cards in-bounds, avoids worse collisions, and honors pinned/persisted guards (M6 P1-2, P2-7)", () => {
    const rooms = [
      makeNode("room:left", "room"),
      makeNode("agent:claude", "agent"),
      makeNode("agent:codex", "agent"),
    ];
    const approval = makeNode("approval:dec-1", "approval");
    const edges: OpsCanvasEdge[] = [
      {
        fromNodeId: "approval:dec-1",
        id: "e1",
        kind: "approval_for",
        toNodeId: "agent:claude",
      },
    ];
    const persisted: Record<string, OpsCanvasNodeGeometry> = {
      "agent:claude": { height: 156, width: 300, x: 380, y: 250 },
      "agent:codex": { height: 156, width: 300, x: 1100, y: 40 },
      "approval:dec-1": { height: 148, width: 300, x: 1120, y: 60 },
      "room:left": { height: 152, width: 300, x: 40, y: 40 },
    };

    const merged = mergeNodeGeometries(
      [...rooms, approval],
      edges,
      [],
      persisted,
      "topology",
    );
    const moved = merged.get("approval:dec-1")!;
    expect(moved.x + moved.width).toBeLessThanOrEqual(1420);
    expect(moved.x).toBe(40);
    expect(moved.y).toBe(250);

    const pinned = mergeNodeGeometries(
      [...rooms, approval],
      edges,
      [],
      persisted,
      "topology",
      { pinnedNodeIds: new Set(["approval:dec-1"]) },
    );
    expect(pinned.get("approval:dec-1")).toMatchObject({ x: 1120, y: 60 });

    const forPut = mergeNodeGeometries(
      [...rooms, approval],
      edges,
      [],
      persisted,
      "topology",
      { preservePersisted: true },
    );
    expect(forPut.get("approval:dec-1")).toMatchObject({ x: 1120, y: 60 });

    const appr2 = makeNode("approval:dec-2", "approval");
    const apprOnly = mergeNodeGeometries(
      [approval, appr2],
      [],
      [],
      {
        "approval:dec-1": { height: 148, width: 300, x: 100, y: 100 },
        "approval:dec-2": { height: 148, width: 300, x: 110, y: 110 },
      },
      "topology",
    );
    expect(apprOnly.get("approval:dec-1")).toMatchObject({ x: 100, y: 100 });
    expect(apprOnly.get("approval:dec-2")).toMatchObject({ x: 110, y: 110 });

    const wallNodes: OpsCanvasNode[] = [approval];
    const wallPersisted: Record<string, OpsCanvasNodeGeometry> = {
      "approval:dec-1": { height: 148, width: 300, x: 400, y: 400 },
    };
    for (let col = 0; col <= 4; col++) {
      for (let row = 0; row <= 5; row++) {
        const id = `room:w-${col}-${row}`;
        wallNodes.push(makeNode(id, "room"));
        wallPersisted[id] = {
          height: 152,
          width: 300,
          x: col * 320,
          y: row * 170,
        };
      }
    }
    const wallMerged = mergeNodeGeometries(
      wallNodes,
      [],
      [],
      wallPersisted,
      "topology",
    );
    const placed = wallMerged.get("approval:dec-1")!;
    const overlapsAnyWallRoom = wallNodes.some((n) => {
      if (n.id === "approval:dec-1") return false;
      const og = wallMerged.get(n.id)!;
      return (
        Math.min(placed.x + placed.width, og.x + og.width) >
          Math.max(placed.x, og.x) &&
        Math.min(placed.y + placed.height, og.y + og.height) >
          Math.max(placed.y, og.y)
      );
    });
    if (placed.x !== 400 || placed.y !== 400) {
      expect(overlapsAnyWallRoom).toBe(false);
    }
  });

  it("keeps conflict bar toggle mounted with aria-controls, preserves focus, and collapses on Escape (P2-9)", () => {
    const makeProjected = (
      id: string,
      title: string,
    ): OpsCanvasProjectedNode => ({
      activeQueueRule: null,
      blockedByCount: 0,
      completable: true,
      hasConflict: true,
      node: makeNode(id, "agent"),
      queuedBehindTitle: null,
      runBadgeId: null,
      summary: "Working",
      title,
      triggerCount: 0,
    });
    const projected = new Map<string, OpsCanvasProjectedNode>([
      ["agent:codex", makeProjected("agent:codex", "Codex")],
      ["agent:claude", makeProjected("agent:claude", "Claude")],
    ]);

    render(
      <OpsCanvasConflictBar
        actionError={null}
        approvalDrawerOpen={false}
        conflicts={[
          {
            conflictId: "c1",
            nodeA: "agent:codex",
            nodeB: "agent:claude",
            reasonKind: "workspace_overlap",
            resourceKey: "apps/web",
            severity: "warning",
          },
        ]}
        onCancelPendingWire={vi.fn()}
        onConfirmPendingWire={vi.fn()}
        onDismissError={vi.fn()}
        onFocusNode={vi.fn()}
        onQueueAfter={vi.fn()}
        pendingWire={null}
        pendingWireSubmitting={false}
        projectedById={projected}
        queuingPairKey={null}
        readOnly={false}
        simple={false}
      />,
    );

    const toggle = screen.getByTestId("ops-canvas-conflict-toggle");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).toHaveAttribute("aria-controls");
    expect(toggle.textContent).toContain("Active conflicts (1)");
    toggle.focus();

    fireEvent.click(toggle);
    expect(screen.getByTestId("ops-canvas-conflict-toggle")).toBe(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(document.activeElement).toBe(toggle);
    expect(toggle.getAttribute("aria-label")).not.toBe("Dismiss notice");

    fireEvent.keyDown(screen.getByTestId("ops-canvas-conflict-radar"), {
      key: "Escape",
    });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(document.activeElement).toBe(toggle);
  });
});
