import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";

import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { resolveWireEndpointNodeId } from "./ops-canvas-handoff-model";
import {
  areCanvasLayoutsEqual,
  areGroupGeometriesEqual,
} from "./ops-canvas-model";
import {
  getOpsCanvasTenantSyncStore,
  normalizeOpsCanvasSnapshot,
  opsCanvasSnapshotQueryKey,
} from "./ops-canvas-sync-store";
import type { OpsCanvasSnapshotResponse } from "./ops-canvas-types";
import { buildFallbackMobileOutline } from "./ops-canvas-zone-model";

const TENANT_ID = "tenant-sync-test";
const STAGE_SIZE = { height: 800, width: 1200 };
const DEFAULT_VP = { x: 40, y: 40, zoom: 1 };

function makeBaseSnapshot(
  overrides: Partial<OpsCanvasSnapshotResponse> = {},
): OpsCanvasSnapshotResponse {
  const now = "2026-12-28T10:00:00Z";
  return {
    conflicts: [],
    edges: [],
    generatedAt: now,
    handoffWires: [],
    layout: {
      groups: [
        {
          height: 300,
          id: "grp_plain",
          label: "Plain Group",
          nodeIds: ["room:r1"],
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
        summary: "Room 1",
        title: "Room 1",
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
        summary: "Agent 1",
        title: "Agent 1",
        triggers: [],
        updatedAt: now,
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
        updatedAt: now,
      },
      {
        agentId: "a1",
        blockedBy: [],
        id: "task:t1",
        kind: "task",
        roomId: "r1",
        status: "working",
        summary: "Task 1",
        taskId: "t1",
        title: "Task 1",
        triggers: [],
        updatedAt: now,
      },
    ],
    queueRules: [],
    revision: "rev-1",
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

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 15));
}

describe("ops-canvas-sync-store (QueryClient-scoped R4 concurrency guarantees)", () => {
  it("[P1-02] advances surviving field baselines on PUT ack so coalesced edits (800->900->950, 440->540->620) survive status SSE", async () => {
    const queryClient = new QueryClient();
    const runtime = createTestTeamHubRuntime();
    const key = opsCanvasSnapshotQueryKey(TENANT_ID);
    const snap0 = makeBaseSnapshot();
    queryClient.setQueryData(key, snap0);

    const store = getOpsCanvasTenantSyncStore(queryClient, TENANT_ID);
    store.reconcileIncomingSnapshot(snap0);

    const putBodies: OpsCanvasSnapshotResponse["layout"][] = [];
    const putResolvers: Array<
      (layout: OpsCanvasSnapshotResponse["layout"]) => void
    > = [];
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

    // Edit #1: task:t1 800 -> 900, grp_plain 440 -> 540 (PUT #1 starts)
    store.recordNodePos("task:t1", 900, 80);
    store.recordGroupSize("grp_plain", 540, 300);
    store.scheduleLayoutPut({
      client: runtime.client,
      fallbackLens: "topology",
      fallbackViewport: DEFAULT_VP,
      queryClient,
      stageSize: STAGE_SIZE,
    });
    await flushMicrotasks();
    expect(putBodies.length).toBe(1);
    expect(putBodies[0]!.nodes["task:t1"]?.x).toBe(900);
    expect(putBodies[0]!.groups.find((g) => g.id === "grp_plain")?.width).toBe(
      540,
    );

    // Coalesced Edit #2 while PUT #1 in flight: task:t1 900 -> 950, grp_plain 540 -> 620
    store.recordNodePos("task:t1", 950, 80);
    store.recordGroupSize("grp_plain", 620, 300);
    store.scheduleLayoutPut({
      client: runtime.client,
      fallbackLens: "topology",
      fallbackViewport: DEFAULT_VP,
      queryClient,
      stageSize: STAGE_SIZE,
    });
    expect(putBodies.length).toBe(1);

    // PUT #1 acks with 900 & 540 -> baseline MUST advance to 900 & 540!
    putResolvers[0]!({
      ...putBodies[0]!,
      updatedAt: "2026-12-28T10:01:00Z",
    });
    await flushMicrotasks();

    // Status-only SSE carrying the newly confirmed 900 & 540 arrives
    const statusSse: OpsCanvasSnapshotResponse = {
      ...snap0,
      layout: {
        ...putBodies[0]!,
        updatedAt: "2026-12-28T10:01:01Z",
      },
      revision: "rev-status-900",
    };
    queryClient.setQueryData(key, statusSse);
    store.reconcileIncomingSnapshot(statusSse);

    // Surviving coalesced edits 950 & 620 MUST NOT regress back to 900 / 540!
    const projected = store.projectLayout(statusSse, {
      fallbackLens: "topology",
      fallbackViewport: DEFAULT_VP,
      forceInit: false,
      includeSpeculative: true,
      stageSize: STAGE_SIZE,
    });
    expect(projected.merged.get("task:t1")?.x).toBe(950);
    expect(
      projected.reconciledGroups.find((g) => g.id === "grp_plain")?.width,
    ).toBe(620);

    // Coalesced PUT #2 MUST send 950 & 620
    expect(putBodies.length).toBe(2);
    expect(putBodies[1]!.nodes["task:t1"]?.x).toBe(950);
    expect(putBodies[1]!.groups.find((g) => g.id === "grp_plain")?.width).toBe(
      620,
    );
    putResolvers[1]!({ ...putBodies[1]!, updatedAt: "2026-12-28T10:01:02Z" });
    await flushMicrotasks();
  });

  it("[P1-03 & P2-02] rebases ordinary-group add/remove members & label across remote additions, prunes deleted nodes, and keeps deletion tombstones across create acks", async () => {
    const queryClient = new QueryClient();
    const runtime = createTestTeamHubRuntime();
    const key = opsCanvasSnapshotQueryKey(TENANT_ID);
    const snap0 = makeBaseSnapshot();
    queryClient.setQueryData(key, snap0);

    const store = getOpsCanvasTenantSyncStore(queryClient, TENANT_ID);
    store.reconcileIncomingSnapshot(snap0);

    const putBodies: OpsCanvasSnapshotResponse["layout"][] = [];
    const putResolvers: Array<
      (layout: OpsCanvasSnapshotResponse["layout"]) => void
    > = [];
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

    // Locally drag task:t1 into grp_plain and rename grp_plain
    store.recordOrdinaryGroupMemberChange("grp_plain", "task:t1", "add");
    store.recordGroupLabel("grp_plain", "Renamed Plain");

    // Live group member resolution MUST include locally added task:t1 immediately
    const liveMembers = store.resolveLiveGroupMemberIds(
      snap0,
      "grp_plain",
      STAGE_SIZE,
      DEFAULT_VP,
      "topology",
    );
    expect(liveMembers?.has("task:t1")).toBe(true);
    expect(liveMembers?.has("room:r1")).toBe(true);

    // Concurrent remote SSE adds agent:a1 to grp_plain and deletes room:r1 from nodes
    const sseWithRemoteAdd: OpsCanvasSnapshotResponse = {
      ...snap0,
      layout: {
        ...snap0.layout,
        groups: snap0.layout.groups.map((g) =>
          g.id === "grp_plain" ? { ...g, nodeIds: ["room:r1", "agent:a1"] } : g,
        ),
      },
      nodes: snap0.nodes.filter((n) => n.id !== "room:r1"),
      revision: "rev-remote-member",
    };
    queryClient.setQueryData(key, sseWithRemoteAdd);
    const projected = store.projectLayout(sseWithRemoteAdd, {
      fallbackLens: "topology",
      fallbackViewport: DEFAULT_VP,
      forceInit: false,
      includeSpeculative: true,
      stageSize: STAGE_SIZE,
    });
    const grp = projected.reconciledGroups.find((g) => g.id === "grp_plain")!;
    // Keeps remote agent:a1 + local task:t1, prunes SSE-deleted room:r1, keeps rename!
    expect(grp.nodeIds).toEqual(["agent:a1", "task:t1"]);
    expect(grp.label).toBe("Renamed Plain");

    // [P2-02] Create empty group while PUT #1 launches, then delete it before PUT #1 settles
    store.recordGroupCreate({
      height: 300,
      id: "grp_temp",
      label: "Temp Group",
      nodeIds: [],
      width: 440,
      x: 100,
      y: 100,
    });
    store.scheduleLayoutPut({
      client: runtime.client,
      fallbackLens: "topology",
      fallbackViewport: DEFAULT_VP,
      queryClient,
      stageSize: STAGE_SIZE,
    });
    await flushMicrotasks();
    expect(putBodies.length).toBe(1);
    expect(putBodies[0]!.groups.some((g) => g.id === "grp_temp")).toBe(true);

    // Delete grp_temp while creation PUT #1 is still in flight
    store.recordGroupDelete("grp_temp");
    store.scheduleLayoutPut({
      client: runtime.client,
      fallbackLens: "topology",
      fallbackViewport: DEFAULT_VP,
      queryClient,
      stageSize: STAGE_SIZE,
    });

    // Resolve creation PUT #1 -> deletion tombstone MUST keep grp_temp hidden and delete it in PUT #2!
    putResolvers[0]!({ ...putBodies[0]!, updatedAt: "2026-12-28T10:02:00Z" });
    await flushMicrotasks();
    expect(putBodies.length).toBe(2);
    expect(putBodies[1]!.groups.some((g) => g.id === "grp_temp")).toBe(false);
    putResolvers[1]!({ ...putBodies[1]!, updatedAt: "2026-12-28T10:02:01Z" });
    await flushMicrotasks();
  });

  it("[P1-04 & P1-06] drops failed PUT deltas superseded by newer SSE (910) before draining, and discards stale snapshot GETs predating a committed PUT", async () => {
    const queryClient = new QueryClient();
    const runtime = createTestTeamHubRuntime();
    const key = opsCanvasSnapshotQueryKey(TENANT_ID);
    const snap0 = makeBaseSnapshot();
    queryClient.setQueryData(key, snap0);

    const store = getOpsCanvasTenantSyncStore(queryClient, TENANT_ID);
    store.reconcileIncomingSnapshot(snap0);

    const putBodies: OpsCanvasSnapshotResponse["layout"][] = [];
    const putHandlers: Array<{
      resolve: (l: OpsCanvasSnapshotResponse["layout"]) => void;
      reject: (e: Error) => void;
    }> = [];
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/ops-canvas/layout",
      ({ body }) => {
        const layout = body as OpsCanvasSnapshotResponse["layout"];
        putBodies.push(layout);
        return new Promise((resolve, reject) => {
          putHandlers.push({ reject, resolve });
        });
      },
    );

    // Capture an older snapshot GET read epoch BEFORE PUT #1
    const staleReadEpoch = store.getWriteEpoch();

    // Start PUT #1 resizing grp_plain 440 -> 540
    store.recordGroupSize("grp_plain", 540, 300);
    store.scheduleLayoutPut({
      client: runtime.client,
      fallbackLens: "topology",
      fallbackViewport: DEFAULT_VP,
      queryClient,
      stageSize: STAGE_SIZE,
    });
    await flushMicrotasks();
    expect(putBodies.length).toBe(1);

    // Newer SSE arrives changing grp_plain width to 910 while PUT #1 is in flight
    const sse910: OpsCanvasSnapshotResponse = {
      ...snap0,
      layout: {
        ...snap0.layout,
        groups: snap0.layout.groups.map((g) =>
          g.id === "grp_plain" ? { ...g, width: 910 } : g,
        ),
      },
      revision: "rev-910",
    };
    queryClient.setQueryData(key, sse910);

    // Queue an unrelated task drag while PUT #1 is still in flight
    store.recordNodePos("task:t1", 900, 80);
    store.scheduleLayoutPut({
      client: runtime.client,
      fallbackLens: "topology",
      fallbackViewport: DEFAULT_VP,
      queryClient,
      stageSize: STAGE_SIZE,
    });

    // Reject PUT #1 (540) -> MUST reconcile against 910 BEFORE draining PUT #2!
    putHandlers[0]!.reject(new Error("PUT failed"));
    await flushMicrotasks();

    expect(putBodies.length).toBe(2);
    // PUT #2 MUST preserve 910 (NEVER overwrite with failed stale 540!) + new task:t1 900
    expect(putBodies[1]!.groups.find((g) => g.id === "grp_plain")?.width).toBe(
      910,
    );
    expect(putBodies[1]!.nodes["task:t1"]?.x).toBe(900);

    // Resolve PUT #2 (task:t1 = 900) -> writeEpoch advances!
    putHandlers[1]!.resolve({
      ...putBodies[1]!,
      updatedAt: "2026-12-28T10:03:00Z",
    });
    await flushMicrotasks();

    // [P1-06] Late stale snapshot GET (started at staleReadEpoch with task:t1 = 800) finishes now
    const reconciledStaleGet = store.reconcileIncomingSnapshot(
      snap0,
      staleReadEpoch,
    );
    expect(reconciledStaleGet.layout.nodes["task:t1"]?.x).toBe(900);
  });

  it("[P1-07, P1-08, P1-09] isolates speculative zone-drop coords from unrelated PUTs, prevents SSE-deleted zone resurrection, and serializes inverse membership intents", async () => {
    const queryClient = new QueryClient();
    const runtime = createTestTeamHubRuntime();
    const key = opsCanvasSnapshotQueryKey(TENANT_ID);
    const snap0 = makeBaseSnapshot();
    queryClient.setQueryData(key, snap0);

    const store = getOpsCanvasTenantSyncStore(queryClient, TENANT_ID);
    store.reconcileIncomingSnapshot(snap0);

    const putBodies: OpsCanvasSnapshotResponse["layout"][] = [];
    let resolveAdd!: (v: unknown) => void;
    let rejectAdd!: (e: Error) => void;
    let removeCalls = 0;

    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/ops-canvas/layout",
      ({ body }) => {
        const layout = body as OpsCanvasSnapshotResponse["layout"];
        putBodies.push(layout);
        return { ...layout, updatedAt: "2026-12-28T10:04:00Z", version: 2 };
      },
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/members",
      () =>
        new Promise((resolve, reject) => {
          resolveAdd = resolve;
          rejectAdd = reject;
        }),
    );
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/members/{memberKind}/{memberId}",
      () => {
        removeCalls += 1;
        return {
          mountedRefCount: 0,
          revokedRefCount: 1,
          zone: { ...snap0.zones![0]!, memberRoomIds: ["r1"] },
        };
      },
    );

    // [P1-09] Drop room:r2 into pzone_alpha at Y=220 (POST add-member held)
    const gen1 = store.bumpNodeGen("room:r2");
    store.runZoneMembershipDrop({
      client: runtime.client,
      droppedPos: { x: 60, y: 220 },
      enteredZoneIds: ["pzone_alpha"],
      fallbackLens: "topology",
      fallbackViewport: DEFAULT_VP,
      leftZoneIds: [],
      member: { id: "r2", kind: "room" },
      nodeGen: gen1,
      nodeId: "room:r2",
      queryClient,
      stageSize: STAGE_SIZE,
    });
    await flushMicrotasks();

    // UI projection shows speculative Y=220, while persistable layout EXCLUDES it (stays 320)!
    const uiProj = store.projectLayout(snap0, {
      fallbackLens: "topology",
      fallbackViewport: DEFAULT_VP,
      forceInit: false,
      includeSpeculative: true,
      stageSize: STAGE_SIZE,
    });
    expect(uiProj.merged.get("room:r2")?.y).toBe(220);

    // Unrelated task drag fires layout PUT while add-member is still pending -> MUST NOT leak Y=220!
    store.recordNodePos("task:t1", 910, 80);
    store.scheduleLayoutPut({
      client: runtime.client,
      fallbackLens: "topology",
      fallbackViewport: DEFAULT_VP,
      queryClient,
      stageSize: STAGE_SIZE,
    });
    await flushMicrotasks();
    expect(putBodies.length).toBe(1);
    expect(putBodies[0]!.nodes["room:r2"]?.y).toBe(320);

    // Meanwhile SSE moves room:r2 remotely to Y=560
    const sse560: OpsCanvasSnapshotResponse = {
      ...queryClient.getQueryData<OpsCanvasSnapshotResponse>(key)!,
      layout: {
        ...queryClient.getQueryData<OpsCanvasSnapshotResponse>(key)!.layout,
        nodes: {
          ...queryClient.getQueryData<OpsCanvasSnapshotResponse>(key)!.layout
            .nodes,
          "room:r2": { height: 144, width: 300, x: 60, y: 560 },
        },
      },
    };
    queryClient.setQueryData(key, sse560);

    // Reject add-member -> speculative overlay clears and UI falls back to remote 560 (NEVER stale 320!)
    rejectAdd(new Error("409 rejected"));
    await flushMicrotasks();
    const afterReject = store.projectLayout(
      queryClient.getQueryData<OpsCanvasSnapshotResponse>(key)!,
      {
        fallbackLens: "topology",
        fallbackViewport: DEFAULT_VP,
        forceInit: false,
        includeSpeculative: true,
        stageSize: STAGE_SIZE,
      },
    );
    expect(afterReject.merged.get("room:r2")?.y).toBe(560);

    // [P1-07] Rapid enter -> immediate leave while add-member in flight MUST fire DELETE once add resolves!
    const gen2 = store.bumpNodeGen("room:r2");
    store.runZoneMembershipDrop({
      client: runtime.client,
      droppedPos: { x: 60, y: 220 },
      enteredZoneIds: ["pzone_alpha"],
      fallbackLens: "topology",
      fallbackViewport: DEFAULT_VP,
      leftZoneIds: [],
      member: { id: "r2", kind: "room" },
      nodeGen: gen2,
      nodeId: "room:r2",
      queryClient,
      stageSize: STAGE_SIZE,
    });
    await flushMicrotasks();
    const gen3 = store.bumpNodeGen("room:r2");
    store.runZoneMembershipDrop({
      client: runtime.client,
      droppedPos: { x: 60, y: 500 },
      enteredZoneIds: [],
      fallbackLens: "topology",
      fallbackViewport: DEFAULT_VP,
      leftZoneIds: ["pzone_alpha"],
      member: { id: "r2", kind: "room" },
      nodeGen: gen3,
      nodeId: "room:r2",
      queryClient,
      stageSize: STAGE_SIZE,
    });
    resolveAdd({
      mountedRefCount: 1,
      revokedRefCount: 0,
      zone: { ...snap0.zones![0]!, memberRoomIds: ["r1", "r2"] },
    });
    await flushMicrotasks();
    expect(removeCalls).toBe(1);

    // [P1-08] SSE deletes pzone_alpha while add-member POST is in flight -> resolving POST MUST NOT resurrect it!
    const gen4 = store.bumpNodeGen("room:r2");
    store.runZoneMembershipDrop({
      client: runtime.client,
      droppedPos: { x: 60, y: 220 },
      enteredZoneIds: ["pzone_alpha"],
      fallbackLens: "topology",
      fallbackViewport: DEFAULT_VP,
      leftZoneIds: [],
      member: { id: "r2", kind: "room" },
      nodeGen: gen4,
      nodeId: "room:r2",
      queryClient,
      stageSize: STAGE_SIZE,
    });
    await flushMicrotasks();
    queryClient.setQueryData<OpsCanvasSnapshotResponse>(key, (curr) =>
      curr ? { ...curr, zones: [] } : curr,
    );
    resolveAdd({
      mountedRefCount: 1,
      revokedRefCount: 0,
      zone: { ...snap0.zones![0]!, memberRoomIds: ["r1", "r2"] },
    });
    await flushMicrotasks();
    const finalCached =
      queryClient.getQueryData<OpsCanvasSnapshotResponse>(key)!;
    expect(finalCached.zones).toEqual([]);
  });

  it("[P2-03, P2-09, P2-10] guards stationary viewport no-ops, null group entries, and numeric roomId handoff/mobile outline lookup", () => {
    const queryClient = new QueryClient();
    const store = getOpsCanvasTenantSyncStore(queryClient, TENANT_ID);
    expect(store.recordViewport(DEFAULT_VP, DEFAULT_VP)).toBe(false);

    const rawMalformed = makeBaseSnapshot({
      layout: {
        ...makeBaseSnapshot().layout,
        groups: [
          null as unknown as OpsCanvasSnapshotResponse["layout"]["groups"][number],
        ],
      },
      nodes: [
        {
          blockedBy: [],
          id: "room:42",
          kind: "room",
          roomId: 42 as unknown as string,
          status: "working",
          summary: "Numeric room",
          title: "Numeric Room 42",
          triggers: [],
          updatedAt: "2026-12-28T10:00:00Z",
        },
      ],
      zones: [
        {
          ...makeBaseSnapshot().zones![0]!,
          memberRoomIds: ["42"],
          zoneId: "pzone_num",
        },
      ],
    });

    // [P2-10] Raw null group entries must NEVER throw TypeError in structural equality
    expect(() =>
      areGroupGeometriesEqual(rawMalformed.layout.groups, []),
    ).not.toThrow();
    expect(() =>
      areCanvasLayoutsEqual(rawMalformed.layout, makeBaseSnapshot().layout),
    ).not.toThrow();

    // [P2-09] Normalized snapshot + downstream handoff endpoint & mobile outline resolve numeric roomId 42!
    const normalized = normalizeOpsCanvasSnapshot(rawMalformed);
    expect(normalized.nodes[0]?.roomId).toBe("42");
    expect(normalized.layout.groups).toEqual([]);

    const geoms = new Map([
      ["room:custom-42", { height: 144, width: 300, x: 0, y: 0 }],
    ]);
    const numericAliasNodes = [
      {
        ...rawMalformed.nodes[0]!,
        id: "room:custom-42",
      },
    ];
    expect(
      resolveWireEndpointNodeId(
        { id: "42", kind: "room" },
        geoms,
        numericAliasNodes,
      ),
    ).toBe("room:custom-42");

    const outline = buildFallbackMobileOutline(rawMalformed);
    expect(outline.zones[0]?.items.map((i) => i.nodeId)).toEqual(["room:42"]);
    expect(outline.activeItems).toEqual([]);
  });
});
