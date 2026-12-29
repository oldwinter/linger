import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";

import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { resolveWireEndpointNodeId } from "./ops-canvas-handoff-model";
import {
  areCanvasLayoutsEqual,
  areGroupGeometriesEqual,
} from "./ops-canvas-model";
import {
  type OpsCanvasTenantSyncStore,
  OpsCanvasLayoutConflictError,
  commitPublicSaveOpsCanvasLayoutAck,
  computeRawCanvasPersistenceSignature,
  getOpsCanvasTenantSyncStore,
  hasQueryAbandonedRefresh,
  markQueryAbandonedRefresh,
  markQueryEverTokenized,
  markTenantEverTokenized,
  normalizeOpsCanvasSnapshot,
  opsCanvasSnapshotQueryKey,
  peekOpsCanvasTenantSyncStore,
  readQuerySnapshotTokenProvenance,
  recordQuerySnapshotTokenProvenance,
  registerOpsCanvasErrorConsumer,
  resolveSnapshotBoundProvenance,
} from "./ops-canvas-sync-store";

async function waitUntil(
  predicate: () => boolean,
  label: string,
  maxTicks = 400,
): Promise<void> {
  for (let i = 0; i < maxTicks; i += 1) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  if (!predicate()) {
    throw new Error(`Timed out waiting for condition: ${label}`);
  }
}

function commitAuthoritativeGet(
  store: OpsCanvasTenantSyncStore,
  queryClient: QueryClient,
  key: ReturnType<typeof opsCanvasSnapshotQueryKey>,
  raw: OpsCanvasSnapshotResponse,
): OpsCanvasSnapshotResponse {
  const tokens = store.beginAuthoritativeSnapshotFetch();
  const ingested = store.ingestAuthoritativeSnapshot(raw, tokens);
  store.endAuthoritativeSnapshotFetch(tokens.fetchEpoch);
  queryClient.setQueryData<OpsCanvasSnapshotResponse>(key, ingested);
  return ingested;
}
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
    commitAuthoritativeGet(store, queryClient, key, sse910);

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

  it("[R4-01, R4-02, R4-03, R4-04, R4-05, R4-06, R4-13, R4-19] enforces SSE-echo ACK reconciliation, unconditional writeEpoch, ABSENT baseline, synthesized live zones, per-member ops, eviction resilience, memory cleanup, and float zoom precision", async () => {
    const queryClient = new QueryClient();
    const runtime = createTestTeamHubRuntime();
    const key = opsCanvasSnapshotQueryKey(TENANT_ID);

    // Include an unsaved live task (no layout.nodes entry -> ABSENT baseline) and
    // a synthesized live zone (in zones[], absent from layout.groups[])
    const baseSnap = makeBaseSnapshot();
    const snap0: OpsCanvasSnapshotResponse = {
      ...baseSnap,
      nodes: [
        ...baseSnap.nodes,
        {
          blockedBy: [],
          id: "task:unsaved",
          kind: "task",
          status: "working",
          summary: "Unsaved task",
          taskId: "unsaved",
          title: "Unsaved Task",
          triggers: [],
          updatedAt: "2026-12-28T10:00:00Z",
        },
      ],
      zones: [
        ...baseSnap.zones!,
        {
          color: "#059669",
          createdAt: "2026-12-28T10:00:00Z",
          memberAgentIds: [],
          memberRoomIds: ["r2"],
          mountedSlotCount: 1,
          paused: false,
          sharedWikiRefs: [],
          title: "Synthesized Zone",
          updatedAt: "2026-12-28T10:00:00Z",
          zoneId: "pzone_synth",
        },
      ],
    };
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

    // [R4-01] Send PUT #1 (900/540), queue (950/620), deliver SSE echo of PUT #1 BEFORE HTTP ACK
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

    store.recordNodePos("task:t1", 950, 80);
    store.recordGroupSize("grp_plain", 620, 300);
    store.scheduleLayoutPut({
      client: runtime.client,
      fallbackLens: "topology",
      fallbackViewport: DEFAULT_VP,
      queryClient,
      stageSize: STAGE_SIZE,
    });

    // SSE echo of PUT #1 arrives BEFORE PUT #1's HTTP ACK!
    const sseEchoPut1: OpsCanvasSnapshotResponse = {
      ...snap0,
      layout: {
        ...putBodies[0]!,
        updatedAt: "2026-12-28T10:00:30Z",
      },
      revision: "rev-echo-put1",
    };
    queryClient.setQueryData(key, sseEchoPut1);
    store.reconcileIncomingSnapshot(sseEchoPut1);

    // [R4-02] Concurrent refresh starts BEFORE PUT #1 ACKs
    const midReadEpoch = store.beginSnapshotRead();
    // Resolve PUT #1 -> writeEpoch MUST advance unconditionally AND PUT #2 MUST send [950, 620]!
    putHandlers[0]!.resolve({
      ...putBodies[0]!,
      updatedAt: "2026-12-28T10:00:31Z",
    });
    await flushMicrotasks();

    expect(putBodies.length).toBe(2);
    expect(putBodies[1]!.nodes["task:t1"]?.x).toBe(950);
    expect(putBodies[1]!.groups.find((g) => g.id === "grp_plain")?.width).toBe(
      620,
    );

    // Delayed GET returning stale 800 MUST be discarded by unconditionally advanced writeEpoch!
    const guarded = store.reconcileIncomingSnapshot(snap0, midReadEpoch);
    store.endSnapshotRead();
    expect(guarded.layout.nodes["task:t1"]?.x).toBe(900);

    putHandlers[1]!.resolve({
      ...putBodies[1]!,
      updatedAt: "2026-12-28T10:00:32Z",
    });
    await flushMicrotasks();

    // [R4-03] Unsaved live task (ABSENT baseline) dragged to 900 -> SSE materializes 910 ->
    // unrelated resize queued -> PUT rejects -> drained PUT MUST send 910 (not stale 900)!
    store.recordNodePos("task:unsaved", 900, 120);
    store.scheduleLayoutPut({
      client: runtime.client,
      fallbackLens: "topology",
      fallbackViewport: DEFAULT_VP,
      queryClient,
      stageSize: STAGE_SIZE,
    });
    await flushMicrotasks();
    expect(putBodies.length).toBe(3);

    const sseMaterialized910: OpsCanvasSnapshotResponse = {
      ...queryClient.getQueryData<OpsCanvasSnapshotResponse>(key)!,
      layout: {
        ...queryClient.getQueryData<OpsCanvasSnapshotResponse>(key)!.layout,
        nodes: {
          ...queryClient.getQueryData<OpsCanvasSnapshotResponse>(key)!.layout
            .nodes,
          "task:unsaved": { height: 144, width: 300, x: 910, y: 120 },
        },
      },
      revision: "rev-unsaved-910",
    };
    commitAuthoritativeGet(store, queryClient, key, sseMaterialized910);
    store.recordGroupSize("grp_plain", 660, 300);
    store.scheduleLayoutPut({
      client: runtime.client,
      fallbackLens: "topology",
      fallbackViewport: DEFAULT_VP,
      queryClient,
      stageSize: STAGE_SIZE,
    });

    putHandlers[2]!.reject(new Error("PUT #3 rejected"));
    await flushMicrotasks();
    expect(putBodies.length).toBe(4);
    expect(putBodies[3]!.nodes["task:unsaved"]?.x).toBe(910);
    expect(putBodies[3]!.groups.find((g) => g.id === "grp_plain")?.width).toBe(
      660,
    );
    putHandlers[3]!.resolve({
      ...putBodies[3]!,
      updatedAt: "2026-12-28T10:00:33Z",
    });
    await flushMicrotasks();

    // [R4-04] First move & resize of synthesized live zone (absent from layout.groups) MUST persist!
    store.recordGroupPos("pzone_synth", 116, 16);
    store.recordGroupSize("pzone_synth", 772, 224);
    store.reconcileWithRemoteSnapshot(
      queryClient.getQueryData<OpsCanvasSnapshotResponse>(key)!,
    );
    store.scheduleLayoutPut({
      client: runtime.client,
      fallbackLens: "topology",
      fallbackViewport: DEFAULT_VP,
      queryClient,
      stageSize: STAGE_SIZE,
    });
    await flushMicrotasks();
    expect(putBodies.length).toBe(5);
    const savedSynth = putBodies[4]!.groups.find((g) => g.id === "pzone_synth");
    expect(savedSynth?.x).toBe(116);
    expect(savedSynth?.width).toBe(772);
    putHandlers[4]!.resolve({
      ...putBodies[4]!,
      updatedAt: "2026-12-28T10:00:34Z",
    });
    await flushMicrotasks();

    // [R4-05] Per-(groupId, nodeId) versioned membership ops:
    // remove room:r1 (op1) -> PUT starts -> queue add task:t1 (op2) -> ACK op1 ->
    // server restores room:r1 + agent:a1 -> PUT #2 sends [room:r1, agent:a1, task:t1]!
    store.recordOrdinaryGroupMemberChange("grp_plain", "room:r1", "remove");
    store.scheduleLayoutPut({
      client: runtime.client,
      fallbackLens: "topology",
      fallbackViewport: DEFAULT_VP,
      queryClient,
      stageSize: STAGE_SIZE,
    });
    await flushMicrotasks();
    expect(putBodies.length).toBe(6);
    expect(
      putBodies[5]!.groups.find((g) => g.id === "grp_plain")?.nodeIds,
    ).not.toContain("room:r1");

    store.recordOrdinaryGroupMemberChange("grp_plain", "task:t1", "add");
    // Resolve PUT #6 (retires room:r1 removal ONLY!) BEFORE queueing PUT #7
    putHandlers[5]!.resolve({
      ...putBodies[5]!,
      updatedAt: "2026-12-28T10:00:35Z",
    });
    await flushMicrotasks();

    // Concurrent server restore of room:r1 + agent:a1
    const sseRestored: OpsCanvasSnapshotResponse = {
      ...queryClient.getQueryData<OpsCanvasSnapshotResponse>(key)!,
      layout: {
        ...queryClient.getQueryData<OpsCanvasSnapshotResponse>(key)!.layout,
        groups: queryClient
          .getQueryData<OpsCanvasSnapshotResponse>(key)!
          .layout.groups.map((g) =>
            g.id === "grp_plain"
              ? { ...g, nodeIds: ["room:r1", "agent:a1"] }
              : g,
          ),
      },
      revision: "rev-restored-members",
    };
    queryClient.setQueryData(key, sseRestored);
    store.scheduleLayoutPut({
      client: runtime.client,
      fallbackLens: "topology",
      fallbackViewport: DEFAULT_VP,
      queryClient,
      stageSize: STAGE_SIZE,
    });
    await flushMicrotasks();
    expect(putBodies.length).toBe(7);
    expect(
      putBodies[6]!.groups.find((g) => g.id === "grp_plain")?.nodeIds,
    ).toEqual(["room:r1", "agent:a1", "task:t1"]);
    putHandlers[6]!.resolve({
      ...putBodies[6]!,
      updatedAt: "2026-12-28T10:00:36Z",
    });
    await flushMicrotasks();

    // [R4-06] Query cache eviction (gcTime: 0 / removeQueries) while PUT #8 is in flight & PUT #9 queued
    store.recordNodePos("task:t1", 960, 80);
    store.scheduleLayoutPut({
      client: runtime.client,
      fallbackLens: "topology",
      fallbackViewport: DEFAULT_VP,
      queryClient,
      stageSize: STAGE_SIZE,
    });
    await flushMicrotasks();
    expect(putBodies.length).toBe(8);

    store.recordNodePos("task:t1", 980, 80);
    store.scheduleLayoutPut({
      client: runtime.client,
      fallbackLens: "topology",
      fallbackViewport: DEFAULT_VP,
      queryClient,
      stageSize: STAGE_SIZE,
    });
    // Evict query cache entry while PUT #8 is in flight
    queryClient.removeQueries({ exact: true, queryKey: key });
    expect(queryClient.getQueryData(key)).toBeUndefined();

    // Resolve PUT #8 -> PUT #9 MUST drain from retained lastConfirmedSnapshot!
    putHandlers[7]!.resolve({
      ...putBodies[7]!,
      updatedAt: "2026-12-28T10:00:37Z",
    });
    await flushMicrotasks();
    expect(putBodies.length).toBe(9);
    expect(putBodies[8]!.nodes["task:t1"]?.x).toBe(980);
    putHandlers[8]!.resolve({
      ...putBodies[8]!,
      updatedAt: "2026-12-28T10:00:38Z",
    });
    await flushMicrotasks();

    // [R4-19] Unrounded float zoom 0.254032 survives 4-decimal PUT ACK (0.254) with 0px anchor drift!
    const preciseSnap: OpsCanvasSnapshotResponse = {
      ...snap0,
      layout: {
        ...snap0.layout,
        viewport: { x: -100000, y: 0, zoom: 0.254032 },
      },
    };
    queryClient.setQueryData(key, preciseSnap);
    store.reconcileIncomingSnapshot(preciseSnap);
    store.recordViewport(
      { x: -100000, y: -64, zoom: 0.254032 },
      { x: -100000, y: 0, zoom: 0.254032 },
    );
    store.scheduleLayoutPut({
      client: runtime.client,
      fallbackLens: "topology",
      fallbackViewport: { x: -100000, y: -64, zoom: 0.254032 },
      queryClient,
      stageSize: STAGE_SIZE,
    });
    await flushMicrotasks();
    expect(putBodies.length).toBe(10);
    // API payload rounds zoom to 4 decimals (0.254)
    expect(putBodies[9]!.viewport?.zoom).toBe(0.254);
    putHandlers[9]!.resolve({
      ...putBodies[9]!,
      updatedAt: "2026-12-28T10:00:39Z",
    });
    await flushMicrotasks();
    const cachedAfterPrecisionAck =
      queryClient.getQueryData<OpsCanvasSnapshotResponse>(key)!;
    expect(cachedAfterPrecisionAck.layout.viewport?.zoom).toBe(0.254032);
    expect(cachedAfterPrecisionAck.layout.viewport?.y).toBe(-64);

    // [R4-13] Rotating 2,000 task IDs prunes obsolete nodeGen & releases lastPutContext on drain
    for (let i = 0; i < 2000; i += 1) {
      store.bumpNodeGen(`task:ephemeral-${i}`);
    }
    store.reconcileWithRemoteSnapshot(
      { ...cachedAfterPrecisionAck },
      { authoritativeFullSnapshot: true },
    );
    const internals = store as unknown as {
      lastPutContext: unknown;
      lastConfirmedSnapshotEntry: unknown;
      nodeGen: Map<string, number>;
    };
    expect(internals.lastPutContext).toBeNull();
    expect(internals.lastConfirmedSnapshotEntry).toBeNull();
    expect(internals.nodeGen.size).toBe(0);
  });

  it("[R4-07, R4-08, R4-09, R4-10, R4-12] enforces single per-member desired-state serializer across drag and inspector, atomic ordinary-group staging, and delta-only zone patching", async () => {
    const queryClient = new QueryClient();
    const runtime = createTestTeamHubRuntime();
    const key = opsCanvasSnapshotQueryKey(TENANT_ID);

    const baseSnap = makeBaseSnapshot();
    const snapWithBeta: OpsCanvasSnapshotResponse = {
      ...baseSnap,
      zones: [
        baseSnap.zones![0]!,
        {
          color: "#059669",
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
    queryClient.setQueryData(key, snapWithBeta);
    const store = getOpsCanvasTenantSyncStore(queryClient, TENANT_ID);
    store.reconcileIncomingSnapshot(snapWithBeta);

    const wireOps: string[] = [];
    const postHandlers: Array<{
      zoneId: string;
      resolve: (v: unknown) => void;
      reject: (e: Error) => void;
    }> = [];
    const deleteHandlers: Array<{
      zoneId: string;
      resolve: (v: unknown) => void;
      reject: (e: Error) => void;
    }> = [];
    const putBodies: OpsCanvasSnapshotResponse["layout"][] = [];

    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/ops-canvas/layout",
      ({ body }) => {
        const layout = body as OpsCanvasSnapshotResponse["layout"];
        putBodies.push(layout);
        wireOps.push(`PUT:${layout.nodes["room:r2"]?.y ?? "?"}`);
        return { ...layout, updatedAt: "2026-12-28T10:05:00Z" };
      },
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/members",
      ({ params }) => {
        const zoneId = String(params.zoneId);
        wireOps.push(`POST:${zoneId}`);
        return new Promise((resolve, reject) => {
          postHandlers.push({ reject, resolve, zoneId });
        });
      },
    );
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/members/{memberKind}/{memberId}",
      ({ params }) => {
        const zoneId = String(params.zoneId);
        wireOps.push(`DELETE:${zoneId}`);
        return new Promise((resolve, reject) => {
          deleteHandlers.push({ reject, resolve, zoneId });
        });
      },
    );

    // [R4-07] Beta -> Alpha (POST Alpha held) -> back to Beta:
    // MUST ONLY call POST:pzone_alpha -> DELETE:pzone_alpha -> PUT:500, NEVER DELETE:pzone_beta!
    const g1 = store.bumpNodeGen("room:r2");
    store.runZoneMembershipDrop({
      client: runtime.client,
      droppedPos: { x: 60, y: 220 },
      enteredZoneIds: ["pzone_alpha"],
      fallbackLens: "topology",
      fallbackViewport: DEFAULT_VP,
      leftZoneIds: ["pzone_beta"],
      member: { id: "r2", kind: "room" },
      nodeGen: g1,
      nodeId: "room:r2",
      queryClient,
      stageSize: STAGE_SIZE,
    });
    await flushMicrotasks();
    expect(wireOps).toEqual(["POST:pzone_alpha"]);

    // Drag back to Beta while POST Alpha is still held
    const g2 = store.bumpNodeGen("room:r2");
    store.runZoneMembershipDrop({
      client: runtime.client,
      droppedPos: { x: 60, y: 500 },
      enteredZoneIds: ["pzone_beta"],
      fallbackLens: "topology",
      fallbackViewport: DEFAULT_VP,
      leftZoneIds: ["pzone_alpha"],
      member: { id: "r2", kind: "room" },
      nodeGen: g2,
      nodeId: "room:r2",
      queryClient,
      stageSize: STAGE_SIZE,
    });

    // [R4-10] While POST Alpha is held, SSE renames Alpha, removes agent:a1, adds r3!
    queryClient.setQueryData<OpsCanvasSnapshotResponse>(key, (curr) =>
      curr
        ? {
            ...curr,
            zones: (curr.zones ?? []).map((z) =>
              z.zoneId === "pzone_alpha"
                ? {
                    ...z,
                    memberAgentIds: [],
                    memberRoomIds: ["r1", "r3", "r2"],
                    title: "Alpha SSE Renamed",
                  }
                : z,
            ),
          }
        : curr,
    );

    // Resolve POST Alpha with stale pre-SSE payload -> MUST preserve SSE rename & r3 & removed agent:a1!
    postHandlers[0]!.resolve({
      mountedRefCount: 1,
      revokedRefCount: 0,
      zone: {
        ...baseSnap.zones![0]!,
        memberAgentIds: ["a1"],
        memberRoomIds: ["r1", "r2"],
        title: "Alpha Zone",
      },
    });
    await flushMicrotasks();

    const midAlpha = queryClient
      .getQueryData<OpsCanvasSnapshotResponse>(key)!
      .zones?.find((z) => z.zoneId === "pzone_alpha");
    expect(midAlpha?.title).toBe("Alpha SSE Renamed");
    expect(midAlpha?.memberAgentIds).toEqual([]);
    expect(midAlpha?.memberRoomIds).toContain("r3");

    // Serializer MUST now issue ONLY DELETE:pzone_alpha (NEVER DELETE:pzone_beta!)
    expect(wireOps).toEqual(["POST:pzone_alpha", "DELETE:pzone_alpha"]);
    deleteHandlers[0]!.resolve({
      mountedRefCount: 0,
      revokedRefCount: 1,
      zone: { ...midAlpha!, memberRoomIds: ["r1", "r3"] },
    });
    await flushMicrotasks();
    expect(wireOps).toEqual([
      "POST:pzone_alpha",
      "DELETE:pzone_alpha",
      "PUT:500",
    ]);
    const finalBeta = queryClient
      .getQueryData<OpsCanvasSnapshotResponse>(key)!
      .zones?.find((z) => z.zoneId === "pzone_beta");
    expect(finalBeta?.memberRoomIds).toContain("r2");

    // [R4-08 & R4-09] Drop into overlapping Alpha + grp_plain -> repeated drag inside Alpha (200) ->
    // reject Alpha POST -> 0 PUTs with 200 AND grp_plain does NOT leak room:r2!
    const putsBeforeR08 = putBodies.length;
    let latestErrCode: string | null = null;
    const g3 = store.bumpNodeGen("room:r2");
    store.runZoneMembershipDrop({
      client: runtime.client,
      droppedPos: { x: 60, y: 220 },
      enteredZoneIds: ["pzone_alpha"],
      fallbackLens: "topology",
      fallbackViewport: DEFAULT_VP,
      leftZoneIds: [],
      member: { id: "r2", kind: "room" },
      nodeGen: g3,
      nodeId: "room:r2",
      onError: (e) => {
        latestErrCode = e.code;
      },
      ordinaryGroupOps: [
        { action: "add", groupId: "grp_plain", nodeId: "room:r2" },
      ],
      queryClient,
      stageSize: STAGE_SIZE,
    });
    await flushMicrotasks();
    expect(store.hasActiveMembershipTransitionForNode("room:r2")).toBe(true);
    // Repeated drag inside Alpha to Y=200 stays speculative (0 PUTs!)
    const g4 = store.bumpNodeGen("room:r2");
    store.updateSpeculativePlacement("room:r2", {
      nodeGen: g4,
      ordinaryGroupOps: [
        { action: "add", groupId: "grp_plain", nodeId: "room:r2" },
      ],
      x: 60,
      y: 200,
    });
    expect(putBodies.length).toBe(putsBeforeR08);
    // Reject POST Alpha -> discards Y=200 AND staged grp_plain membership!
    postHandlers[1]!.reject(new Error("409 rejected"));
    await flushMicrotasks();
    expect(latestErrCode).toBe("UNKNOWN");
    expect(putBodies.length).toBe(putsBeforeR08);
    // Move unrelated task:t1 -> PUT MUST NOT include room:r2 in grp_plain or Y=200!
    store.recordNodePos("task:t1", 880, 80);
    store.scheduleLayoutPut({
      client: runtime.client,
      fallbackLens: "topology",
      fallbackViewport: DEFAULT_VP,
      queryClient,
      stageSize: STAGE_SIZE,
    });
    await flushMicrotasks();
    expect(putBodies.length).toBe(putsBeforeR08 + 1);
    expect(putBodies[putBodies.length - 1]!.nodes["room:r2"]?.y).toBe(500);
    expect(
      putBodies[putBodies.length - 1]!.groups.find((g) => g.id === "grp_plain")
        ?.nodeIds,
    ).not.toContain("room:r2");

    // [R4-08 part 2] Enter Alpha (POST held) -> leave Alpha to Y=620 -> POST succeeds ->
    // inverse DELETE REJECTS -> error routed to latest owner AND 0 PUTs at Y=620!
    const putsBeforeInvFail = putBodies.length;
    let inverseDeleteErr: string | null = null;
    const g5 = store.bumpNodeGen("room:r2");
    store.runZoneMembershipDrop({
      client: runtime.client,
      droppedPos: { x: 60, y: 220 },
      enteredZoneIds: ["pzone_alpha"],
      fallbackLens: "topology",
      fallbackViewport: DEFAULT_VP,
      leftZoneIds: [],
      member: { id: "r2", kind: "room" },
      nodeGen: g5,
      nodeId: "room:r2",
      queryClient,
      stageSize: STAGE_SIZE,
    });
    await flushMicrotasks();
    const g6 = store.bumpNodeGen("room:r2");
    store.runZoneMembershipDrop({
      client: runtime.client,
      droppedPos: { x: 60, y: 620 },
      enteredZoneIds: [],
      fallbackLens: "topology",
      fallbackViewport: DEFAULT_VP,
      leftZoneIds: ["pzone_alpha"],
      member: { id: "r2", kind: "room" },
      nodeGen: g6,
      nodeId: "room:r2",
      onError: (e) => {
        inverseDeleteErr = e.code;
      },
      queryClient,
      stageSize: STAGE_SIZE,
    });
    postHandlers[2]!.resolve({
      mountedRefCount: 1,
      revokedRefCount: 0,
      zone: { ...midAlpha!, memberRoomIds: ["r1", "r3", "r2"] },
    });
    await flushMicrotasks();
    deleteHandlers[1]!.reject(new Error("DELETE failed"));
    await flushMicrotasks();
    expect(inverseDeleteErr).toBe("UNKNOWN");
    // [F09] Because POST Alpha succeeded and inverse DELETE failed, store
    // promotes the last confirmed consistent inside-Alpha placement (Y=220)
    // instead of leaving confirmed membership paired with outside Y=620/500!
    expect(putBodies.length).toBe(putsBeforeInvFail + 1);
    expect(putBodies[putBodies.length - 1]!.nodes["room:r2"]?.y).toBe(220);

    // [R4-12] Inspector add-member + drag leave share ONE serializer (NO concurrent POST + DELETE!)
    // First remove r2 from Alpha cleanly via Inspector
    const removePromise = store.enqueueInspectorZoneMemberMutation({
      client: runtime.client,
      desired: "absent",
      member: { id: "r2", kind: "room" },
      queryClient,
      zoneId: "pzone_alpha",
    });
    await flushMicrotasks();
    deleteHandlers[2]!.resolve({
      mountedRefCount: 0,
      revokedRefCount: 1,
      zone: { ...midAlpha!, memberRoomIds: ["r1", "r3"] },
    });
    await removePromise;

    const opsBeforeR12 = wireOps.length;
    const inspectorAddPromise = store.enqueueInspectorZoneMemberMutation({
      client: runtime.client,
      desired: "present",
      member: { id: "r2", kind: "room" },
      queryClient,
      zoneId: "pzone_alpha",
    });
    await flushMicrotasks();
    expect(wireOps.slice(opsBeforeR12)).toEqual(["POST:pzone_alpha"]);

    // While Inspector POST is still held, drag r2 outside Alpha to Y=580 -> MUST NOT start concurrent DELETE!
    const g7 = store.bumpNodeGen("room:r2");
    store.runZoneMembershipDrop({
      client: runtime.client,
      droppedPos: { x: 60, y: 580 },
      enteredZoneIds: [],
      fallbackLens: "topology",
      fallbackViewport: DEFAULT_VP,
      leftZoneIds: ["pzone_alpha"],
      member: { id: "r2", kind: "room" },
      nodeGen: g7,
      nodeId: "room:r2",
      queryClient,
      stageSize: STAGE_SIZE,
    });
    await flushMicrotasks();
    expect(wireOps.slice(opsBeforeR12)).toEqual(["POST:pzone_alpha"]);

    // Resolve Inspector POST -> serializer now issues DELETE sequentially, then PUT:580!
    postHandlers[3]!.resolve({
      mountedRefCount: 1,
      revokedRefCount: 0,
      zone: { ...midAlpha!, memberRoomIds: ["r1", "r3", "r2"] },
    });
    await flushMicrotasks();
    expect(wireOps.slice(opsBeforeR12)).toEqual([
      "POST:pzone_alpha",
      "DELETE:pzone_alpha",
    ]);
    deleteHandlers[3]!.resolve({
      mountedRefCount: 0,
      revokedRefCount: 1,
      zone: { ...midAlpha!, memberRoomIds: ["r1", "r3"] },
    });
    await inspectorAddPromise;
    await flushMicrotasks();
    expect(wireOps.slice(opsBeforeR12)).toEqual([
      "POST:pzone_alpha",
      "DELETE:pzone_alpha",
      "PUT:580",
    ]);
    const afterR12Alpha = queryClient
      .getQueryData<OpsCanvasSnapshotResponse>(key)!
      .zones?.find((z) => z.zoneId === "pzone_alpha");
    expect(afterR12Alpha?.memberRoomIds).not.toContain("r2");
  });

  it("[F01, F02, F03, F05, F06, F07, F14] closes multi-revision echo reversions, untouched dims/viewport, ordinary-group echo overrides, late zone ACK resurrection, gcTime:0 eviction merge, pre-PUT#2 resync, missing-cache/deleted-dest convergence, and distinct remote zoom", async () => {
    const queryClient = new QueryClient();
    const runtime = createTestTeamHubRuntime();
    const key = opsCanvasSnapshotQueryKey(TENANT_ID);

    // Start with undefined viewport (local auto-fit) so F01 first remote viewport is tested
    const baseSnap = makeBaseSnapshot();
    const snapNoVp: OpsCanvasSnapshotResponse = {
      ...baseSnap,
      layout: {
        ...baseSnap.layout,
        viewport: undefined,
      },
      zones: [
        baseSnap.zones![0]!,
        {
          color: "#059669",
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
    queryClient.setQueryData(key, snapNoVp);
    const store = getOpsCanvasTenantSyncStore(queryClient, TENANT_ID);

    let getCount = 0;
    let currentServerSnap = snapNoVp;
    const putBodies: OpsCanvasSnapshotResponse["layout"][] = [];
    const putResolvers: Array<
      (l: OpsCanvasSnapshotResponse["layout"]) => void
    > = [];
    const postHandlers: Array<{
      zoneId: string;
      resolve: (v: unknown) => void;
    }> = [];
    const deleteHandlers: Array<{
      zoneId: string;
      resolve: (v: unknown) => void;
    }> = [];

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () => {
        getCount += 1;
        return currentServerSnap;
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
      ({ params }) =>
        new Promise((resolve) => {
          postHandlers.push({ resolve, zoneId: String(params.zoneId) });
        }),
    );
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/members/{memberKind}/{memberId}",
      ({ params }) =>
        new Promise((resolve) => {
          deleteHandlers.push({ resolve, zoneId: String(params.zoneId) });
        }),
    );

    // [F01] Hold PUT 900, queue group resize 464, receive rev=2 (900) -> rev=3 (800, height=240, viewport=(123,87,1.25)) BEFORE ACK!
    store.recordNodePos("task:t1", 900, 80);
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

    // Queue resize while PUT #1 is in flight
    store.recordGroupSize("grp_plain", 464, 300);
    store.scheduleLayoutPut({
      client: runtime.client,
      fallbackLens: "topology",
      fallbackViewport: DEFAULT_VP,
      queryClient,
      stageSize: STAGE_SIZE,
    });

    // rev=2 echoes 900; rev=3 reverts task:t1 back to 800 (matching pre-edit base!), updates height=240 & first remote viewport!
    const rev2: OpsCanvasSnapshotResponse = {
      ...snapNoVp,
      layout: {
        ...snapNoVp.layout,
        nodes: {
          ...snapNoVp.layout.nodes,
          "task:t1": { height: 144, width: 300, x: 900, y: 80 },
        },
      },
      revision: "rev-f01-2",
    };
    commitAuthoritativeGet(store, queryClient, key, rev2);
    const rev3: OpsCanvasSnapshotResponse = {
      ...snapNoVp,
      layout: {
        ...snapNoVp.layout,
        nodes: {
          ...snapNoVp.layout.nodes,
          "task:t1": { height: 240, width: 300, x: 800, y: 80 },
        },
        viewport: { x: 123, y: 87, zoom: 1.25 },
      },
      revision: "rev-f01-3",
    };
    commitAuthoritativeGet(store, queryClient, key, rev3);

    // ACK PUT #1 -> PUT #2 MUST preserve remote 800, height=240, and viewport=(123,87,1.25)!
    putResolvers[0]!({ ...putBodies[0]!, updatedAt: "2026-12-28T11:00:01Z" });
    await flushMicrotasks();
    expect(putBodies.length).toBe(2);
    expect(putBodies[1]!.nodes["task:t1"]?.x).toBe(800);
    expect(putBodies[1]!.nodes["task:t1"]?.height).toBe(240);
    expect(putBodies[1]!.viewport).toEqual({ x: 123, y: 87, zoom: 1.25 });
    expect(putBodies[1]!.groups.find((g) => g.id === "grp_plain")?.width).toBe(
      464,
    );
    putResolvers[1]!({ ...putBodies[1]!, updatedAt: "2026-12-28T11:00:02Z" });
    await flushMicrotasks();

    // [F02] Remove room:r1 -> echo absent -> remote restore [room:r1, agent:a1] BEFORE HTTP ACK -> ACK preserves [room:r1, agent:a1]!
    store.recordOrdinaryGroupMemberChange("grp_plain", "room:r1", "remove");
    store.scheduleLayoutPut({
      client: runtime.client,
      fallbackLens: "topology",
      fallbackViewport: { x: 123, y: 87, zoom: 1.25 },
      queryClient,
      stageSize: STAGE_SIZE,
    });
    await flushMicrotasks();
    expect(putBodies.length).toBe(3);

    const f02Echo: OpsCanvasSnapshotResponse = {
      ...queryClient.getQueryData<OpsCanvasSnapshotResponse>(key)!,
      layout: {
        ...queryClient.getQueryData<OpsCanvasSnapshotResponse>(key)!.layout,
        groups: queryClient
          .getQueryData<OpsCanvasSnapshotResponse>(key)!
          .layout.groups.map((g) =>
            g.id === "grp_plain" ? { ...g, nodeIds: [] } : g,
          ),
      },
      revision: "rev-f02-echo",
    };
    commitAuthoritativeGet(store, queryClient, key, f02Echo);
    const f02Restore: OpsCanvasSnapshotResponse = {
      ...f02Echo,
      layout: {
        ...f02Echo.layout,
        groups: f02Echo.layout.groups.map((g) =>
          g.id === "grp_plain" ? { ...g, nodeIds: ["room:r1", "agent:a1"] } : g,
        ),
      },
      revision: "rev-f02-restore",
    };
    commitAuthoritativeGet(store, queryClient, key, f02Restore);

    putResolvers[2]!({ ...putBodies[2]!, updatedAt: "2026-12-28T11:00:03Z" });
    await flushMicrotasks();
    expect(
      queryClient
        .getQueryData<OpsCanvasSnapshotResponse>(key)!
        .layout.groups.find((g) => g.id === "grp_plain")?.nodeIds,
    ).toEqual(["room:r1", "agent:a1"]);

    // [F05] Hold PUT 900, receive remote 910/580, queue fresh edit 950 (base 910), evict query (gcTime: 0), then ACK 900 -> PUT #2 sends 950/580!
    store.recordNodePos("task:t1", 900, 80);
    store.scheduleLayoutPut({
      client: runtime.client,
      fallbackLens: "topology",
      fallbackViewport: { x: 123, y: 87, zoom: 1.25 },
      queryClient,
      stageSize: STAGE_SIZE,
    });
    await flushMicrotasks();
    expect(putBodies.length).toBe(4);

    const f05Remote580: OpsCanvasSnapshotResponse = {
      ...queryClient.getQueryData<OpsCanvasSnapshotResponse>(key)!,
      layout: {
        ...queryClient.getQueryData<OpsCanvasSnapshotResponse>(key)!.layout,
        groups: queryClient
          .getQueryData<OpsCanvasSnapshotResponse>(key)!
          .layout.groups.map((g) =>
            g.id === "grp_plain" ? { ...g, width: 580 } : g,
          ),
        nodes: {
          ...queryClient.getQueryData<OpsCanvasSnapshotResponse>(key)!.layout
            .nodes,
          "task:t1": { height: 240, width: 300, x: 910, y: 80 },
        },
      },
      revision: "rev-f05-580",
    };
    commitAuthoritativeGet(store, queryClient, key, f05Remote580);
    store.recordNodePos("task:t1", 950, 80);
    store.scheduleLayoutPut({
      client: runtime.client,
      fallbackLens: "topology",
      fallbackViewport: { x: 123, y: 87, zoom: 1.25 },
      queryClient,
      stageSize: STAGE_SIZE,
    });
    queryClient.removeQueries({ exact: true, queryKey: key });

    putResolvers[3]!({ ...putBodies[3]!, updatedAt: "2026-12-28T11:00:04Z" });
    await flushMicrotasks();
    expect(putBodies.length).toBe(5);
    expect(putBodies[4]!.nodes["task:t1"]?.x).toBe(950);
    expect(putBodies[4]!.groups.find((g) => g.id === "grp_plain")?.width).toBe(
      580,
    );
    putResolvers[4]!({ ...putBodies[4]!, updatedAt: "2026-12-28T11:00:05Z" });
    await flushMicrotasks();

    // [F06] Rehydrate cache, start PUT 960, queue 970, remote updates width=640 on server,
    // mark pendingResync -> ACK PUT 960 MUST run resync GET BEFORE PUT 970 so PUT 970 sends 970/640!
    queryClient.setQueryData(key, f05Remote580);
    recordQuerySnapshotTokenProvenance(queryClient, TENANT_ID, f05Remote580, {
      kind: "tokenless",
    });
    currentServerSnap = {
      ...f05Remote580,
      layout: {
        ...f05Remote580.layout,
        groups: f05Remote580.layout.groups.map((g) =>
          g.id === "grp_plain" ? { ...g, width: 640 } : g,
        ),
        nodes: {
          ...f05Remote580.layout.nodes,
          "task:t1": { height: 240, width: 300, x: 960, y: 80 },
        },
      },
      revision: "rev-f06-640",
    };
    const getsBeforeF06 = getCount;
    store.recordNodePos("task:t1", 960, 80);
    store.scheduleLayoutPut({
      client: runtime.client,
      fallbackLens: "topology",
      fallbackViewport: { x: 123, y: 87, zoom: 1.25 },
      queryClient,
      stageSize: STAGE_SIZE,
    });
    await flushMicrotasks();
    expect(putBodies.length).toBe(6);
    expect(putBodies[5]!.nodes["task:t1"]?.x).toBe(960);
    store.recordNodePos("task:t1", 970, 80);
    store.scheduleLayoutPut({
      client: runtime.client,
      fallbackLens: "topology",
      fallbackViewport: { x: 123, y: 87, zoom: 1.25 },
      queryClient,
      stageSize: STAGE_SIZE,
    });
    store.markPendingResync();

    putResolvers[5]!({ ...putBodies[5]!, updatedAt: "2026-12-28T11:00:06Z" });
    await flushMicrotasks();
    expect(getCount).toBe(getsBeforeF06 + 1);
    expect(putBodies.length).toBe(7);
    expect(putBodies[6]!.nodes["task:t1"]?.x).toBe(970);
    expect(putBodies[6]!.groups.find((g) => g.id === "grp_plain")?.width).toBe(
      640,
    );
    putResolvers[6]!({ ...putBodies[6]!, updatedAt: "2026-12-28T11:00:07Z" });
    await flushMicrotasks();

    // [F03] Late zone POST ACK after rev 2 [r1, r2] -> rev 3 [r1] + title rename MUST NOT re-add r2!
    const f03Gen = store.bumpNodeGen("room:r2");
    store.runZoneMembershipDrop({
      client: runtime.client,
      droppedPos: { x: 60, y: 220 },
      enteredZoneIds: ["pzone_alpha"],
      fallbackLens: "topology",
      fallbackViewport: { x: 123, y: 87, zoom: 1.25 },
      leftZoneIds: [],
      member: { id: "r2", kind: "room" },
      nodeGen: f03Gen,
      nodeId: "room:r2",
      queryClient,
      stageSize: STAGE_SIZE,
    });
    await flushMicrotasks();
    expect(postHandlers.length).toBe(1);
    queryClient.setQueryData<OpsCanvasSnapshotResponse>(key, (curr) =>
      curr
        ? {
            ...curr,
            revision: "rev-f03-2",
            zones: (curr.zones ?? []).map((z) =>
              z.zoneId === "pzone_alpha"
                ? { ...z, memberRoomIds: ["r1", "r2"] }
                : z,
            ),
          }
        : curr,
    );
    queryClient.setQueryData<OpsCanvasSnapshotResponse>(key, (curr) =>
      curr
        ? {
            ...curr,
            revision: "rev-f03-3",
            zones: (curr.zones ?? []).map((z) =>
              z.zoneId === "pzone_alpha"
                ? { ...z, memberRoomIds: ["r1"], title: "Alpha Rev 3" }
                : z,
            ),
          }
        : curr,
    );
    postHandlers[0]!.resolve({
      mountedRefCount: 1,
      revokedRefCount: 0,
      zone: { ...baseSnap.zones![0]!, memberRoomIds: ["r1", "r2"] },
    });
    await flushMicrotasks();
    const f03Alpha = queryClient
      .getQueryData<OpsCanvasSnapshotResponse>(key)!
      .zones?.find((z) => z.zoneId === "pzone_alpha");
    expect(f03Alpha?.title).toBe("Alpha Rev 3");
    expect(f03Alpha?.memberRoomIds).toEqual(["r1"]);

    // [F07 part 1 & R6-04] Beta -> Alpha -> Beta with query eviction before POST
    // resolves MUST suspend destructive DELETE Alpha while evicted, and converge
    // cleanly once remount rehydrates a fresh live snapshot!
    const putsBeforeEvictTest = putBodies.length;
    const f07Gen1 = store.bumpNodeGen("room:r2");
    store.runZoneMembershipDrop({
      client: runtime.client,
      droppedPos: { x: 60, y: 220 },
      enteredZoneIds: ["pzone_alpha"],
      fallbackLens: "topology",
      fallbackViewport: { x: 123, y: 87, zoom: 1.25 },
      leftZoneIds: ["pzone_beta"],
      member: { id: "r2", kind: "room" },
      nodeGen: f07Gen1,
      nodeId: "room:r2",
      queryClient,
      stageSize: STAGE_SIZE,
    });
    await flushMicrotasks();
    const f07Gen2 = store.bumpNodeGen("room:r2");
    store.runZoneMembershipDrop({
      client: runtime.client,
      droppedPos: { x: 60, y: 500 },
      enteredZoneIds: ["pzone_beta"],
      fallbackLens: "topology",
      fallbackViewport: { x: 123, y: 87, zoom: 1.25 },
      leftZoneIds: ["pzone_alpha"],
      member: { id: "r2", kind: "room" },
      nodeGen: f07Gen2,
      nodeId: "room:r2",
      queryClient,
      stageSize: STAGE_SIZE,
    });
    queryClient.removeQueries({ exact: true, queryKey: key });
    postHandlers[1]!.resolve({
      mountedRefCount: 1,
      revokedRefCount: 0,
      zone: { ...f03Alpha!, memberRoomIds: ["r1", "r2"] },
    });
    await flushMicrotasks();
    // Zero destructive DELETE or placement PUT while evicted!
    expect(deleteHandlers.length).toBe(0);
    expect(putBodies.length).toBe(putsBeforeEvictTest);
    // Remount rehydrates via authoritative GET showing r2 in Alpha and Beta -> NOW converges!
    commitAuthoritativeGet(store, queryClient, key, {
      ...currentServerSnap,
      revision: "rev-f07-rehydrate",
      zones: (currentServerSnap.zones ?? []).map((z) =>
        z.zoneId === "pzone_alpha" ? { ...z, memberRoomIds: ["r1", "r2"] } : z,
      ),
    });
    await flushMicrotasks();
    expect(deleteHandlers.map((d) => d.zoneId)).toEqual(["pzone_alpha"]);
    deleteHandlers[0]!.resolve({
      mountedRefCount: 0,
      revokedRefCount: 1,
      zone: { ...f03Alpha!, memberRoomIds: ["r1"] },
    });
    await flushMicrotasks();
    expect(putBodies.length).toBe(putsBeforeEvictTest + 1);
    expect(putBodies[putBodies.length - 1]!.nodes["room:r2"]?.y).toBe(500);
    putResolvers[putResolvers.length - 1]!({
      ...putBodies[putBodies.length - 1]!,
      updatedAt: "2026-12-28T11:00:08Z",
    });
    await flushMicrotasks();

    // [F07 part 2] Beta -> Alpha where SSE deletes Alpha while POST is in flight -> NEVER calls DELETE Beta or PUT Y=220!
    queryClient.setQueryData(key, currentServerSnap);
    const deletesBeforeDestDrop = deleteHandlers.length;
    const putsBeforeDestDrop = putBodies.length;
    const f07Gen3 = store.bumpNodeGen("room:r2");
    store.runZoneMembershipDrop({
      client: runtime.client,
      droppedPos: { x: 60, y: 220 },
      enteredZoneIds: ["pzone_alpha"],
      fallbackLens: "topology",
      fallbackViewport: { x: 123, y: 87, zoom: 1.25 },
      leftZoneIds: ["pzone_beta"],
      member: { id: "r2", kind: "room" },
      nodeGen: f07Gen3,
      nodeId: "room:r2",
      queryClient,
      stageSize: STAGE_SIZE,
    });
    await flushMicrotasks();
    queryClient.setQueryData<OpsCanvasSnapshotResponse>(key, (curr) =>
      curr
        ? {
            ...curr,
            zones: (curr.zones ?? []).filter((z) => z.zoneId !== "pzone_alpha"),
          }
        : curr,
    );
    postHandlers[2]!.resolve({
      mountedRefCount: 1,
      revokedRefCount: 0,
      zone: { ...f03Alpha!, memberRoomIds: ["r1", "r2"] },
    });
    await flushMicrotasks();
    expect(deleteHandlers.length).toBe(deletesBeforeDestDrop);
    expect(putBodies.length).toBe(putsBeforeDestDrop);

    // [F14] Distinct remote zoom 0.253955 (vs local serialized 0.254 from 0.254032) MUST adopt 0.253955!
    const snapPrecise: OpsCanvasSnapshotResponse = {
      ...currentServerSnap,
      layout: {
        ...currentServerSnap.layout,
        viewport: { x: -100000, y: 0, zoom: 0.254032 },
      },
    };
    queryClient.setQueryData(key, snapPrecise);
    store.recordViewport(
      { x: -100000, y: -64, zoom: 0.254032 },
      { x: -100000, y: 0, zoom: 0.254032 },
    );
    store.scheduleLayoutPut({
      client: runtime.client,
      fallbackLens: "topology",
      fallbackViewport: { x: -100000, y: -64, zoom: 0.254032 },
      queryClient,
      stageSize: STAGE_SIZE,
    });
    await flushMicrotasks();
    putResolvers[putResolvers.length - 1]!({
      ...putBodies[putBodies.length - 1]!,
      updatedAt: "2026-12-28T11:00:09Z",
    });
    await flushMicrotasks();
    expect(
      queryClient.getQueryData<OpsCanvasSnapshotResponse>(key)!.layout.viewport
        ?.zoom,
    ).toBe(0.254032);

    const distinctRemoteZoom: OpsCanvasSnapshotResponse = {
      ...snapPrecise,
      layout: {
        ...snapPrecise.layout,
        viewport: { x: -100000, y: -64, zoom: 0.253955 },
      },
      revision: "rev-f14-remote-zoom",
    };
    const reconciledRemote =
      store.reconcileIncomingSnapshot(distinctRemoteZoom);
    expect(reconciledRemote.layout.viewport?.zoom).toBe(0.253955);
  });

  it("[R6-01, R6-02, R6-03, R6-04, R6-05, R6-08] preserves remote ABSENT transitions, creation-echo-then-remote-delete, failed resync safety, evicted one-way suspension, destination divergence guard, and pre-ACK viewport precision", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const runtime = createTestTeamHubRuntime();
    const tenantId = "tenant_r7";
    const key = opsCanvasSnapshotQueryKey(tenantId);

    const putBodies: OpsCanvasSnapshotResponse["layout"][] = [];
    const putResolvers: Array<
      (layout: OpsCanvasSnapshotResponse["layout"]) => void
    > = [];
    const getHandlers: Array<{
      resolve: (snap: OpsCanvasSnapshotResponse) => void;
      reject: (err: unknown) => void;
    }> = [];
    const postHandlers: Array<{
      zoneId: string;
      resolve: (res: unknown) => void;
    }> = [];
    const deleteHandlers: Array<{
      zoneId: string;
      resolve: (res: unknown) => void;
    }> = [];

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
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () =>
        new Promise((resolve, reject) => {
          getHandlers.push({ reject, resolve });
        }),
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/members",
      ({ params }) =>
        new Promise((resolve) => {
          postHandlers.push({
            resolve,
            zoneId: String(params.zoneId),
          });
        }),
    );
    runtime.server.on(
      "DELETE",
      "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/members/{memberKind}/{memberId}",
      ({ params }) =>
        new Promise((resolve) => {
          deleteHandlers.push({
            resolve,
            zoneId: String(params.zoneId),
          });
        }),
    );

    const baseSnap: OpsCanvasSnapshotResponse = {
      ...makeBaseSnapshot(),
      layout: {
        groups: [
          {
            color: "#3b82f6",
            height: 280,
            id: "grp_plain",
            label: "Plain Group",
            nodeIds: ["room:r1"],
            width: 440,
            x: 40,
            y: 40,
          },
        ],
        nodes: {
          "room:r1": { height: 144, width: 300, x: 40, y: 40 },
          "room:r2": { height: 144, width: 300, x: 40, y: 500 },
          "task:t1": { height: 144, width: 300, x: 800, y: 80 },
        },
        updatedAt: "2026-12-28T13:00:00Z",
        version: 1,
        viewMode: "topology",
        viewport: { x: 0, y: 0, zoom: 1 },
      },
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

    const store = getOpsCanvasTenantSyncStore(queryClient, tenantId);
    const unsub = store.subscribe(() => {});
    const ctx = {
      client: runtime.client,
      fallbackLens: "topology" as const,
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      queryClient,
      stageSize: STAGE_SIZE,
    };

    commitAuthoritativeGet(store, queryClient, key, baseSnap);
    await flushMicrotasks();

    // [R6-01] PUT 900 -> rev 2 echoes 900 -> rev 3 removes task:t1 saved geometry
    // (ABSENT) while keeping live node -> queue group resize -> PUT 900 ACKs ->
    // PUT #2 MUST preserve ABSENT (auto-placement, NOT restoring X=900)!
    store.recordNodePos("task:t1", 900, 80);
    store.scheduleLayoutPut(ctx);
    await flushMicrotasks();
    expect(putBodies.length).toBe(1);
    expect(putBodies[0]!.nodes["task:t1"]?.x).toBe(900);

    // Queue resize on grp_plain
    store.recordGroupSize("grp_plain", 540, 280);
    store.scheduleLayoutPut(ctx);

    // rev 2 echoes task:t1 at 900 (authoritative server revision)
    const currBeforeR601Echo =
      queryClient.getQueryData<OpsCanvasSnapshotResponse>(key)!;
    commitAuthoritativeGet(store, queryClient, key, {
      ...currBeforeR601Echo,
      layout: {
        ...currBeforeR601Echo.layout,
        nodes: {
          ...currBeforeR601Echo.layout.nodes,
          "task:t1": { height: 144, width: 300, x: 900, y: 80 },
        },
      },
      revision: "rev-r601-2",
    });
    // rev 3 clears task:t1 saved geometry while keeping live task:t1 node
    const currBeforeR601Absent =
      queryClient.getQueryData<OpsCanvasSnapshotResponse>(key)!;
    const nextNodesR601 = { ...currBeforeR601Absent.layout.nodes };
    delete nextNodesR601["task:t1"];
    commitAuthoritativeGet(store, queryClient, key, {
      ...currBeforeR601Absent,
      layout: { ...currBeforeR601Absent.layout, nodes: nextNodesR601 },
      revision: "rev-r601-3",
    });

    // Resolve PUT #1 (carrying X=900)
    putResolvers[0]!({ ...putBodies[0]!, updatedAt: "2026-12-28T13:00:01Z" });
    await flushMicrotasks();
    expect(putBodies.length).toBe(2);
    // Cache after PUT #1 ACK must keep task:t1 absent (NOT 900), and PUT #2 must
    // use auto-placement (NOT 900) while applying grp_plain width=540!
    expect(putBodies[1]!.nodes["task:t1"]?.x).not.toBe(900);
    expect(putBodies[1]!.groups.find((g) => g.id === "grp_plain")?.width).toBe(
      540,
    );
    putResolvers[1]!({ ...putBodies[1]!, updatedAt: "2026-12-28T13:00:02Z" });
    await flushMicrotasks();

    // [R6-02] Create ordinary group -> queue another edit -> rev 2 echoes group ->
    // rev 3 remotely deletes group -> late creation ACK MUST NOT reinsert group into PUT #2!
    const createdGroup = {
      color: "#6366f1",
      height: 220,
      id: "grp_created_r602",
      label: "Temp Group",
      nodeIds: [],
      width: 360,
      x: 420,
      y: 360,
    };
    store.recordGroupCreate(createdGroup);
    store.scheduleLayoutPut(ctx);
    await flushMicrotasks();
    expect(putBodies.length).toBe(3);
    expect(putBodies[2]!.groups.some((g) => g.id === "grp_created_r602")).toBe(
      true,
    );

    // Queue another edit while creation PUT is in flight
    store.recordNodePos("task:t1", 920, 80);
    store.scheduleLayoutPut(ctx);

    // rev 2 echoes creation (authoritative server snapshot)
    const currBeforeR602Echo =
      queryClient.getQueryData<OpsCanvasSnapshotResponse>(key)!;
    commitAuthoritativeGet(store, queryClient, key, {
      ...currBeforeR602Echo,
      layout: {
        ...currBeforeR602Echo.layout,
        groups: [...currBeforeR602Echo.layout.groups, createdGroup],
      },
      revision: "rev-r602-2",
    });
    // rev 3 remotely deletes grp_created_r602 (authoritative server snapshot)
    const currBeforeR602Del =
      queryClient.getQueryData<OpsCanvasSnapshotResponse>(key)!;
    commitAuthoritativeGet(store, queryClient, key, {
      ...currBeforeR602Del,
      layout: {
        ...currBeforeR602Del.layout,
        groups: currBeforeR602Del.layout.groups.filter(
          (g) => g.id !== "grp_created_r602",
        ),
      },
      revision: "rev-r602-3",
    });
    // Late creation PUT ACK resolves
    putResolvers[2]!({ ...putBodies[2]!, updatedAt: "2026-12-28T13:00:03Z" });
    await flushMicrotasks();
    expect(putBodies.length).toBe(4);
    expect(putBodies[3]!.groups.some((g) => g.id === "grp_created_r602")).toBe(
      false,
    );
    expect(putBodies[3]!.nodes["task:t1"]?.x).toBe(920);
    putResolvers[3]!({ ...putBodies[3]!, updatedAt: "2026-12-28T13:00:04Z" });
    await flushMicrotasks();

    // [R6-03] Failed stream.resync refresh MUST preserve queued edit (950) without
    // sending stale PUT (950/540), then cleanly drain onto fresh snapshot (950/580)!
    store.recordNodePos("task:t1", 930, 80);
    store.scheduleLayoutPut(ctx);
    await flushMicrotasks();
    expect(putBodies.length).toBe(5);
    store.markPendingResync();
    store.recordNodePos("task:t1", 950, 80);
    store.scheduleLayoutPut(ctx);
    putResolvers[4]!({ ...putBodies[4]!, updatedAt: "2026-12-28T13:00:05Z" });
    await flushMicrotasks();
    expect(getHandlers.length).toBe(1);
    expect(store.isQueueBusy()).toBe(true);
    expect(putBodies.length).toBe(5);
    // Reject resync GET -> MUST NOT fire stale PUT!
    getHandlers[0]!.reject(new Error("resync failed"));
    await flushMicrotasks();
    expect(putBodies.length).toBe(5);
    expect(store.hasPendingPut()).toBe(true);
    // Calling resumePendingPutIfNeeded while blocked by failed resync is a no-op
    store.resumePendingPutIfNeeded(ctx);
    await flushMicrotasks();
    expect(putBodies.length).toBe(5);
    // Fresh authoritative GET with remote grp_plain width=580 arrives -> drains PUT (950/580)!
    const curForR603 =
      queryClient.getQueryData<OpsCanvasSnapshotResponse>(key)!;
    commitAuthoritativeGet(store, queryClient, key, {
      ...curForR603,
      layout: {
        ...curForR603.layout,
        groups: curForR603.layout.groups.map((g) =>
          g.id === "grp_plain" ? { ...g, width: 580 } : g,
        ),
      },
      revision: "rev-r603-fresh",
    });
    await flushMicrotasks();
    expect(putBodies.length).toBe(6);
    expect(putBodies[5]!.nodes["task:t1"]?.x).toBe(950);
    expect(putBodies[5]!.groups.find((g) => g.id === "grp_plain")?.width).toBe(
      580,
    );
    putResolvers[5]!({ ...putBodies[5]!, updatedAt: "2026-12-28T13:00:06Z" });
    await flushMicrotasks();

    // [R6-04] One-way Beta -> Alpha under gcTime: 0 cache eviction MUST NOT fire
    // DELETE Beta or PUT Y=220 while evicted; resumes cleanly on remount rehydration!
    const snapBeforeR604 =
      queryClient.getQueryData<OpsCanvasSnapshotResponse>(key)!;
    const genR604 = store.bumpNodeGen("room:r2");
    store.runZoneMembershipDrop({
      client: runtime.client,
      droppedPos: { x: 60, y: 220 },
      enteredZoneIds: ["pzone_alpha"],
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      leftZoneIds: ["pzone_beta"],
      member: { id: "r2", kind: "room" },
      nodeGen: genR604,
      nodeId: "room:r2",
      queryClient,
      stageSize: STAGE_SIZE,
    });
    await flushMicrotasks();
    expect(postHandlers.length).toBe(1);
    queryClient.removeQueries({ exact: true, queryKey: key });
    postHandlers[0]!.resolve({
      mountedRefCount: 1,
      revokedRefCount: 0,
      zone: { ...snapBeforeR604.zones![0]!, memberRoomIds: ["r1", "r2"] },
    });
    await flushMicrotasks();
    expect(deleteHandlers.length).toBe(0);
    expect(putBodies.length).toBe(6);
    // Remount delivers fresh authoritative GET confirming r2 in Alpha & Beta -> NOW fires DELETE Beta & PUT Y=220!
    commitAuthoritativeGet(store, queryClient, key, {
      ...snapBeforeR604,
      revision: "rev-r604-rehydrate",
      zones: (snapBeforeR604.zones ?? []).map((z) =>
        z.zoneId === "pzone_alpha" ? { ...z, memberRoomIds: ["r1", "r2"] } : z,
      ),
    });
    await flushMicrotasks();
    expect(deleteHandlers.map((d) => d.zoneId)).toEqual(["pzone_beta"]);
    deleteHandlers[0]!.resolve({
      mountedRefCount: 0,
      revokedRefCount: 1,
      zone: { ...snapBeforeR604.zones![1]!, memberRoomIds: [] },
    });
    await flushMicrotasks();
    expect(putBodies.length).toBe(7);
    expect(putBodies[6]!.nodes["room:r2"]?.y).toBe(220);
    putResolvers[6]!({ ...putBodies[6]!, updatedAt: "2026-12-28T13:00:07Z" });
    await flushMicrotasks();

    // [R6-05] Destination membership divergence during Beta -> Alpha:
    // rev 2 confirms r2 in Alpha, rev 3 remotely removes r2 from active Alpha ->
    // late POST Alpha skips re-adding r2 AND MUST NOT send DELETE Beta!
    queryClient.setQueryData(key, snapBeforeR604);
    await flushMicrotasks();
    const deletesBeforeR605 = deleteHandlers.length;
    const putsBeforeR605 = putBodies.length;
    const genR605 = store.bumpNodeGen("room:r2");
    store.runZoneMembershipDrop({
      client: runtime.client,
      droppedPos: { x: 60, y: 220 },
      enteredZoneIds: ["pzone_alpha"],
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      leftZoneIds: ["pzone_beta"],
      member: { id: "r2", kind: "room" },
      nodeGen: genR605,
      nodeId: "room:r2",
      queryClient,
      stageSize: STAGE_SIZE,
    });
    await flushMicrotasks();
    expect(postHandlers.length).toBe(2);
    // rev 2 echoes r2 in Alpha
    queryClient.setQueryData<OpsCanvasSnapshotResponse>(key, (curr) =>
      curr
        ? {
            ...curr,
            revision: "rev-r605-2",
            zones: (curr.zones ?? []).map((z) =>
              z.zoneId === "pzone_alpha"
                ? { ...z, memberRoomIds: ["r1", "r2"] }
                : z,
            ),
          }
        : curr,
    );
    // rev 3 remotely removes r2 while Alpha stays active
    queryClient.setQueryData<OpsCanvasSnapshotResponse>(key, (curr) =>
      curr
        ? {
            ...curr,
            revision: "rev-r605-3",
            zones: (curr.zones ?? []).map((z) =>
              z.zoneId === "pzone_alpha" ? { ...z, memberRoomIds: ["r1"] } : z,
            ),
          }
        : curr,
    );
    postHandlers[1]!.resolve({
      mountedRefCount: 1,
      revokedRefCount: 0,
      zone: { ...snapBeforeR604.zones![0]!, memberRoomIds: ["r1", "r2"] },
    });
    await flushMicrotasks();
    expect(deleteHandlers.length).toBe(deletesBeforeR605);
    expect(putBodies.length).toBe(putsBeforeR605);
    const afterR605Zones =
      queryClient.getQueryData<OpsCanvasSnapshotResponse>(key)!.zones ?? [];
    expect(
      afterR605Zones.find((z) => z.zoneId === "pzone_beta")?.memberRoomIds,
    ).toEqual(["r2"]);

    // [R6-08] Pre-ACK echo (0.254) followed by genuine remote precision (0.253955)
    // BEFORE PUT ACK -> MUST adopt 0.253955 (never restoring 0.254032 on ACK)!
    const curForR608 =
      queryClient.getQueryData<OpsCanvasSnapshotResponse>(key)!;
    queryClient.setQueryData<OpsCanvasSnapshotResponse>(key, {
      ...curForR608,
      layout: {
        ...curForR608.layout,
        viewport: { x: 395225, y: 0, zoom: 0.254032 },
      },
      revision: "rev-r608-init",
    });
    store.recordViewport(
      { x: 395225, y: -40, zoom: 0.254032 },
      { x: 395225, y: 0, zoom: 0.254032 },
    );
    store.scheduleLayoutPut({
      ...ctx,
      fallbackViewport: { x: 395225, y: -40, zoom: 0.254032 },
    });
    await flushMicrotasks();
    const vpPutIdx = putBodies.length - 1;
    expect(putBodies[vpPutIdx]!.viewport?.zoom).toBe(0.254);

    // rev 2 echoes serialized 0.254 BEFORE ACK (authoritative server revision)
    const currBeforeR608Echo =
      queryClient.getQueryData<OpsCanvasSnapshotResponse>(key)!;
    commitAuthoritativeGet(store, queryClient, key, {
      ...currBeforeR608Echo,
      layout: {
        ...currBeforeR608Echo.layout,
        viewport: { x: 395225, y: -40, zoom: 0.254 },
      },
      revision: "rev-r608-echo",
    });
    // rev 3 delivers genuine remote 0.253955 BEFORE ACK (authoritative server revision)
    const currBeforeR608Remote =
      queryClient.getQueryData<OpsCanvasSnapshotResponse>(key)!;
    commitAuthoritativeGet(store, queryClient, key, {
      ...currBeforeR608Remote,
      layout: {
        ...currBeforeR608Remote.layout,
        viewport: { x: 395225, y: -40, zoom: 0.253955 },
      },
      revision: "rev-r608-remote",
    });
    // PUT ACK (0.254) arrives -> MUST keep 0.253955!
    putResolvers[vpPutIdx]!({
      ...putBodies[vpPutIdx]!,
      updatedAt: "2026-12-28T13:00:08Z",
    });
    await flushMicrotasks();
    expect(
      queryClient.getQueryData<OpsCanvasSnapshotResponse>(key)!.layout.viewport
        ?.zoom,
    ).toBe(0.253955);

    unsub();
  });

  it("[R7-01, R7-02, R7-03, R7-04, R7-05] enforces restored-after-ABSENT geometry, chained resync drain loop, standalone resync queue lock, local-drag failed-resync guard, and evicted DELETE-rejection fallback suspension", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const runtime = createTestTeamHubRuntime();
    const tenantId = "tenant_r8";
    const key = opsCanvasSnapshotQueryKey(tenantId);

    const trace: string[] = [];
    const putBodies: OpsCanvasSnapshotResponse["layout"][] = [];
    const putResolvers: Array<
      (layout: OpsCanvasSnapshotResponse["layout"]) => void
    > = [];
    const getHandlers: Array<{
      resolve: (snap: OpsCanvasSnapshotResponse) => void;
      reject: (err: unknown) => void;
    }> = [];
    const postHandlers: Array<{
      zoneId: string;
      resolve: (res: unknown) => void;
    }> = [];
    const deleteHandlers: Array<{
      zoneId: string;
      resolve: (res: unknown) => void;
      reject: (err: unknown) => void;
    }> = [];

    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/ops-canvas/layout",
      ({ body }) => {
        trace.push("PUT");
        const layout = body as OpsCanvasSnapshotResponse["layout"];
        putBodies.push(layout);
        return new Promise((resolve) => {
          putResolvers.push(resolve);
        });
      },
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () => {
        trace.push("GET");
        return new Promise((resolve, reject) => {
          getHandlers.push({ reject, resolve });
        });
      },
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/ops-canvas/zones/{zoneId}/members",
      ({ params }) =>
        new Promise((resolve) => {
          postHandlers.push({ resolve, zoneId: String(params.zoneId) });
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

    const baseSnap: OpsCanvasSnapshotResponse = {
      ...makeBaseSnapshot(),
      layout: {
        groups: [
          {
            color: "#3b82f6",
            height: 280,
            id: "grp_plain",
            label: "Plain Group",
            nodeIds: ["room:r1"],
            width: 440,
            x: 40,
            y: 40,
          },
        ],
        nodes: {
          "room:r1": { height: 144, width: 300, x: 40, y: 40 },
          "room:r2": { height: 144, width: 300, x: 40, y: 500 },
          "task:t1": { height: 144, width: 300, x: 800, y: 80 },
        },
        updatedAt: "2026-12-28T14:00:00Z",
        version: 1,
        viewMode: "topology",
        viewport: { x: 0, y: 0, zoom: 1 },
      },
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

    const store = getOpsCanvasTenantSyncStore(queryClient, tenantId);
    const unsub = store.subscribe(() => {});
    const ctx = {
      client: runtime.client,
      fallbackLens: "topology" as const,
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      queryClient,
      stageSize: STAGE_SIZE,
    };

    commitAuthoritativeGet(store, queryClient, key, baseSnap);
    await flushMicrotasks();

    // [R7-01] PUT 900 -> echo -> ABSENT -> newer remote (1040, 215) width 360 -> ACK
    // MUST preserve restored (1040, 215) width 360 in PUT #2 (NOT (792, 0))!
    store.recordNodePos("task:t1", 900, 80);
    store.scheduleLayoutPut(ctx);
    await flushMicrotasks();
    expect(putBodies.length).toBe(1);

    // Queue resize on grp_plain so PUT #2 fires after ACK
    store.recordGroupSize("grp_plain", 500, 280);
    store.scheduleLayoutPut(ctx);

    // rev 2 echoes 900 (authoritative server revision)
    const currBeforeR701Echo =
      queryClient.getQueryData<OpsCanvasSnapshotResponse>(key)!;
    commitAuthoritativeGet(store, queryClient, key, {
      ...currBeforeR701Echo,
      layout: {
        ...currBeforeR701Echo.layout,
        nodes: {
          ...currBeforeR701Echo.layout.nodes,
          "task:t1": { height: 144, width: 300, x: 900, y: 80 },
        },
      },
      revision: "rev-r701-2",
    });
    // rev 3 transitions task:t1 saved geometry to ABSENT
    const currBeforeR701Absent =
      queryClient.getQueryData<OpsCanvasSnapshotResponse>(key)!;
    const nextNodesR701 = { ...currBeforeR701Absent.layout.nodes };
    delete nextNodesR701["task:t1"];
    commitAuthoritativeGet(store, queryClient, key, {
      ...currBeforeR701Absent,
      layout: { ...currBeforeR701Absent.layout, nodes: nextNodesR701 },
      revision: "rev-r701-3",
    });
    // rev 4 restores remote geometry (1040, 215) width 360 BEFORE PUT #1 ACK
    const currBeforeR701Restore =
      queryClient.getQueryData<OpsCanvasSnapshotResponse>(key)!;
    commitAuthoritativeGet(store, queryClient, key, {
      ...currBeforeR701Restore,
      layout: {
        ...currBeforeR701Restore.layout,
        nodes: {
          ...currBeforeR701Restore.layout.nodes,
          "task:t1": { height: 144, width: 360, x: 1040, y: 215 },
        },
      },
      revision: "rev-r701-4",
    });

    putResolvers[0]!({ ...putBodies[0]!, updatedAt: "2026-12-28T14:00:01Z" });
    await flushMicrotasks();
    expect(putBodies.length).toBe(2);
    expect(putBodies[1]!.nodes["task:t1"]).toEqual({
      height: 144,
      width: 360,
      x: 1040,
      y: 215,
    });
    expect(putBodies[1]!.groups.find((g) => g.id === "grp_plain")?.width).toBe(
      500,
    );
    putResolvers[1]!({ ...putBodies[1]!, updatedAt: "2026-12-28T14:00:02Z" });
    await flushMicrotasks();

    // [R7-02] Second resync signal during in-flight resync GET #1 ->
    // MUST drain GET #1 -> GET #2 -> PUT #2 (width 580), NEVER PUT -> GET -> PUT -> GET!
    trace.length = 0;
    const snapBeforeR702 =
      queryClient.getQueryData<OpsCanvasSnapshotResponse>(key)!;
    store.recordNodePos("task:t1", 910, 215);
    store.scheduleLayoutPut(ctx);
    await flushMicrotasks();
    store.markPendingResync();
    store.recordNodePos("task:t1", 950, 215);
    store.scheduleLayoutPut(ctx);
    putResolvers[2]!({ ...putBodies[2]!, updatedAt: "2026-12-28T14:00:03Z" });
    await flushMicrotasks();
    expect(getHandlers.length).toBe(1);
    expect(store.isQueueBusy()).toBe(true);

    // Second resync signal arrives WHILE GET #1 is in flight!
    store.markPendingResync();
    getHandlers[0]!.resolve({
      ...snapBeforeR702,
      layout: {
        ...snapBeforeR702.layout,
        groups: snapBeforeR702.layout.groups.map((g) =>
          g.id === "grp_plain" ? { ...g, width: 440 } : g,
        ),
        nodes: {
          ...snapBeforeR702.layout.nodes,
          "task:t1": { height: 144, width: 360, x: 910, y: 215 },
        },
      },
      revision: "rev-r702-get1",
    });
    await flushMicrotasks();
    // GET #2 MUST launch BEFORE any PUT #2!
    expect(getHandlers.length).toBe(2);
    expect(putBodies.length).toBe(3);
    expect(store.isQueueBusy()).toBe(true);
    getHandlers[1]!.resolve({
      ...snapBeforeR702,
      layout: {
        ...snapBeforeR702.layout,
        groups: snapBeforeR702.layout.groups.map((g) =>
          g.id === "grp_plain" ? { ...g, width: 580 } : g,
        ),
        nodes: {
          ...snapBeforeR702.layout.nodes,
          "task:t1": { height: 144, width: 360, x: 910, y: 215 },
        },
      },
      revision: "rev-r702-get2",
    });
    await flushMicrotasks();
    expect(trace).toEqual(["PUT", "GET", "GET", "PUT"]);
    expect(putBodies[3]!.nodes["task:t1"]?.x).toBe(950);
    expect(putBodies[3]!.groups.find((g) => g.id === "grp_plain")?.width).toBe(
      580,
    );
    putResolvers[3]!({ ...putBodies[3]!, updatedAt: "2026-12-28T14:00:04Z" });
    await flushMicrotasks();

    // [R7-03] Resync triggered on PUT ACK with NO pending PUT MUST keep queue locked!
    const snapBeforeR703 =
      queryClient.getQueryData<OpsCanvasSnapshotResponse>(key)!;
    store.recordNodePos("task:t1", 960, 215);
    store.scheduleLayoutPut(ctx);
    await flushMicrotasks();
    store.markPendingResync();
    // Notice: NO second edit queued before ACK!
    putResolvers[4]!({ ...putBodies[4]!, updatedAt: "2026-12-28T14:00:05Z" });
    await flushMicrotasks();
    expect(getHandlers.length).toBe(3);
    expect(store.isQueueBusy()).toBe(true);
    // Subsequent drag while standalone resync GET is held MUST queue (0 premature PUTs)!
    store.recordNodePos("task:t1", 980, 215);
    store.scheduleLayoutPut(ctx);
    await flushMicrotasks();
    expect(putBodies.length).toBe(5);
    getHandlers[2]!.resolve({
      ...snapBeforeR703,
      layout: {
        ...snapBeforeR703.layout,
        groups: snapBeforeR703.layout.groups.map((g) =>
          g.id === "grp_plain" ? { ...g, width: 610 } : g,
        ),
        nodes: {
          ...snapBeforeR703.layout.nodes,
          "task:t1": { height: 144, width: 360, x: 960, y: 215 },
        },
      },
      revision: "rev-r703-get",
    });
    await flushMicrotasks();
    expect(putBodies.length).toBe(6);
    expect(putBodies[5]!.nodes["task:t1"]?.x).toBe(980);
    expect(putBodies[5]!.groups.find((g) => g.id === "grp_plain")?.width).toBe(
      610,
    );
    putResolvers[5]!({ ...putBodies[5]!, updatedAt: "2026-12-28T14:00:06Z" });
    await flushMicrotasks();

    // [R7-04] Local drag after rejected resync MUST NOT clear failed-resync guard!
    store.recordNodePos("task:t1", 985, 215);
    store.scheduleLayoutPut(ctx);
    await flushMicrotasks();
    store.markPendingResync();
    store.recordNodePos("task:t1", 990, 215);
    store.scheduleLayoutPut(ctx);
    putResolvers[6]!({ ...putBodies[6]!, updatedAt: "2026-12-28T14:00:07Z" });
    await flushMicrotasks();
    expect(getHandlers.length).toBe(4);
    getHandlers[3]!.reject(new Error("resync failed r704"));
    await flushMicrotasks();
    expect(putBodies.length).toBe(7);
    // Local drag to 995 while guard is armed -> 0 PUTs emitted!
    store.recordNodePos("task:t1", 995, 215);
    store.scheduleLayoutPut(ctx);
    await flushMicrotasks();
    expect(putBodies.length).toBe(7);
    expect(store.hasPendingPut()).toBe(true);
    // Authoritative remote GET arrives with width 640 -> drains 995/640!
    const snapBeforeR704Fresh =
      queryClient.getQueryData<OpsCanvasSnapshotResponse>(key)!;
    commitAuthoritativeGet(store, queryClient, key, {
      ...snapBeforeR704Fresh,
      layout: {
        ...snapBeforeR704Fresh.layout,
        groups: snapBeforeR704Fresh.layout.groups.map((g) =>
          g.id === "grp_plain" ? { ...g, width: 640 } : g,
        ),
      },
      revision: "rev-r704-fresh",
    });
    await flushMicrotasks();
    expect(putBodies.length).toBe(8);
    expect(putBodies[7]!.nodes["task:t1"]?.x).toBe(995);
    expect(putBodies[7]!.groups.find((g) => g.id === "grp_plain")?.width).toBe(
      640,
    );
    putResolvers[7]!({ ...putBodies[7]!, updatedAt: "2026-12-28T14:00:08Z" });
    await flushMicrotasks();

    // [R7-05 part 1 - one-way] POST Alpha accepted -> DELETE Beta held -> cache evicted ->
    // DELETE Beta rejects -> MUST emit 0 PUTs while evicted, then promote Y=220 on rehydration!
    const snapBeforeR705 =
      queryClient.getQueryData<OpsCanvasSnapshotResponse>(key)!;
    const genOneWay = store.bumpNodeGen("room:r2");
    store.runZoneMembershipDrop({
      client: runtime.client,
      droppedPos: { x: 60, y: 220 },
      enteredZoneIds: ["pzone_alpha"],
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      leftZoneIds: ["pzone_beta"],
      member: { id: "r2", kind: "room" },
      nodeGen: genOneWay,
      nodeId: "room:r2",
      queryClient,
      stageSize: STAGE_SIZE,
    });
    await flushMicrotasks();
    postHandlers[0]!.resolve({
      mountedRefCount: 1,
      revokedRefCount: 0,
      zone: { ...snapBeforeR705.zones![0]!, memberRoomIds: ["r1", "r2"] },
    });
    await flushMicrotasks();
    expect(deleteHandlers.map((d) => d.zoneId)).toEqual(["pzone_beta"]);
    // Evict cache (gcTime: 0 unmount), then reject DELETE Beta!
    queryClient.removeQueries({ exact: true, queryKey: key });
    deleteHandlers[0]!.reject(new Error("delete beta failed"));
    await flushMicrotasks();
    expect(putBodies.length).toBe(8);
    // Remount rehydrates live cache via authoritative GET (r2 confirmed in Alpha) -> NOW emits fallback Y=220!
    commitAuthoritativeGet(store, queryClient, key, {
      ...snapBeforeR705,
      revision: "rev-r705-oneway-rehydrate",
      zones: (snapBeforeR705.zones ?? []).map((z) =>
        z.zoneId === "pzone_alpha" ? { ...z, memberRoomIds: ["r1", "r2"] } : z,
      ),
    });
    await flushMicrotasks();
    expect(putBodies.length).toBe(9);
    expect(putBodies[8]!.nodes["room:r2"]?.y).toBe(220);
    putResolvers[8]!({ ...putBodies[8]!, updatedAt: "2026-12-28T14:00:09Z" });
    await flushMicrotasks();

    // [R7-05 part 2 - inverse] Enter Alpha (POST held) -> leave Alpha -> POST accepts ->
    // DELETE Alpha held -> cache evicted -> DELETE Alpha rejects -> 0 PUTs while evicted!
    const snapInverseBase: OpsCanvasSnapshotResponse = {
      ...snapBeforeR705,
      revision: "rev-r705-inverse-base",
      zones: (snapBeforeR705.zones ?? []).map((z) =>
        z.zoneId === "pzone_alpha" ? { ...z, memberRoomIds: ["r1"] } : z,
      ),
    };
    queryClient.setQueryData(key, snapInverseBase);
    await flushMicrotasks();
    const genInv1 = store.bumpNodeGen("room:r2");
    store.runZoneMembershipDrop({
      client: runtime.client,
      droppedPos: { x: 60, y: 220 },
      enteredZoneIds: ["pzone_alpha"],
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      leftZoneIds: [],
      member: { id: "r2", kind: "room" },
      nodeGen: genInv1,
      nodeId: "room:r2",
      queryClient,
      stageSize: STAGE_SIZE,
    });
    await flushMicrotasks();
    const genInv2 = store.bumpNodeGen("room:r2");
    store.runZoneMembershipDrop({
      client: runtime.client,
      droppedPos: { x: 60, y: 620 },
      enteredZoneIds: [],
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      leftZoneIds: ["pzone_alpha"],
      member: { id: "r2", kind: "room" },
      nodeGen: genInv2,
      nodeId: "room:r2",
      queryClient,
      stageSize: STAGE_SIZE,
    });
    postHandlers[1]!.resolve({
      mountedRefCount: 1,
      revokedRefCount: 0,
      zone: { ...snapInverseBase.zones![0]!, memberRoomIds: ["r1", "r2"] },
    });
    await flushMicrotasks();
    expect(deleteHandlers.length).toBe(2);
    expect(deleteHandlers[1]!.zoneId).toBe("pzone_alpha");
    queryClient.removeQueries({ exact: true, queryKey: key });
    deleteHandlers[1]!.reject(new Error("delete alpha failed"));
    await flushMicrotasks();
    expect(putBodies.length).toBe(9);
    // Rehydration via authoritative GET promotes consistent Y=220 placement cleanly!
    commitAuthoritativeGet(store, queryClient, key, {
      ...snapInverseBase,
      revision: "rev-r705-inverse-rehydrate",
      zones: (snapInverseBase.zones ?? []).map((z) =>
        z.zoneId === "pzone_alpha" ? { ...z, memberRoomIds: ["r1", "r2"] } : z,
      ),
    });
    await flushMicrotasks();
    expect(putBodies.length).toBe(10);
    expect(putBodies[9]!.nodes["room:r2"]?.y).toBe(220);
    putResolvers[9]!({ ...putBodies[9]!, updatedAt: "2026-12-28T14:00:10Z" });
    await flushMicrotasks();

    unsub();
  });

  it("[R8-01, R8-02, R8-04, R8-05, R8-07] enforces fetchEpoch provenance under structuralSharing, eviction-gated rehydration, failed chained resync recovery, and zero-leak peekStore", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const runtime = createTestTeamHubRuntime();
    const tenantId = "tenant_r9";
    const key = opsCanvasSnapshotQueryKey(tenantId);

    const putBodies: OpsCanvasSnapshotResponse["layout"][] = [];
    const putResolvers: Array<
      (layout: OpsCanvasSnapshotResponse["layout"]) => void
    > = [];
    const getHandlers: Array<{
      resolve: (snap: OpsCanvasSnapshotResponse) => void;
      reject: (err: unknown) => void;
    }> = [];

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
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () =>
        new Promise((resolve, reject) => {
          getHandlers.push({ reject, resolve });
        }),
    );

    const baseSnap = makeBaseSnapshot();
    const store = getOpsCanvasTenantSyncStore(queryClient, tenantId);
    const unsub = store.subscribe(() => {});
    const ctx = {
      client: runtime.client,
      fallbackLens: "topology" as const,
      fallbackViewport: DEFAULT_VP,
      queryClient,
      stageSize: STAGE_SIZE,
    };

    commitAuthoritativeGet(store, queryClient, key, baseSnap);
    await flushMicrotasks();

    // [R8-02] Pre-ACK GET (fetchEpoch 1) held -> PUT 900 -> resync GET #2 rejects ->
    // queue 995 -> pre-ACK GET resolves with changed revision & cloned object (simulating
    // TanStack structuralSharing!) -> MUST emit 0 premature 995/440 PUTs!
    const preAckTokens = store.beginAuthoritativeSnapshotFetch();
    store.recordNodePos("task:t1", 900, 80);
    store.scheduleLayoutPut(ctx);
    await flushMicrotasks();
    expect(putBodies.length).toBe(1);
    store.markPendingResync();
    store.recordNodePos("task:t1", 950, 80);
    store.scheduleLayoutPut(ctx);
    putResolvers[0]!({ ...putBodies[0]!, updatedAt: "2026-12-28T15:00:01Z" });
    await flushMicrotasks();
    expect(getHandlers.length).toBe(1);
    getHandlers[0]!.reject(new Error("dedicated resync failed"));
    await flushMicrotasks();
    expect(putBodies.length).toBe(1);

    store.recordNodePos("task:t1", 995, 80);
    store.scheduleLayoutPut(ctx);
    await flushMicrotasks();
    expect(putBodies.length).toBe(1);

    // Resolve older pre-ACK GET with changed revision + distinct cloned object (structuralSharing!)
    const preAckIngested = store.ingestAuthoritativeSnapshot(
      { ...baseSnap, revision: "rev-r802-pre-ack-changed" },
      preAckTokens,
    );
    store.endAuthoritativeSnapshotFetch();
    queryClient.setQueryData<OpsCanvasSnapshotResponse>(key, {
      ...preAckIngested,
    });
    await flushMicrotasks();
    // [R8-01] Manual setQueryData (e.g. optimistic wire delete or zone pause) also emits 0 premature PUTs!
    queryClient.setQueryData<OpsCanvasSnapshotResponse>(key, (curr) =>
      curr ? { ...curr, revision: "rev-r801-manual-set" } : curr,
    );
    await flushMicrotasks();
    expect(putBodies.length).toBe(1);

    // Fresh replacement full GET succeeds with width 580 (keeping confirmed task:t1=900) -> NOW drains 995/580!
    commitAuthoritativeGet(store, queryClient, key, {
      ...baseSnap,
      layout: {
        ...baseSnap.layout,
        groups: baseSnap.layout.groups.map((g) =>
          g.id === "grp_plain" ? { ...g, width: 580 } : g,
        ),
        nodes: {
          ...baseSnap.layout.nodes,
          "task:t1": { height: 144, width: 300, x: 900, y: 80 },
        },
      },
      revision: "rev-r801-fresh-580",
    });
    await flushMicrotasks();
    expect(putBodies.length).toBe(2);
    expect(putBodies[1]!.nodes["task:t1"]?.x).toBe(995);
    expect(putBodies[1]!.groups.find((g) => g.id === "grp_plain")?.width).toBe(
      580,
    );
    putResolvers[1]!({ ...putBodies[1]!, updatedAt: "2026-12-28T15:00:02Z" });
    await flushMicrotasks();

    // [R8-05] Second resync signal arrives during GET #1 -> GET #1 rejects ->
    // GET #2 MUST be dispatched automatically and drain 998/620!
    store.recordNodePos("task:t1", 996, 80);
    store.scheduleLayoutPut(ctx);
    await flushMicrotasks();
    expect(putBodies.length).toBe(3);
    store.markPendingResync();
    store.recordNodePos("task:t1", 998, 80);
    store.scheduleLayoutPut(ctx);
    putResolvers[2]!({ ...putBodies[2]!, updatedAt: "2026-12-28T15:00:03Z" });
    await flushMicrotasks();
    expect(getHandlers.length).toBe(2);
    // Second signal arrives while GET #1 is held, THEN GET #1 rejects -> GET #2 MUST fire!
    store.markPendingResync();
    getHandlers[1]!.reject(new Error("get1 failed while get2 demanded"));
    await flushMicrotasks();
    expect(getHandlers.length).toBe(3);
    expect(putBodies.length).toBe(3);
    getHandlers[2]!.resolve({
      ...baseSnap,
      layout: {
        ...baseSnap.layout,
        groups: baseSnap.layout.groups.map((g) =>
          g.id === "grp_plain" ? { ...g, width: 620 } : g,
        ),
        nodes: {
          ...baseSnap.layout.nodes,
          "task:t1": { height: 144, width: 300, x: 996, y: 80 },
        },
      },
      revision: "rev-r805-get2-620",
    });
    await flushMicrotasks();
    expect(putBodies.length).toBe(4);
    expect(putBodies[3]!.nodes["task:t1"]?.x).toBe(998);
    expect(putBodies[3]!.groups.find((g) => g.id === "grp_plain")?.width).toBe(
      620,
    );
    putResolvers[3]!({ ...putBodies[3]!, updatedAt: "2026-12-28T15:00:04Z" });
    await flushMicrotasks();

    // [R8-07] peekOpsCanvasTenantSyncStore NEVER allocates stores or leaks QueryCache listeners!
    unsub();
    await new Promise((r) => setTimeout(r, 20));
    expect(peekOpsCanvasTenantSyncStore(queryClient, tenantId)).toBeUndefined();
    for (let i = 0; i < 32; i += 1) {
      expect(
        peekOpsCanvasTenantSyncStore(queryClient, `evicted_tenant_${i}`),
      ).toBeUndefined();
    }
    const cacheListeners = (
      queryClient.getQueryCache() as unknown as { listeners: Set<unknown> }
    ).listeners;
    expect(cacheListeners.size).toBe(0);
  });

  it("[R9-01, R9-02, R9-03, R9-04] enforces monotonic fetchEpoch, idempotent eviction epoch, abandoned idle-SSE release, and companion-invalidation anti-starvation", async () => {
    const tenantId = "t_r9_unit";
    const key = opsCanvasSnapshotQueryKey(tenantId);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const baseSnap = makeBaseSnapshot();
    const store = getOpsCanvasTenantSyncStore(queryClient, tenantId);
    const unsub = store.subscribe(() => {});
    commitAuthoritativeGet(store, queryClient, key, baseSnap);

    const putBodies: OpsCanvasSnapshotResponse["layout"][] = [];
    const putResolvers: Array<
      (layout: OpsCanvasSnapshotResponse["layout"]) => void
    > = [];
    const getHandlers: Array<{
      resolve: (snap: OpsCanvasSnapshotResponse) => void;
      reject: (err: Error) => void;
    }> = [];
    const postHandlers: Array<(res: unknown) => void> = [];
    const deleteHandlers: Array<{
      zoneId: string;
      resolve: (res: unknown) => void;
      reject: (err: Error) => void;
    }> = [];

    const mockClient = {
      api: {
        DELETE: (
          _path: string,
          opts: { params: { path: { zoneId: string } } },
        ) =>
          new Promise((resolve, reject) => {
            deleteHandlers.push({
              reject,
              resolve: (data) => resolve({ data }),
              zoneId: opts.params.path.zoneId,
            });
          }),
        GET: () =>
          new Promise((resolve, reject) => {
            getHandlers.push({
              reject,
              resolve: (data) => resolve({ data }),
            });
          }),
        POST: () =>
          new Promise((resolve) => {
            postHandlers.push((data) => resolve({ data }));
          }),
        PUT: (_path: string, opts: { body: unknown }) => {
          const layout = opts.body as OpsCanvasSnapshotResponse["layout"];
          putBodies.push(layout);
          return new Promise((resolve) => {
            putResolvers.push((data) => resolve({ data }));
          });
        },
      },
    } as unknown as Parameters<
      OpsCanvasTenantSyncStore["scheduleLayoutPut"]
    >[0]["client"];

    const ctx = {
      client: mockClient,
      fallbackLens: "topology" as const,
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      onError: () => {},
      queryClient,
      stageSize: { height: 800, width: 1200 },
    };

    // [R9-01] Hold resync GET #1 after PUT 900 -> queue 950 -> emit another
    // invalidation -> complete newer authoritative GET #2 (width 580) FIRST ->
    // then resolve older GET #1 (width 440) -> cache keeps 580 & PUT is 950/580!
    store.recordNodePos("task:t1", 900, 80);
    store.scheduleLayoutPut(ctx);
    await flushMicrotasks();
    expect(putBodies.length).toBe(1);
    store.markPendingResync();
    store.recordNodePos("task:t1", 950, 80);
    store.scheduleLayoutPut(ctx);
    putResolvers[0]!({ ...putBodies[0]!, updatedAt: "2026-12-28T16:00:00Z" });
    await flushMicrotasks();
    expect(getHandlers.length).toBe(1);
    expect(putBodies.length).toBe(1);

    // Emit second invalidation while GET #1 is held, then run GET #2 (580) FIRST
    store.markPendingResync();
    const snap580: OpsCanvasSnapshotResponse = {
      ...baseSnap,
      layout: {
        ...baseSnap.layout,
        groups: baseSnap.layout.groups.map((g) =>
          g.id === "grp_plain" ? { ...g, width: 580 } : g,
        ),
        nodes: {
          ...baseSnap.layout.nodes,
          "task:t1": { height: 144, width: 300, x: 900, y: 80 },
        },
      },
      revision: "rev-r901-get2-580",
    };
    commitAuthoritativeGet(store, queryClient, key, snap580);
    await flushMicrotasks();

    // Now resolve OLDER GET #1 returning stale 440 -> MUST be ignored!
    getHandlers[0]!.resolve({
      ...baseSnap,
      layout: {
        ...baseSnap.layout,
        groups: baseSnap.layout.groups.map((g) =>
          g.id === "grp_plain" ? { ...g, width: 440 } : g,
        ),
        nodes: {
          ...baseSnap.layout.nodes,
          "task:t1": { height: 144, width: 300, x: 900, y: 80 },
        },
      },
      revision: "rev-r901-get1-stale-440",
    });
    await flushMicrotasks();
    expect(
      queryClient
        .getQueryData<OpsCanvasSnapshotResponse>(key)
        ?.layout?.groups?.find((g) => g.id === "grp_plain")?.width,
    ).toBe(580);
    expect(putBodies.length).toBe(2);
    expect(putBodies[1]!.nodes["task:t1"]?.x).toBe(950);
    expect(putBodies[1]!.groups.find((g) => g.id === "grp_plain")?.width).toBe(
      580,
    );
    putResolvers[1]!({ ...putBodies[1]!, updatedAt: "2026-12-28T16:00:01Z" });
    await flushMicrotasks();

    // [R9-04 & R11-03/07] Status-only non-layout refreshes (markPendingNonLayoutRefresh)
    // NEVER arm layout resync or starve queued layout PUTs — PUT #3 -> PUT #4
    // dispatches immediately with 0 blocking resync GETs!
    store.recordNodePos("task:t1", 960, 80);
    store.scheduleLayoutPut(ctx);
    await flushMicrotasks();
    expect(putBodies.length).toBe(3);
    store.markPendingNonLayoutRefresh();
    store.recordNodePos("task:t1", 975, 80);
    store.scheduleLayoutPut(ctx);
    const getsBeforeStatusTick = getHandlers.length;
    putResolvers[2]!({ ...putBodies[2]!, updatedAt: "2026-12-28T16:00:02Z" });
    await flushMicrotasks();
    expect(getHandlers.length).toBe(getsBeforeStatusTick);
    expect(putBodies.length).toBe(4);
    expect(putBodies[3]!.nodes["task:t1"]?.x).toBe(975);
    expect(putBodies[3]!.groups.find((g) => g.id === "grp_plain")?.width).toBe(
      580,
    );
    putResolvers[3]!({ ...putBodies[3]!, updatedAt: "2026-12-28T16:00:03Z" });
    await flushMicrotasks();

    // [R9-02] Idempotent eviction epoch: after eviction + active rehydration GET,
    // late POST acceptance while rehydration GET is in flight MUST NOT strand DELETE!
    const snapWithZones: OpsCanvasSnapshotResponse = {
      ...snap580,
      nodes: [
        ...snap580.nodes,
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
      ],
      zones: [
        {
          archivedAt: undefined,
          color: "#6366f1",
          createdAt: "2026-12-28T10:00:00Z",
          memberAgentIds: [],
          memberRoomIds: [],
          mountedSlotCount: 0,
          paused: false,
          sharedWikiRefs: [],
          title: "Alpha",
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
          title: "Beta",
          updatedAt: "2026-12-28T10:00:00Z",
          zoneId: "pzone_beta",
        },
      ],
    };
    commitAuthoritativeGet(store, queryClient, key, snapWithZones);
    await flushMicrotasks();

    store.runZoneMembershipDrop({
      client: mockClient,
      droppedPos: { x: 120, y: 160 },
      enteredZoneIds: ["pzone_alpha"],
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      leftZoneIds: ["pzone_beta"],
      member: { id: "r2", kind: "room" },
      nodeGen: store.bumpNodeGen("room:r2"),
      nodeId: "room:r2",
      onError: () => {},
      queryClient,
      stageSize: { height: 800, width: 1200 },
    });
    await flushMicrotasks();
    expect(postHandlers.length).toBe(1);

    // Evict cache, start rehydration GET (epoch N), then settle POST while GET is still in flight!
    queryClient.removeQueries({ exact: true, queryKey: key });
    const rehydrateTokens = store.beginAuthoritativeSnapshotFetch();
    postHandlers.shift()!({
      mountedRefCount: 1,
      revokedRefCount: 0,
      zone: { ...snapWithZones.zones![0]!, memberRoomIds: ["r2"] },
    });
    await flushMicrotasks();
    // Suspended while evicted — 0 DELETEs yet
    expect(deleteHandlers.length).toBe(0);

    // Now rehydration GET (started BEFORE POST settled!) completes confirming Alpha ->
    // MUST immediately resume and emit source DELETE Beta!
    const rehydratedSnap: OpsCanvasSnapshotResponse = {
      ...snapWithZones,
      revision: "rev-r902-rehydrate",
      zones: [
        { ...snapWithZones.zones![0]!, memberRoomIds: ["r2"] },
        snapWithZones.zones![1]!,
      ],
    };
    const ingestedRehydrate = store.ingestAuthoritativeSnapshot(
      rehydratedSnap,
      rehydrateTokens,
    );
    store.endAuthoritativeSnapshotFetch(rehydrateTokens.fetchEpoch);
    queryClient.setQueryData(key, ingestedRehydrate);
    await flushMicrotasks();
    expect(deleteHandlers.length).toBe(1);
    expect(deleteHandlers[0]!.zoneId).toBe("pzone_beta");

    // Also test late DELETE rejection while a 2nd eviction's rehydration GET is in flight!
    queryClient.removeQueries({ exact: true, queryKey: key });
    const rehydrateTokens2 = store.beginAuthoritativeSnapshotFetch();
    deleteHandlers
      .shift()!
      .reject(new Error("delete beta failed mid-rehydrate"));
    await flushMicrotasks();
    const putsBeforeRehydrate2 = putBodies.length;
    const ingestedRehydrate2 = store.ingestAuthoritativeSnapshot(
      { ...rehydratedSnap, revision: "rev-r902-rehydrate-2" },
      rehydrateTokens2,
    );
    store.endAuthoritativeSnapshotFetch(rehydrateTokens2.fetchEpoch);
    queryClient.setQueryData(key, ingestedRehydrate2);
    await flushMicrotasks();
    expect(putBodies.length).toBe(putsBeforeRehydrate2 + 1);
    expect(putBodies[putBodies.length - 1]!.nodes["room:r2"]?.y).toBe(160);
    putResolvers[putResolvers.length - 1]!({
      ...putBodies[putBodies.length - 1]!,
      updatedAt: "2026-12-28T16:00:04Z",
    });
    await flushMicrotasks();

    // [R9-03] Abandoned idle-SSE release cleans up store & QueryCache listeners
    const idleSeq = store.markIdleSsePendingResync();
    expect(store.hasPendingResync()).toBe(true);
    expect(store.releaseAbandonedIdleSseResync(idleSeq)).toBe(true);
    expect(store.hasPendingResync()).toBe(false);
    unsub();
    await new Promise((r) => setTimeout(r, 20));
    expect(peekOpsCanvasTenantSyncStore(queryClient, tenantId)).toBeUndefined();
    expect(
      (queryClient.getQueryCache() as unknown as { listeners: Set<unknown> })
        .listeners.size,
    ).toBe(0);
  });

  it("[R10-02] never caps or discards genuine layout invalidation chains across identical intermediate widths", async () => {
    // [R10-02a/b/c] Genuine layout-critical invalidation chains MUST drain 100%
    // without ever capping or breaking early on identical intermediate widths!
    const base = makeBaseSnapshot();
    const withRoomBase: OpsCanvasSnapshotResponse = {
      ...base,
      nodes: [
        ...base.nodes,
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
      ],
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
          title: "Alpha",
          updatedAt: "2026-12-28T10:00:00Z",
          zoneId: "pzone_alpha",
        },
      ],
    };
    const tenantId = "t_r10_genuine_chains";
    const key = opsCanvasSnapshotQueryKey(tenantId);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const store = getOpsCanvasTenantSyncStore(queryClient, tenantId);
    const unsub = store.subscribe(() => {});
    commitAuthoritativeGet(store, queryClient, key, withRoomBase);

    const putBodies: OpsCanvasSnapshotResponse["layout"][] = [];
    const putResolvers: Array<
      (layout: OpsCanvasSnapshotResponse["layout"]) => void
    > = [];
    const getHandlers: Array<{
      resolve: (snap: OpsCanvasSnapshotResponse) => void;
    }> = [];

    const mockClient = {
      api: {
        GET: () =>
          new Promise((resolve) => {
            getHandlers.push({ resolve: (data) => resolve({ data }) });
          }),
        PUT: (_path: string, opts: { body: unknown }) => {
          const layout = opts.body as OpsCanvasSnapshotResponse["layout"];
          putBodies.push(layout);
          return new Promise((resolve) => {
            putResolvers.push((data) => resolve({ data }));
          });
        },
      },
    } as unknown as Parameters<
      OpsCanvasTenantSyncStore["scheduleLayoutPut"]
    >[0]["client"];

    const ctx = {
      client: mockClient,
      fallbackLens: "topology" as const,
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      onError: () => {},
      queryClient,
      stageSize: { height: 800, width: 1200 },
    };

    const withWidth = (
      width: number,
      rev: string,
      taskX: number,
    ): OpsCanvasSnapshotResponse => ({
      ...withRoomBase,
      layout: {
        ...withRoomBase.layout,
        groups: withRoomBase.layout.groups.map((g) =>
          g.id === "grp_plain" ? { ...g, width } : g,
        ),
        nodes: {
          ...withRoomBase.layout.nodes,
          "task:t1": { height: 144, width: 300, x: taskX, y: 80 },
        },
      },
      revision: rev,
    });

    // R10-02a: Standalone genuine sequence 440 -> 440 -> 580 MUST dispatch 950/580!
    store.recordNodePos("task:t1", 900, 80);
    store.scheduleLayoutPut(ctx);
    await flushMicrotasks();
    expect(putBodies.length).toBe(1);
    store.markPendingResync();
    store.recordNodePos("task:t1", 950, 80);
    store.scheduleLayoutPut(ctx);
    putResolvers[0]!({ ...putBodies[0]!, updatedAt: "2026-12-28T18:00:00Z" });
    await flushMicrotasks();
    expect(getHandlers.length).toBe(1);

    // GET #1 returns 440 while genuine signal #2 arrives
    store.markPendingResync();
    getHandlers[0]!.resolve(withWidth(440, "rev-a1", 900));
    await flushMicrotasks();
    expect(getHandlers.length).toBe(2);
    expect(putBodies.length).toBe(1);

    // GET #2 ALSO returns 440 while genuine signal #3 arrives -> MUST NOT break early!
    store.markPendingResync();
    getHandlers[1]!.resolve(withWidth(440, "rev-a2", 900));
    await flushMicrotasks();
    expect(getHandlers.length).toBe(3);
    expect(putBodies.length).toBe(1);

    // GET #3 returns 580 -> dispatches 950/580!
    getHandlers[2]!.resolve(withWidth(580, "rev-a3", 900));
    await flushMicrotasks();
    expect(putBodies.length).toBe(2);
    expect(putBodies[1]!.nodes["task:t1"]?.x).toBe(950);
    expect(putBodies[1]!.groups.find((g) => g.id === "grp_plain")?.width).toBe(
      580,
    );
    putResolvers[1]!({ ...putBodies[1]!, updatedAt: "2026-12-28T18:00:01Z" });
    await flushMicrotasks();

    // R10-02b: Standalone genuine 5-hop sequence 440 -> 480 -> 520 -> 560 -> 580
    // MUST drain all 5 hops and dispatch 970/580 (NEVER 970/560)!
    store.recordNodePos("task:t1", 960, 80);
    store.scheduleLayoutPut(ctx);
    await flushMicrotasks();
    expect(putBodies.length).toBe(3);
    store.markPendingResync();
    store.recordNodePos("task:t1", 970, 80);
    store.scheduleLayoutPut(ctx);
    putResolvers[2]!({ ...putBodies[2]!, updatedAt: "2026-12-28T18:00:02Z" });
    await flushMicrotasks();

    const widths = [440, 480, 520, 560, 580];
    for (let i = 0; i < widths.length; i += 1) {
      expect(getHandlers.length).toBe(4 + i);
      expect(putBodies.length).toBe(3);
      if (i < widths.length - 1) {
        store.markPendingResync();
      }
      getHandlers[3 + i]!.resolve(withWidth(widths[i]!, `rev-b${i}`, 960));
      await flushMicrotasks();
    }
    expect(putBodies.length).toBe(4);
    expect(putBodies[3]!.nodes["task:t1"]?.x).toBe(970);
    expect(putBodies[3]!.groups.find((g) => g.id === "grp_plain")?.width).toBe(
      580,
    );
    putResolvers[3]!({ ...putBodies[3]!, updatedAt: "2026-12-28T18:00:03Z" });
    await flushMicrotasks();

    // R10-02c: Combined zone-frame + membership + viewport genuine invalidation
    // chain -> preserves every remote change!
    store.recordNodePos("task:t1", 980, 80);
    store.scheduleLayoutPut(ctx);
    await flushMicrotasks();
    expect(putBodies.length).toBe(5);
    store.markPendingResync();
    store.recordNodePos("task:t1", 990, 80);
    store.scheduleLayoutPut(ctx);
    putResolvers[4]!({ ...putBodies[4]!, updatedAt: "2026-12-28T18:00:04Z" });
    await flushMicrotasks();
    const baseIdx = getHandlers.length - 1;
    // Hop 1: same layout while signal #2 arrives
    store.markPendingResync();
    getHandlers[baseIdx]!.resolve(withWidth(580, "rev-c1", 980));
    await flushMicrotasks();
    // Hop 2: zone frame + membership + viewport update
    getHandlers[baseIdx + 1]!.resolve({
      ...withWidth(610, "rev-c2", 980),
      layout: {
        ...withWidth(610, "rev-c2", 980).layout,
        viewport: { x: -45, y: -30, zoom: 0.92 },
      },
      zones: [
        {
          ...withRoomBase.zones![0]!,
          memberRoomIds: ["r1", "r99"],
          title: "Alpha Updated",
        },
      ],
    });
    await flushMicrotasks();
    expect(putBodies.length).toBe(6);
    expect(putBodies[5]!.nodes["task:t1"]?.x).toBe(990);
    expect(putBodies[5]!.groups.find((g) => g.id === "grp_plain")?.width).toBe(
      610,
    );
    expect(putBodies[5]!.viewport).toEqual({ x: -45, y: -30, zoom: 0.92 });
    expect(
      queryClient
        .getQueryData<OpsCanvasSnapshotResponse>(key)
        ?.zones?.find((z) => z.zoneId === "pzone_alpha")?.memberRoomIds,
    ).toEqual(["r1", "r99"]);
    putResolvers[5]!({ ...putBodies[5]!, updatedAt: "2026-12-28T18:00:05Z" });
    await flushMicrotasks();

    unsub();
    await new Promise((r) => setTimeout(r, 20));
    expect(
      (queryClient.getQueryCache() as unknown as { listeners: Set<unknown> })
        .listeners.size,
    ).toBe(0);
  });

  it("[R11-01, R11-02, R11-05, R11-06] binds write-lock release to non-aborted owning fetchEpoch, keeps Query-lifetime abandoned markers across partial setQueryData, and releases failed idle warm GETs cleanly", async () => {
    const tenantId = "t_r11_unit";
    const key = opsCanvasSnapshotQueryKey(tenantId);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const baseSnap = makeBaseSnapshot();
    const store = getOpsCanvasTenantSyncStore(queryClient, tenantId);
    const unsub = store.subscribe(() => {});
    commitAuthoritativeGet(store, queryClient, key, baseSnap);

    // [R11-01] Start GET #1 (epoch 2) and GET #2 (epoch 3); aborting GET #1
    // OR resolving older GET #1 with 440 MUST NOT release GET #2's write lock!
    markQueryAbandonedRefresh(queryClient, tenantId);
    expect(hasQueryAbandonedRefresh(queryClient, tenantId)).toBe(true);

    const get1 = store.beginAuthoritativeSnapshotFetch();
    const get2 = store.beginAuthoritativeSnapshotFetch();
    store.armStaleCacheRefetchLock();
    expect(store.hasPendingResync()).toBe(true);

    // Aborting older GET #1 MUST NOT clear pending resync or abandoned marker
    store.failAuthoritativeSnapshotFetch(get1.fetchEpoch, { aborted: true });
    store.endAuthoritativeSnapshotFetch(get1.fetchEpoch);
    expect(store.hasPendingResync()).toBe(true);
    expect(hasQueryAbandonedRefresh(queryClient, tenantId)).toBe(true);

    // Even if an older GET #1 resolved with 440 before GET #2, it is superseded!
    const supersededRes = store.ingestAuthoritativeSnapshot(
      { ...baseSnap, revision: "rev-old-get1" },
      get1,
    );
    expect(supersededRes.revision).toBe(baseSnap.revision);
    expect(store.hasPendingResync()).toBe(true);
    expect(hasQueryAbandonedRefresh(queryClient, tenantId)).toBe(true);

    // Non-aborted GET #2 resolves with 580 -> satisfies lock & clears marker!
    const snap580: OpsCanvasSnapshotResponse = {
      ...baseSnap,
      layout: {
        ...baseSnap.layout,
        groups: baseSnap.layout.groups.map((g) =>
          g.id === "grp_plain" ? { ...g, width: 580 } : g,
        ),
      },
      revision: "rev-get2-580",
    };
    const accepted = store.ingestAuthoritativeSnapshot(snap580, get2);
    store.endAuthoritativeSnapshotFetch(get2.fetchEpoch);
    queryClient.setQueryData(key, accepted);
    expect(store.hasPendingResync()).toBe(false);
    expect(hasQueryAbandonedRefresh(queryClient, tenantId)).toBe(false);

    // [R11-02] Manual setQueryData clearing isInvalidated MUST NOT clear
    // Query-lifetime abandonedRefreshQueries marker!
    markQueryAbandonedRefresh(queryClient, tenantId);
    queryClient.setQueryData(key, {
      ...snap580,
      revision: "rev-partial-zone-patch",
    });
    const qAfterPatch = queryClient
      .getQueryCache()
      .find({ exact: true, queryKey: key });
    expect(qAfterPatch?.state.isInvalidated).toBe(false);
    expect(hasQueryAbandonedRefresh(queryClient, tenantId)).toBe(true);

    // [R11-05 & R11-06] Failed idle warm replacement GET -> last unmount with
    // zero local edits releases store & QueryCache listener; removing query
    // releases Query-lifetime WeakMap entry cleanly!
    const failGet = store.beginAuthoritativeSnapshotFetch();
    store.failAuthoritativeSnapshotFetch(failGet.fetchEpoch, {
      aborted: false,
    });
    store.endAuthoritativeSnapshotFetch(failGet.fetchEpoch);
    expect(store.isBlockedByResyncFailure()).toBe(true);
    expect(store.releaseAbandonedIdleResyncOnLastUnmount()).toBe(true);
    expect(store.isBlockedByResyncFailure()).toBe(false);
    unsub();
    await new Promise((r) => setTimeout(r, 20));
    expect(peekOpsCanvasTenantSyncStore(queryClient, tenantId)).toBeUndefined();
    expect(
      (queryClient.getQueryCache() as unknown as { listeners: Set<unknown> })
        .listeners.size,
    ).toBe(0);

    // Removing the Query drops the Query-lifetime WeakMap entry cleanly (0 leaks!)
    queryClient.removeQueries({ exact: true, queryKey: key });
    expect(hasQueryAbandonedRefresh(queryClient, tenantId)).toBe(false);
  });

  it("[R12-03] releases abandoned idle standalone resync failure (HTTP 500) after ACK PUT + unmount + eviction so store & QueryCache listener evict cleanly", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { gcTime: 0, retry: false } },
    });
    const tenantId = "t_r12_03_abandoned_resync_500";
    const key = opsCanvasSnapshotQueryKey(tenantId);
    const runtime = createTestTeamHubRuntime();
    const baseSnap = makeBaseSnapshot();
    queryClient.setQueryData(key, baseSnap);

    let resolvePut:
      | ((layout: OpsCanvasSnapshotResponse["layout"]) => void)
      | null = null;
    let rejectResyncGet: ((err: Error) => void) | null = null;

    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/ops-canvas/layout",
      ({ body }) =>
        new Promise((resolve) => {
          resolvePut = (layout) => resolve(layout);
          void body;
        }),
    );
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/ops-canvas/snapshot",
      () =>
        new Promise((_resolve, reject) => {
          rejectResyncGet = reject;
        }),
    );

    const store = getOpsCanvasTenantSyncStore(queryClient, tenantId);
    const unsub = store.subscribe(() => {});
    commitAuthoritativeGet(store, queryClient, key, baseSnap);

    // 1. User drags task -> PUT starts.
    store.recordNodePos("task:t1", 950, 120);
    store.scheduleLayoutPut({
      client: runtime.client,
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      queryClient,
      stageSize: { height: 760, width: 1200 },
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(resolvePut).not.toBeNull();

    // 2. Layout-critical SSE arrives while PUT is in flight -> arms resync.
    store.markPendingResync();

    // 3. PUT ACKs -> all local deltas confirmed -> standalone resync GET starts.
    resolvePut!({
      ...baseSnap.layout,
      nodes: {
        ...baseSnap.layout.nodes,
        "task:t1": { height: 144, width: 300, x: 950, y: 120 },
      },
      updatedAt: "2026-12-29T00:01:00Z",
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(rejectResyncGet).not.toBeNull();

    // 4. Last subscriber unmounts AND query evicts (gcTime: 0) WHILE resync GET
    //    is still in flight.
    unsub();
    store.releaseAbandonedIdleResyncOnLastUnmount();
    queryClient.removeQueries({ exact: true, queryKey: key });

    // 5. In-flight standalone resync GET fails with HTTP 500 -> store MUST clear
    //    resyncBlockedByFailure and evict (0 stores, 0 QueryCache listeners)!
    rejectResyncGet!(new Error("HTTP 500 standalone resync failed"));
    await new Promise((r) => setTimeout(r, 25));

    expect(peekOpsCanvasTenantSyncStore(queryClient, tenantId)).toBeUndefined();
    expect(
      (queryClient.getQueryCache() as unknown as { listeners: Set<unknown> })
        .listeners.size,
    ).toBe(0);
    expect(queryClient.getQueryCache().getAll().length).toBe(0);
  });

  it("[R15-01] enforces raw persistence signature strictness, bounds sustained unchanged ops-canvas bursts to 4 GETs, and resets streak on mid-stream task re-entry", async () => {
    const base = makeBaseSnapshot();

    // 1. Collision-proof raw signature strictness (R11-08 & R12-04):
    const twoGroupSnap: OpsCanvasSnapshotResponse = {
      ...base,
      layout: {
        ...base.layout,
        groups: [
          {
            height: 260,
            id: "grp_a",
            label: "Group A",
            nodeIds: [],
            width: 440,
            x: 100,
            y: 40,
          },
          {
            height: 260,
            id: "grp_b",
            label: "Group B",
            nodeIds: [],
            width: 320,
            x: 600,
            y: 40,
          },
        ],
      },
    };
    const collidingLabelSnap: OpsCanvasSnapshotResponse = {
      ...base,
      layout: {
        ...base.layout,
        groups: [
          {
            height: 260,
            id: "grp_a",
            label: "Group A,,[];grp_b:600,40,320,260,Group B",
            nodeIds: [],
            width: 440,
            x: 100,
            y: 40,
          },
        ],
      },
    };
    expect(computeRawCanvasPersistenceSignature(twoGroupSnap)).not.toBe(
      computeRawCanvasPersistenceSignature(collidingLabelSnap),
    );
    expect(
      computeRawCanvasPersistenceSignature({
        ...base,
        layout: { ...base.layout, viewMode: "compact" },
      }),
    ).not.toBe(
      computeRawCanvasPersistenceSignature({
        ...base,
        layout: { ...base.layout, viewMode: "topology" },
      }),
    );
    expect(
      computeRawCanvasPersistenceSignature({
        ...base,
        layout: { ...base.layout, viewport: { x: 0, y: 0, zoom: 0.1 } },
      }),
    ).not.toBe(
      computeRawCanvasPersistenceSignature({
        ...base,
        layout: { ...base.layout, viewport: { x: 0, y: 0, zoom: 0.2 } },
      }),
    );
    expect(
      computeRawCanvasPersistenceSignature({
        ...base,
        layout: { ...base.layout, viewport: { x: 0, y: 0, zoom: 3 } },
      }),
    ).not.toBe(
      computeRawCanvasPersistenceSignature({
        ...base,
        layout: { ...base.layout, viewport: { x: 0, y: 0, zoom: 4 } },
      }),
    );
    // Raw zone color tokens ("1" vs "#2563EB" and "#2563eb" vs "#2563EB") stay distinct!
    const zoneWithColor = (color: string): OpsCanvasSnapshotResponse => ({
      ...base,
      zones: [
        {
          color,
          createdAt: "2026-12-28T10:00:00Z",
          memberAgentIds: [],
          memberRoomIds: [],
          mountedSlotCount: 0,
          paused: false,
          sharedWikiRefs: [],
          title: "Alpha",
          updatedAt: "2026-12-28T10:00:00Z",
          zoneId: "pzone_alpha",
        },
      ],
    });
    expect(computeRawCanvasPersistenceSignature(zoneWithColor("1"))).not.toBe(
      computeRawCanvasPersistenceSignature(zoneWithColor("#2563EB")),
    );
    expect(
      computeRawCanvasPersistenceSignature(zoneWithColor("#2563eb")),
    ).not.toBe(computeRawCanvasPersistenceSignature(zoneWithColor("#2563EB")));

    // Volatile status/summary/timestamp changes MUST NOT change raw persistence signature.
    const baseSig = computeRawCanvasPersistenceSignature(base);
    expect(
      computeRawCanvasPersistenceSignature({
        ...base,
        generatedAt: "2026-12-29T12:00:00Z",
        nodes: base.nodes.map((n) => ({
          ...n,
          status: "done",
          summary: "Volatile status changed",
          updatedAt: "2026-12-29T12:00:00Z",
        })),
        revision: "rev-volatile-only",
      }),
    ).toBe(baseSig);

    // [P3-01] handoffPromptTemplate, pending-run hopCount, node blockedBy/triggers
    // MUST affect raw persistence signature, while nested endpoint key order MUST NOT!
    const wireSnapA: OpsCanvasSnapshotResponse = {
      ...base,
      handoffWires: [
        {
          createdAt: "2026-12-28T10:00:00Z",
          enabled: true,
          handoffPromptTemplate: "Prompt A",
          lastRunReceipt: null,
          maxHops: 3,
          pendingRuns: [
            {
              hopCount: 1,
              operationId: "op_1",
              status: "awaiting_approval",
              updatedAt: "2026-12-28T10:00:00Z",
            },
          ],
          requireOwnerApproval: true,
          source: { id: "t1", kind: "task" },
          target: { id: "r1", kind: "room" },
          trigger: "on_complete",
          updatedAt: "2026-12-28T10:00:00Z",
          wireId: "wire_1",
        },
      ],
      nodes: base.nodes.map((n) =>
        n.id === "task:t1"
          ? {
              ...n,
              blockedBy: ["task:b1"],
              triggers: [{ source: "schedule", targetRoomId: "r1" }],
            }
          : n,
      ),
    };
    const wireSnapReorderedKeys: OpsCanvasSnapshotResponse = {
      ...wireSnapA,
      handoffWires: [
        {
          ...wireSnapA.handoffWires![0]!,
          source: { kind: "task", id: "t1" },
          target: { kind: "room", id: "r1" },
        },
      ],
    };
    expect(computeRawCanvasPersistenceSignature(wireSnapA)).toBe(
      computeRawCanvasPersistenceSignature(wireSnapReorderedKeys),
    );
    expect(
      computeRawCanvasPersistenceSignature({
        ...wireSnapA,
        handoffWires: [
          {
            ...wireSnapA.handoffWires![0]!,
            handoffPromptTemplate: "Prompt B",
          },
        ],
      }),
    ).not.toBe(computeRawCanvasPersistenceSignature(wireSnapA));
    expect(
      computeRawCanvasPersistenceSignature({
        ...wireSnapA,
        handoffWires: [
          {
            ...wireSnapA.handoffWires![0]!,
            pendingRuns: [
              {
                ...wireSnapA.handoffWires![0]!.pendingRuns[0]!,
                hopCount: 2,
              },
            ],
          },
        ],
      }),
    ).not.toBe(computeRawCanvasPersistenceSignature(wireSnapA));
    expect(
      computeRawCanvasPersistenceSignature({
        ...wireSnapA,
        nodes: wireSnapA.nodes.map((n) =>
          n.id === "task:t1" ? { ...n, blockedBy: ["task:b2"] } : n,
        ),
      }),
    ).not.toBe(computeRawCanvasPersistenceSignature(wireSnapA));
    expect(
      computeRawCanvasPersistenceSignature({
        ...wireSnapA,
        nodes: wireSnapA.nodes.map((n) =>
          n.id === "task:t1"
            ? { ...n, triggers: [{ source: "manual", targetRoomId: "r2" }] }
            : n,
        ),
      }),
    ).not.toBe(computeRawCanvasPersistenceSignature(wireSnapA));

    // 2. [P3-02] Genuine 33-event sustained lifecycle `ops-canvas` burst with
    //    unchanged topology: BOTH edit #1 (x=950) AND a second queued edit (x=975)
    //    commit cleanly under 33 continuous invalidations with post-write refresh!
    const queryClient = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const tenantId = "t_r15_01_bounded_progress";
    const key = opsCanvasSnapshotQueryKey(tenantId);
    const store = getOpsCanvasTenantSyncStore(queryClient, tenantId);
    const unsub = store.subscribe(() => {});
    commitAuthoritativeGet(store, queryClient, key, base);

    const putBodies: OpsCanvasSnapshotResponse["layout"][] = [];
    const putResolvers: Array<
      (layout: OpsCanvasSnapshotResponse["layout"]) => void
    > = [];
    const getHandlers: Array<{
      reject: (err: Error) => void;
      resolve: (snap: OpsCanvasSnapshotResponse) => void;
    }> = [];

    const mockClient = {
      api: {
        GET: () =>
          new Promise((resolve, reject) => {
            getHandlers.push({
              reject,
              resolve: (data) => resolve({ data }),
            });
          }),
        PUT: (_path: string, opts: { body: unknown }) => {
          const layout = opts.body as OpsCanvasSnapshotResponse["layout"];
          putBodies.push(layout);
          return new Promise((resolve) => {
            putResolvers.push((data) => resolve({ data }));
          });
        },
      },
    } as unknown as Parameters<
      OpsCanvasTenantSyncStore["scheduleLayoutPut"]
    >[0]["client"];

    const ctx = {
      client: mockClient,
      fallbackLens: "topology" as const,
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      onError: () => {},
      queryClient,
      stageSize: { height: 800, width: 1200 },
    };

    // Start PUT #1, queue edit #1 (x=950) behind armed `ops-canvas` invalidation.
    store.recordNodePos("task:t1", 900, 80);
    store.scheduleLayoutPut(ctx);
    await flushMicrotasks();
    expect(putBodies.length).toBe(1);

    let injectedOpsCanvasEvents = 0;
    const emitOpsCanvasBurst = (count: number) => {
      for (let k = 0; k < count; k += 1) {
        store.markPendingResync();
        injectedOpsCanvasEvents += 1;
      }
    };

    emitOpsCanvasBurst(5);
    store.recordNodePos("task:t1", 950, 80);
    store.scheduleLayoutPut(ctx);
    putResolvers[0]!({ ...putBodies[0]!, updatedAt: "2026-12-29T10:00:00Z" });
    await flushMicrotasks();

    // Inject continuous lifecycle `ops-canvas` invalidations during EVERY GET
    // (4 GETs x 4 events + 5 initial = 21 events so far):
    const baseAt900: OpsCanvasSnapshotResponse = {
      ...base,
      layout: {
        ...base.layout,
        nodes: {
          ...base.layout.nodes,
          "task:t1": { height: 144, width: 300, x: 900, y: 80 },
        },
      },
    };
    for (let i = 0; i < 4; i += 1) {
      expect(getHandlers.length).toBe(i + 1);
      expect(putBodies.length).toBe(1);
      emitOpsCanvasBurst(4);
      getHandlers[i]!.resolve({
        ...baseAt900,
        generatedAt: `2026-12-29T10:00:0${i + 1}Z`,
        nodes: baseAt900.nodes.map((n) => ({
          ...n,
          status: i % 2 === 0 ? "working" : "waiting",
          updatedAt: `2026-12-29T10:00:0${i + 1}Z`,
        })),
        revision: `rev-r15-unchanged-${i + 1}`,
      });
      await flushMicrotasks();
    }

    // After 4 identical authoritative GETs (streak === 3), PUT #2 (x=950) dispatches!
    expect(putBodies.length).toBe(2);
    expect(putBodies[1]!.nodes["task:t1"]?.x).toBe(950);
    // Queue second edit (x=975) while PUT #2 is in flight under continued traffic!
    emitOpsCanvasBurst(4);
    store.recordNodePos("task:t1", 975, 80);
    store.scheduleLayoutPut(ctx);
    putResolvers[1]!({ ...putBodies[1]!, updatedAt: "2026-12-29T10:00:05Z" });
    await flushMicrotasks();

    // Post-write refresh + second bounded drain under remaining 8 events (total = 33!):
    const baseAt950: OpsCanvasSnapshotResponse = {
      ...baseAt900,
      layout: {
        ...baseAt900.layout,
        nodes: {
          ...baseAt900.layout.nodes,
          "task:t1": { height: 144, width: 300, x: 950, y: 80 },
        },
      },
    };
    for (let i = 0; i < 4; i += 1) {
      expect(getHandlers.length).toBe(5 + i);
      expect(putBodies.length).toBe(2);
      emitOpsCanvasBurst(2);
      getHandlers[4 + i]!.resolve({
        ...baseAt950,
        generatedAt: `2026-12-29T10:00:1${i + 1}Z`,
        revision: `rev-r17-edit2-unchanged-${i + 1}`,
      });
      await flushMicrotasks();
    }
    expect(injectedOpsCanvasEvents).toBe(33);
    // Second queued edit (x=975) commits cleanly!
    expect(putBodies.length).toBe(3);
    expect(putBodies[2]!.nodes["task:t1"]?.x).toBe(975);
    putResolvers[2]!({ ...putBodies[2]!, updatedAt: "2026-12-29T10:00:20Z" });
    await flushMicrotasks();
    // Settle post-write trailing resync cleanly
    expect(getHandlers.length).toBe(9);
    getHandlers[8]!.resolve({
      ...baseAt950,
      layout: {
        ...baseAt950.layout,
        nodes: {
          ...baseAt950.layout.nodes,
          "task:t1": { height: 144, width: 300, x: 975, y: 80 },
        },
      },
      revision: "rev-r17-trailing-settled",
    });
    await flushMicrotasks();
    expect(store.hasPendingResync()).toBe(false);

    // 3. [P3-02] Mid-stream task re-entry on GET #4 WITH further `ops-canvas`
    //    demand arriving during GET #4 genuinely exercises streak reset -> MUST NOT
    //    trigger bounded escape on GET #4, runs GET #5, and preserves (140, 90) + grp_saved!
    store.recordNodePos("task:t1", 980, 80);
    store.scheduleLayoutPut(ctx);
    await flushMicrotasks();
    expect(putBodies.length).toBe(4);

    store.markPendingResync();
    store.recordNodePos("task:t1", 990, 80);
    store.scheduleLayoutPut(ctx);
    putResolvers[3]!({ ...putBodies[3]!, updatedAt: "2026-12-29T10:01:00Z" });
    await flushMicrotasks();

    const baseAt980: OpsCanvasSnapshotResponse = {
      ...baseAt900,
      layout: {
        ...baseAt900.layout,
        nodes: {
          ...baseAt900.layout.nodes,
          "task:t1": { height: 144, width: 300, x: 980, y: 80 },
        },
      },
    };
    const startIdx = getHandlers.length - 1;
    // 3 unchanged GETs (streak reaches 2)
    for (let i = 0; i < 3; i += 1) {
      store.markPendingResync();
      getHandlers[startIdx + i]!.resolve({
        ...baseAt980,
        revision: `rev-r17-pre-reentry-${i}`,
      });
      await flushMicrotasks();
    }
    expect(putBodies.length).toBe(4);

    // 4th GET brings back reopened `task:t_reopened` at (140, 90) inside `grp_saved`
    // WHILE another `ops-canvas` invalidation arrives -> streak MUST reset to 0 (no escape!).
    const reopenedSnap: OpsCanvasSnapshotResponse = {
      ...baseAt980,
      layout: {
        ...baseAt980.layout,
        groups: [
          ...baseAt980.layout.groups,
          {
            height: 260,
            id: "grp_saved",
            label: "Saved Group",
            nodeIds: ["task:t_reopened"],
            width: 360,
            x: 80,
            y: 40,
          },
        ],
        nodes: {
          ...baseAt980.layout.nodes,
          "task:t_reopened": { height: 144, width: 300, x: 140, y: 90 },
        },
      },
      nodes: [
        ...baseAt980.nodes,
        {
          blockedBy: [],
          id: "task:t_reopened",
          kind: "task",
          status: "working",
          summary: "Reopened task",
          taskId: "t_reopened",
          title: "Reopened Task",
          triggers: [],
          updatedAt: "2026-12-29T10:01:05Z",
        },
      ],
      revision: "rev-r17-reentered",
    };
    store.markPendingResync();
    getHandlers[startIdx + 3]!.resolve(reopenedSnap);
    await flushMicrotasks();
    // Streak reset prevented escape -> PUT #5 has NOT fired yet; GET #5 is in flight!
    expect(putBodies.length).toBe(4);
    expect(getHandlers.length).toBe(startIdx + 5);

    // GET #5 settles cleanly -> PUT #5 commits preserving (140, 90) & grp_saved!
    getHandlers[startIdx + 4]!.resolve({
      ...reopenedSnap,
      revision: "rev-r17-reentered-confirmed",
    });
    await flushMicrotasks();
    expect(putBodies.length).toBe(5);
    expect(putBodies[4]!.nodes["task:t1"]?.x).toBe(990);
    expect(putBodies[4]!.nodes["task:t_reopened"]).toMatchObject({
      x: 140,
      y: 90,
    });
    expect(
      putBodies[4]!.groups.find((g) => g.id === "grp_saved")?.nodeIds,
    ).toContain("task:t_reopened");
    putResolvers[4]!({ ...putBodies[4]!, updatedAt: "2026-12-29T10:01:06Z" });
    await flushMicrotasks();
    unsub();
  });

  it("[R17: P2-01, P2-02, P2-03, P3-02, P3-03] enforces 409 rebase, non-bypassable stream.resync, writeEpoch-bound single-point streak, post-ACK refresh gate, in-streak 500 guard, and payload-validation trailing resync", async () => {
    const makeBase = (): OpsCanvasSnapshotResponse => ({
      conflicts: [],
      edges: [],
      generatedAt: "2026-12-29T12:00:00Z",
      layout: {
        groups: [
          {
            height: 260,
            id: "grp_zone",
            label: "Zone",
            nodeIds: ["task:t1"],
            width: 440,
            x: 40,
            y: 40,
          },
        ],
        nodes: {
          "task:t1": { height: 144, width: 300, x: 100, y: 80 },
        },
        updatedAt: "2026-12-29T12:00:00Z",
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
          updatedAt: "2026-12-29T12:00:00Z",
        },
      ],
      queueRules: [],
      revision: "rev-r17-base",
      zones: [],
    });

    // === Case A [P2-01]: Conditional PUT 409 Conflict -> automatic rebase onto remote 580 AND late task re-entry ===
    {
      const hexTok = (n: number) => n.toString(16).padStart(64, "0");
      const tok440 = hexTok(0x440);
      const tok580 = hexTok(0x580);
      const tokAfterPut2 = hexTok(0x2002);
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = "t_r17_409_rebase";
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const base = makeBase();
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
        concurrencyToken: tok440,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      const sentPutBodies: Array<Record<string, unknown>> = [];
      const putQueue: Array<{
        reject: (err: unknown) => void;
        resolve: (res: {
          data: OpsCanvasSnapshotResponse["layout"];
          response?: Response;
        }) => void;
      }> = [];
      const getQueue: Array<{
        resolve: (res: {
          data: OpsCanvasSnapshotResponse;
          response?: Response;
        }) => void;
      }> = [];
      const errors: Array<{ code: string }> = [];

      const client = {
        api: {
          GET: () =>
            new Promise((resolve) => {
              getQueue.push({ resolve });
            }),
          PUT: (_path: string, opts: { body: unknown }) => {
            sentPutBodies.push(opts.body as Record<string, unknown>);
            return new Promise((resolve, reject) => {
              putQueue.push({ reject, resolve });
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];

      const ctx = {
        client,
        fallbackLens: "topology" as const,
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      };

      // Drag task:t1 -> 950; PUT #1 carries expectedConcurrencyToken: tok440
      store.recordNodePos("task:t1", 950, 80);
      store.scheduleLayoutPut(ctx);
      await flushMicrotasks();
      expect(sentPutBodies.length).toBe(1);
      expect(sentPutBodies[0]!.expectedConcurrencyToken).toBe(tok440);

      // Server rejects PUT #1 with 409 OPS_CANVAS_LAYOUT_CONFLICT (remote changed grp_zone width 440 -> 580!)
      putQueue[0]!.reject(new OpsCanvasLayoutConflictError());
      await flushMicrotasks();
      expect(errors.length).toBe(0);
      expect(getQueue.length).toBe(1);
      // Even if SSE arrives during rebase GET, bounded escape CANNOT bypass 409 rebase!
      store.markPendingResync();

      const snap580: OpsCanvasSnapshotResponse = {
        ...base,
        layout: {
          ...base.layout,
          groups: [
            { ...base.layout.groups[0]!, width: 580 },
            {
              height: 260,
              id: "grp_saved",
              label: "Saved Group",
              nodeIds: ["task:t_reopened"],
              width: 360,
              x: 80,
              y: 40,
            },
          ],
          nodes: {
            ...base.layout.nodes,
            "task:t_reopened": { height: 144, width: 300, x: 140, y: 90 },
          },
        },
        nodes: [
          ...base.nodes,
          {
            blockedBy: [],
            id: "task:t_reopened",
            kind: "task",
            status: "working",
            summary: "Reopened task",
            taskId: "t_reopened",
            title: "Reopened",
            triggers: [],
            updatedAt: "2026-12-29T12:01:00Z",
          },
        ],
        revision: "rev-r17-580-reentered",
      };
      getQueue[0]!.resolve({
        data: snap580,
        response: new Response(null, { headers: { ETag: `"${tok580}"` } }),
      });
      await flushMicrotasks();
      // Settle trailing resync that arrived during rebase GET
      expect(getQueue.length).toBe(2);
      getQueue[1]!.resolve({
        data: snap580,
        response: new Response(null, { headers: { ETag: `"${tok580}"` } }),
      });
      await flushMicrotasks();

      // Rebased PUT #2 fires with fresh token tok580, preserving 950 + 580 + (140, 90) + grp_saved!
      expect(sentPutBodies.length).toBe(2);
      expect(sentPutBodies[1]!.expectedConcurrencyToken).toBe(tok580);
      const rebasedLayout =
        sentPutBodies[1]! as unknown as OpsCanvasSnapshotResponse["layout"];
      expect(rebasedLayout.nodes["task:t1"]?.x).toBe(950);
      expect(rebasedLayout.nodes["task:t_reopened"]).toMatchObject({
        x: 140,
        y: 90,
      });
      expect(rebasedLayout.groups.find((g) => g.id === "grp_zone")?.width).toBe(
        580,
      );
      expect(
        rebasedLayout.groups.find((g) => g.id === "grp_saved")?.nodeIds,
      ).toContain("task:t_reopened");

      putQueue[1]!.resolve({
        data: { ...rebasedLayout, updatedAt: "2026-12-29T12:01:05Z" },
        response: new Response(null, {
          headers: { ETag: `"${tokAfterPut2}"` },
        }),
      });
      await flushMicrotasks();
      expect(errors.length).toBe(0);
      expect(store.getLastAcceptedConcurrencyToken()).toBe(tokAfterPut2);
      unsub();
    }

    // === Case B [P2-01 + P3-02]: Non-bypassable stream.resync AND in-streak HTTP 500 guard ===
    {
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = "t_r17_transport_and_500";
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const base = makeBase();
      commitAuthoritativeGet(store, qc, key, base);

      const putBodies: OpsCanvasSnapshotResponse["layout"][] = [];
      const getQueue: Array<{
        reject: (err: Error) => void;
        resolve: (snap: OpsCanvasSnapshotResponse) => void;
      }> = [];
      const client = {
        api: {
          GET: () =>
            new Promise((resolve, reject) => {
              getQueue.push({
                reject,
                resolve: (data) => resolve({ data }),
              });
            }),
          PUT: (_path: string, opts: { body: unknown }) => {
            putBodies.push(opts.body as OpsCanvasSnapshotResponse["layout"]);
            return Promise.resolve({
              data: {
                ...(opts.body as OpsCanvasSnapshotResponse["layout"]),
                updatedAt: "2026-12-29T12:02:00Z",
              },
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];
      const ctx = {
        client,
        fallbackLens: "topology" as const,
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: () => {},
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      };

      store.markPendingResync();
      store.recordNodePos("task:t1", 920, 80);
      store.scheduleLayoutPut(ctx);
      await flushMicrotasks();

      // 3 identical GETs (streak reaches 2)
      for (let i = 0; i < 3; i += 1) {
        store.markPendingResync();
        getQueue[i]!.resolve({ ...base, revision: `rev-pre-tr-${i}` });
        await flushMicrotasks();
      }
      expect(putBodies.length).toBe(0);

      // Transport resync (`stream.resync`) arrives while GET #4 is in flight ->
      // GET #4 MUST NOT escape via bounded forward-progress!
      store.markTransportResync();
      getQueue[3]!.resolve({ ...base, revision: "rev-during-tr" });
      await flushMicrotasks();
      expect(putBodies.length).toBe(0);
      expect(getQueue.length).toBe(5);

      // Post-transport GET #5 settles cleanly -> commits PUT #1!
      getQueue[4]!.resolve({ ...base, revision: "rev-after-tr" });
      await flushMicrotasks();
      expect(putBodies.length).toBe(1);
      expect(putBodies[0]!.nodes["task:t1"]?.x).toBe(920);

      // [P3-03] Standalone in-streak HTTP 500 WITHOUT any prior transport resync crutch:
      // Reach streak = 2 via 3 unchanged GETs at the confirmed 920 baseline,
      // then fail GET #4 with 500 -> MUST NOT escape!
      const baseAt920: OpsCanvasSnapshotResponse = {
        ...base,
        layout: {
          ...base.layout,
          nodes: {
            ...base.layout.nodes,
            "task:t1": { ...base.layout.nodes["task:t1"]!, x: 920 },
          },
        },
      };
      const idx500 = getQueue.length;
      store.markPendingResync();
      store.recordNodePos("task:t1", 925, 80);
      store.scheduleLayoutPut(ctx);
      await flushMicrotasks();
      for (let i = 0; i < 3; i += 1) {
        store.markPendingResync();
        getQueue[idx500 + i]!.resolve({
          ...baseAt920,
          revision: `rev-pure-500-s-${i}`,
        });
        await flushMicrotasks();
      }
      expect(putBodies.length).toBe(1);
      getQueue[idx500 + 3]!.reject(
        new Error("HTTP 500 directly on 4th in-streak GET"),
      );
      await flushMicrotasks();
      expect(putBodies.length).toBe(1);
      expect(store.isBlockedByResyncFailure()).toBe(true);

      // Fresh authoritative GET succeeds -> clears block and commits PUT #2!
      commitAuthoritativeGet(store, qc, key, {
        ...baseAt920,
        revision: "rev-recovered-after-500",
      });
      await flushMicrotasks();
      expect(store.isBlockedByResyncFailure()).toBe(false);
      expect(putBodies.length).toBe(2);
      expect(putBodies[1]!.nodes["task:t1"]?.x).toBe(925);
      unsub();
    }

    // === Case C [P2-02]: Single-point streak strictly bound to writeEpoch (S, S, S, T, S + advanceWriteEpoch + stale-writeEpoch) ===
    {
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = "t_r17_p202_epoch_streak";
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const base = makeBase();
      commitAuthoritativeGet(store, qc, key, base);

      const putBodies: OpsCanvasSnapshotResponse["layout"][] = [];
      const getQueue: Array<{
        resolve: (snap: OpsCanvasSnapshotResponse) => void;
      }> = [];
      const client = {
        api: {
          GET: () =>
            new Promise((resolve) => {
              getQueue.push({ resolve: (data) => resolve({ data }) });
            }),
          PUT: (_path: string, opts: { body: unknown }) => {
            putBodies.push(opts.body as OpsCanvasSnapshotResponse["layout"]);
            return Promise.resolve({
              data: {
                ...(opts.body as OpsCanvasSnapshotResponse["layout"]),
                updatedAt: "2026-12-29T12:03:00Z",
              },
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];
      const ctx = {
        client,
        fallbackLens: "topology" as const,
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: () => {},
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      };

      store.markPendingResync();
      store.recordNodePos("task:t1", 930, 80);
      store.scheduleLayoutPut(ctx);
      await flushMicrotasks();

      // 3 identical S GETs (streak = 2)
      for (let i = 0; i < 3; i += 1) {
        store.markPendingResync();
        getQueue[i]!.resolve({ ...base, revision: `rev-p202-s-${i}` });
        await flushMicrotasks();
      }
      expect(putBodies.length).toBe(0);

      // Overlapping authoritative GET accepts changed signature T (width=580)
      // while direct drain GET #4 is still in flight -> breaks S, S, S, T, S!
      const snapT: OpsCanvasSnapshotResponse = {
        ...base,
        layout: {
          ...base.layout,
          groups: [{ ...base.layout.groups[0]!, width: 580 }],
        },
        revision: "rev-p202-T",
      };
      const overlapTokens = store.beginAuthoritativeSnapshotFetch();
      store.markPendingResync();
      const normT = store.ingestAuthoritativeSnapshot(snapT, overlapTokens);
      qc.setQueryData(key, normT);
      store.endAuthoritativeSnapshotFetch(overlapTokens.fetchEpoch);
      // Direct drain GET #4 resolves late (superseded)
      getQueue[3]!.resolve({ ...base, revision: "rev-p202-s-superseded" });
      await flushMicrotasks();
      expect(putBodies.length).toBe(0);

      // GET #5 returns S again -> sequence was S, S, S, T, S -> MUST NOT escape!
      store.markPendingResync();
      getQueue[4]!.resolve({ ...base, revision: "rev-p202-s-after-T" });
      await flushMicrotasks();
      expect(putBodies.length).toBe(0);

      // Settle Case C.1 cleanly before independently testing stale-writeEpoch!
      getQueue[5]!.resolve({ ...base, revision: "rev-p202-c1-final" });
      await flushMicrotasks();
      expect(putBodies.length).toBe(1);
      expect(putBodies[0]!.nodes["task:t1"]?.x).toBe(930);

      // [P3-03] Independent stale-writeEpoch + advanceWriteEpoch() proof with UNCHANGED signature S
      // (ZERO intervening changed-signature T reset!):
      const baseAt930: OpsCanvasSnapshotResponse = {
        ...base,
        layout: {
          ...base.layout,
          nodes: {
            ...base.layout.nodes,
            "task:t1": { height: 144, width: 300, x: 930, y: 80 },
          },
        },
      };
      const epochIdx = getQueue.length;
      store.markPendingResync();
      store.recordNodePos("task:t1", 935, 80);
      store.scheduleLayoutPut(ctx);
      await flushMicrotasks();
      // Reach streak = 2 strictly via 3 identical S GETs
      for (let i = 0; i < 3; i += 1) {
        store.markPendingResync();
        getQueue[epochIdx + i]!.resolve({
          ...baseAt930,
          revision: `rev-p202-pure-s-${i}`,
        });
        await flushMicrotasks();
      }
      expect(putBodies.length).toBe(1);
      // Begin a GET in the old writeEpoch, then advanceWriteEpoch() with identical S ->
      // streak MUST reset to 0, and completing the stale-write-epoch GET MUST NOT count!
      const staleTok = store.beginAuthoritativeSnapshotFetch();
      store.advanceWriteEpoch(baseAt930.layout);
      store.markPendingResync();
      store.ingestAuthoritativeSnapshot(baseAt930, staleTok);
      store.endAuthoritativeSnapshotFetch(staleTok.fetchEpoch);
      // Drain GET #4 (also started before advanceWriteEpoch) resolves with S -> stale writeEpoch!
      store.markPendingResync();
      getQueue[epochIdx + 3]!.resolve({
        ...baseAt930,
        revision: "rev-p202-stale-drain",
      });
      await flushMicrotasks();
      // [P3-4] Under continuous invalidation pressure in the NEW writeEpoch,
      // samples 1, 2, 3 MUST NOT escape (streak 0, 1, 2); ONLY the 4th
      // consecutive new-epoch unchanged GET escapes and commits PUT #2!
      for (let k = 0; k < 3; k += 1) {
        store.markPendingResync();
        getQueue[epochIdx + 4 + k]!.resolve({
          ...baseAt930,
          revision: `rev-p202-new-epoch-${k + 1}`,
        });
        await flushMicrotasks();
        expect(putBodies.length).toBe(1);
      }
      store.markPendingResync();
      getQueue[epochIdx + 7]!.resolve({
        ...baseAt930,
        revision: "rev-p202-new-epoch-4-escape",
      });
      await flushMicrotasks();
      expect(putBodies.length).toBe(2);
      expect(putBodies[1]!.nodes["task:t1"]?.x).toBe(935);
      unsub();
    }

    // === Case D [P2-03]: Visibility GET completing BEFORE bounded PUT #1 ACKs MUST NOT satisfy post-write refresh gate for edit #2! ===
    {
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = "t_r17_p203_post_ack_gate";
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const base = makeBase();
      commitAuthoritativeGet(store, qc, key, base);

      const putBodies: OpsCanvasSnapshotResponse["layout"][] = [];
      const putResolvers: Array<
        (layout: OpsCanvasSnapshotResponse["layout"]) => void
      > = [];
      const getQueue: Array<{
        resolve: (snap: OpsCanvasSnapshotResponse) => void;
      }> = [];
      const client = {
        api: {
          GET: () =>
            new Promise((resolve) => {
              getQueue.push({ resolve: (data) => resolve({ data }) });
            }),
          PUT: (_path: string, opts: { body: unknown }) => {
            putBodies.push(opts.body as OpsCanvasSnapshotResponse["layout"]);
            return new Promise((resolve) => {
              putResolvers.push((data) => resolve({ data }));
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];
      const ctx = {
        client,
        fallbackLens: "topology" as const,
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: () => {},
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      };

      // Trigger bounded forward-progress escape for PUT #1 (x=940)
      store.markPendingResync();
      store.recordNodePos("task:t1", 940, 80);
      store.scheduleLayoutPut(ctx);
      await flushMicrotasks();
      for (let i = 0; i < 4; i += 1) {
        store.markPendingResync();
        getQueue[i]!.resolve({ ...base, revision: `rev-p203-escape-${i}` });
        await flushMicrotasks();
      }
      expect(putBodies.length).toBe(1);

      // While bounded PUT #1 is in flight, an SSE arrives AND an unrelated
      // visibility-triggered GET starts & completes BEFORE PUT #1 ACKs!
      store.markPendingResync();
      const visTok = store.beginAuthoritativeSnapshotFetch();
      const visNorm = store.ingestAuthoritativeSnapshot(
        { ...base, revision: "rev-p203-visibility-before-ack" },
        visTok,
      );
      qc.setQueryData(key, visNorm);
      store.endAuthoritativeSnapshotFetch(visTok.fetchEpoch);

      // Queue edit #2 (x=960) and ACK PUT #1 -> PUT #2 MUST NOT fire before a
      // fresh GET started STRICTLY AFTER PUT #1 ACK completes!
      store.recordNodePos("task:t1", 960, 80);
      store.scheduleLayoutPut(ctx);
      putResolvers[0]!({ ...putBodies[0]!, updatedAt: "2026-12-29T12:04:00Z" });
      await flushMicrotasks();

      expect(putBodies.length).toBe(1);
      expect(getQueue.length).toBe(5);
      expect(store.hasPendingPostWriteRefresh()).toBe(true);

      // Post-ACK GET #5 completes -> satisfies gate and dispatches PUT #2!
      getQueue[4]!.resolve({
        ...base,
        layout: {
          ...base.layout,
          nodes: {
            "task:t1": { height: 144, width: 300, x: 940, y: 80 },
          },
        },
        revision: "rev-p203-post-ack-fresh",
      });
      await flushMicrotasks();
      expect(store.hasPendingPostWriteRefresh()).toBe(false);
      expect(putBodies.length).toBe(2);
      expect(putBodies[1]!.nodes["task:t1"]?.x).toBe(960);
      putResolvers[1]!({ ...putBodies[1]!, updatedAt: "2026-12-29T12:04:05Z" });
      await flushMicrotasks();
      unsub();
    }

    // === Case E [P3-03]: Payload-validation early return after bounded escape MUST resume trailing resync ===
    {
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = "t_r17_p303_payload_validation_resync";
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const base = makeBase();
      // Create >200 groups so prepareLayoutUpdatePayload fails layout limit check
      const oversizedSnap: OpsCanvasSnapshotResponse = {
        ...base,
        layout: {
          ...base.layout,
          groups: Array.from({ length: 205 }, (_, i) => ({
            height: 200,
            id: `grp_limit_${i}`,
            label: `Group ${i}`,
            nodeIds: [],
            width: 240,
            x: i * 10,
            y: 40,
          })),
        },
      };
      commitAuthoritativeGet(store, qc, key, oversizedSnap);

      const getQueue: Array<{
        resolve: (snap: OpsCanvasSnapshotResponse) => void;
      }> = [];
      const errors: Array<{ code: string }> = [];
      let putCalls = 0;
      const client = {
        api: {
          GET: () =>
            new Promise((resolve) => {
              getQueue.push({ resolve: (data) => resolve({ data }) });
            }),
          PUT: () => {
            putCalls += 1;
            return Promise.resolve({ data: base.layout });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];
      const ctx = {
        client,
        fallbackLens: "topology" as const,
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      };

      store.markPendingResync();
      store.recordNodePos("task:t1", 910, 80);
      store.scheduleLayoutPut(ctx);
      await flushMicrotasks();
      for (let i = 0; i < 4; i += 1) {
        store.markPendingResync();
        getQueue[i]!.resolve({
          ...oversizedSnap,
          revision: `rev-p303-escape-${i}`,
        });
        await flushMicrotasks();
      }
      // Payload validation returned early (0 PUTs, limit error reported),
      // cleared rejected deltas, drained trailing resync GET #5, flushed pending
      // non-layout refresh, AND evicted cleanly with 0 listeners after unmount!
      expect(putCalls).toBe(0);
      expect(errors.map((e) => e.code)).toContain(
        "OPS_CANVAS_LAYOUT_LIMIT_EXCEEDED",
      );
      expect(getQueue.length).toBe(5);
      // [P3-4] Spy on QueryClient.invalidateQueries AND count active QueryCache
      // listeners directly to prove terminal cleanup both flushes non-layout
      // refresh AND removes 100% of QueryCache listeners after unmount!
      const invalidateSpy = vi.spyOn(qc, "invalidateQueries");
      store.markPendingNonLayoutRefresh();
      getQueue[4]!.resolve({
        ...base,
        revision: "rev-p303-trailing-drained",
      });
      await flushMicrotasks();
      expect(store.hasPendingResync()).toBe(false);
      expect(invalidateSpy).toHaveBeenCalledWith({
        exact: true,
        queryKey: key,
      });
      unsub();
      await new Promise((r) => setTimeout(r, 15));
      expect(peekOpsCanvasTenantSyncStore(qc, tid)).toBeUndefined();
      const cacheListeners = (
        qc.getQueryCache() as unknown as { readonly listeners: Set<unknown> }
      ).listeners;
      expect(cacheListeners.size).toBe(0);
    }
  });

  it("[R18: P2-03, P2-04, P2-05, P3-01, P3-02] preserves Query-bound ETag across store eviction, sub-field 3-way rebase + explicit irreconcilable conflict error, auto-recovers pendingPut after failed visibility GET, enforces strict 5-attempt cap per edit gen, and completes terminal idle eviction", async () => {
    const makeBase = (): OpsCanvasSnapshotResponse => ({
      conflicts: [],
      edges: [],
      generatedAt: "2026-12-29T15:00:00Z",
      layout: {
        groups: [
          {
            height: 260,
            id: "grp_zone",
            label: "Zone",
            nodeIds: ["task:t1"],
            width: 440,
            x: 40,
            y: 40,
          },
        ],
        nodes: {
          "task:t1": { height: 144, width: 300, x: 100, y: 80 },
        },
        updatedAt: "2026-12-29T15:00:00Z",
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
          updatedAt: "2026-12-29T15:00:00Z",
        },
      ],
      queueRules: [],
      revision: "rev-r18-base",
      zones: [],
    });

    // === 1. [P2-03] Warm remount after clean store eviction within 4s cache window ===
    {
      const hexTok = (n: number) => n.toString(16).padStart(64, "0");
      const tok440 = hexTok(0x440);
      const tok580 = hexTok(0x580);
      const tok950 = hexTok(0x950);
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = "t_r18_p203_warm_eviction";
      const key = opsCanvasSnapshotQueryKey(tid);
      const store1 = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub1 = store1.subscribe(() => {});
      const base = makeBase();
      const t0 = store1.beginAuthoritativeSnapshotFetch();
      const norm0 = store1.ingestAuthoritativeSnapshot(base, t0, {
        concurrencyToken: tok440,
      });
      store1.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      // Clean unmount -> store1 evicts completely while TanStack cache retains snapshot!
      unsub1();
      await new Promise((r) => setTimeout(r, 15));
      expect(peekOpsCanvasTenantSyncStore(qc, tid)).toBeUndefined();
      expect(qc.getQueryData(key)).toBeDefined();

      // Warm remount within 4s -> new store2 restores Query-bound tok440 immediately!
      const store2 = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub2 = store2.subscribe(() => {});
      store2.hydrateIfUnseeded(qc.getQueryData(key)!);

      const sentBodies: Array<Record<string, unknown>> = [];
      let putAttempt = 0;
      const snap580: OpsCanvasSnapshotResponse = {
        ...base,
        layout: {
          ...base.layout,
          groups: [{ ...base.layout.groups[0]!, width: 580 }],
        },
        revision: "rev-r18-remote-580",
      };
      const client = {
        api: {
          GET: () =>
            Promise.resolve({
              data: snap580,
              response: new Response(null, {
                headers: { ETag: `"${tok580}"` },
              }),
            }),
          PUT: (_path: string, opts: { body: unknown }) => {
            putAttempt += 1;
            const body = opts.body as Record<string, unknown>;
            sentBodies.push(body);
            if (putAttempt === 1) {
              return Promise.reject(new OpsCanvasLayoutConflictError());
            }
            return Promise.resolve({
              data: {
                ...(body as unknown as OpsCanvasSnapshotResponse["layout"]),
                updatedAt: "2026-12-29T15:01:00Z",
              },
              response: new Response(null, {
                headers: { ETag: `"${tok950}"` },
              }),
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];

      store2.recordNodePos("task:t1", 950, 80);
      store2.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: () => {},
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });
      await new Promise((r) => setTimeout(r, 20));

      // PUT #1 MUST send tok440 (NOT unconditional!), receive 409, rebase onto 580,
      // and PUT #2 commits 950/580 with tok580!
      expect(sentBodies.length).toBe(2);
      expect(sentBodies[0]!.expectedConcurrencyToken).toBe(tok440);
      expect(sentBodies[1]!.expectedConcurrencyToken).toBe(tok580);
      const finalLayout =
        sentBodies[1]! as unknown as OpsCanvasSnapshotResponse["layout"];
      expect(finalLayout.nodes["task:t1"]?.x).toBe(950);
      expect(finalLayout.groups[0]?.width).toBe(580);
      unsub2();
    }

    // === 2. [P2-04] Sub-field 3-way rebase (440x260: local height -> 300, remote width -> 580 => 580x300)
    //        + explicit irreconcilable conflict error + clean terminal eviction ===
    {
      const hexTok = (n: number) => n.toString(16).padStart(64, "0");
      const tok440x260 = hexTok(0x440260);
      const tok580x260 = hexTok(0x580260);
      const tok580x300 = hexTok(0x580300);
      const tok580x340 = hexTok(0x580340);
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = "t_r18_p204_subfield_rebase";
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const base = makeBase();
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
        concurrencyToken: tok440x260,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      const sentBodies: OpsCanvasSnapshotResponse["layout"][] = [];
      const errors: Array<{ code: string }> = [];
      let putCount = 0;
      let getPhase: "width580" | "height340" = "width580";

      const client = {
        api: {
          GET: () => {
            if (getPhase === "width580") {
              return Promise.resolve({
                data: {
                  ...base,
                  layout: {
                    ...base.layout,
                    groups: [
                      { ...base.layout.groups[0]!, height: 260, width: 580 },
                    ],
                  },
                  revision: "rev-r18-remote-580x260",
                },
                response: new Response(null, {
                  headers: { ETag: `"${tok580x260}"` },
                }),
              });
            }
            return Promise.resolve({
              data: {
                ...base,
                layout: {
                  ...base.layout,
                  groups: [
                    { ...base.layout.groups[0]!, height: 340, width: 580 },
                  ],
                },
                revision: "rev-r18-remote-580x340",
              },
              response: new Response(null, {
                headers: { ETag: `"${tok580x340}"` },
              }),
            });
          },
          PUT: (_path: string, opts: { body: unknown }) => {
            putCount += 1;
            const body = opts.body as OpsCanvasSnapshotResponse["layout"];
            sentBodies.push(body);
            if (putCount === 1 || putCount === 3) {
              return Promise.reject(new OpsCanvasLayoutConflictError());
            }
            return Promise.resolve({
              data: { ...body, updatedAt: "2026-12-29T15:02:00Z" },
              response: new Response(null, {
                headers: { ETag: `"${tok580x300}"` },
              }),
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];

      const ctx = {
        client,
        fallbackLens: "topology" as const,
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      };

      // Local height 260 -> 300 while remote changes ONLY width 440 -> 580!
      store.recordGroupSize("grp_zone", 440, 300);
      store.scheduleLayoutPut(ctx);
      await new Promise((r) => setTimeout(r, 20));

      expect(sentBodies.length).toBe(2);
      expect(sentBodies[1]!.groups[0]).toMatchObject({
        height: 300,
        id: "grp_zone",
        width: 580,
      });
      expect(errors.length).toBe(0);

      // Now irreconcilable conflict: local edits height 300 -> 320 while remote edits height 300 -> 340!
      getPhase = "height340";
      store.recordGroupSize("grp_zone", 580, 320);
      store.scheduleLayoutPut(ctx);
      await new Promise((r) => setTimeout(r, 20));

      // Must surface explicit OPS_CANVAS_LAYOUT_CONFLICT (never silent exit) & evict cleanly on unmount!
      expect(sentBodies.length).toBe(3);
      expect(errors).toEqual([{ code: "OPS_CANVAS_LAYOUT_CONFLICT" }]);
      unsub();
      await new Promise((r) => setTimeout(r, 15));
      expect(peekOpsCanvasTenantSyncStore(qc, tid)).toBeUndefined();
    }

    // === 3. [P2-05] Failed visibility GET during bounded PUT #1 + queued edit #2 (AND during 409 retry) ===
    {
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = "t_r18_p205_vis_500_recovery";
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const base = makeBase();
      commitAuthoritativeGet(store, qc, key, base);

      const putBodies: OpsCanvasSnapshotResponse["layout"][] = [];
      const putDeferreds: Array<{
        reject: (err: unknown) => void;
        resolve: (layout: OpsCanvasSnapshotResponse["layout"]) => void;
      }> = [];
      const getDeferreds: Array<{
        resolve: (snap: OpsCanvasSnapshotResponse) => void;
      }> = [];
      const client = {
        api: {
          GET: () =>
            new Promise((resolve) => {
              getDeferreds.push({ resolve: (data) => resolve({ data }) });
            }),
          PUT: (_path: string, opts: { body: unknown }) => {
            putBodies.push(opts.body as OpsCanvasSnapshotResponse["layout"]);
            return new Promise((resolve, reject) => {
              putDeferreds.push({
                reject,
                resolve: (data) => resolve({ data }),
              });
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];
      const ctx = {
        client,
        fallbackLens: "topology" as const,
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: () => {},
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      };

      // Trigger bounded escape for PUT #1 (x=940)
      store.markPendingResync();
      store.recordNodePos("task:t1", 940, 80);
      store.scheduleLayoutPut(ctx);
      await flushMicrotasks();
      for (let i = 0; i < 4; i += 1) {
        store.markPendingResync();
        getDeferreds[i]!.resolve({ ...base, revision: `rev-p205-esc-${i}` });
        await flushMicrotasks();
      }
      expect(putBodies.length).toBe(1);

      // While bounded PUT #1 is in flight, queue edit #2 (x=960) AND fail a covering visibility GET (500)!
      store.recordNodePos("task:t1", 960, 80);
      store.scheduleLayoutPut(ctx);
      const visFailTok = store.beginAuthoritativeSnapshotFetch();
      store.failAuthoritativeSnapshotFetch(visFailTok.fetchEpoch);
      store.endAuthoritativeSnapshotFetch(visFailTok.fetchEpoch);
      expect(store.isBlockedByResyncFailure()).toBe(true);

      // PUT #1 ACKs while resyncBlockedByFailure is true -> MUST NOT drop pendingPut!
      putDeferreds[0]!.resolve({
        ...putBodies[0]!,
        updatedAt: "2026-12-29T15:03:00Z",
      });
      await flushMicrotasks();
      expect(store.hasPendingPut()).toBe(true);
      expect(putBodies.length).toBe(1);

      // Subsequent authoritative GET succeeds -> clears block & auto-drains edit #2!
      commitAuthoritativeGet(store, qc, key, {
        ...base,
        layout: {
          ...base.layout,
          nodes: {
            "task:t1": { height: 144, width: 300, x: 940, y: 80 },
          },
        },
        revision: "rev-p205-recovery-ok",
      });
      await flushMicrotasks();
      expect(store.isBlockedByResyncFailure()).toBe(false);
      expect(putBodies.length).toBe(2);
      expect(putBodies[1]!.nodes["task:t1"]?.x).toBe(960);

      // Now verify the exact same ordering on a 409 retry: visibility GET fails 500 ->
      // PUT #2 returns 409 -> subsequent authoritative GET succeeds -> 409 rebase retry drains!
      store.markPendingResync();
      const visFail2 = store.beginAuthoritativeSnapshotFetch();
      store.failAuthoritativeSnapshotFetch(visFail2.fetchEpoch);
      store.endAuthoritativeSnapshotFetch(visFail2.fetchEpoch);
      expect(store.isBlockedByResyncFailure()).toBe(true);

      putDeferreds[1]!.reject(new OpsCanvasLayoutConflictError());
      await flushMicrotasks();
      expect(store.hasPendingPut()).toBe(true);
      expect(putBodies.length).toBe(2);

      commitAuthoritativeGet(store, qc, key, {
        ...base,
        layout: {
          ...base.layout,
          nodes: {
            "task:t1": { height: 144, width: 300, x: 940, y: 80 },
          },
        },
        revision: "rev-p205-409-recovery",
      });
      await flushMicrotasks();
      expect(putBodies.length).toBe(3);
      expect(putBodies[2]!.nodes["task:t1"]?.x).toBe(960);
      putDeferreds[2]!.resolve({
        ...putBodies[2]!,
        updatedAt: "2026-12-29T15:03:10Z",
      });
      await flushMicrotasks();
      unsub();
    }

    // === 4. [P3-2 & P3-02] Strict 5-attempt cap per edit generation (old-gen 409 does NOT charge new gen!) + preserved OPS_CANVAS_LAYOUT_CONFLICT + clean eviction ===
    {
      const hexTok = (n: number) => n.toString(16).padStart(64, "0");
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = "t_r18_p301_strict_5_attempts";
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const base = makeBase();
      commitAuthoritativeGet(store, qc, key, base);

      let totalPutAttempts = 0;
      const errors: Array<{ code: string }> = [];
      let injectNewEditOnAttempt3 = true;

      const client = {
        api: {
          GET: () =>
            Promise.resolve({
              data: { ...base, revision: `rev-409-loop-${totalPutAttempts}` },
              response: new Response(null, {
                headers: { ETag: `"${hexTok(0x100 + totalPutAttempts)}"` },
              }),
            }),
          PUT: () => {
            totalPutAttempts += 1;
            if (injectNewEditOnAttempt3 && totalPutAttempts === 3) {
              injectNewEditOnAttempt3 = false;
              // New user edit arrives mid-flight while old-gen attempt #3 is in flight ->
              // old-gen attempt #3's 409 MUST NOT charge an attempt against new edit gen 2!
              store.recordNodePos("task:t1", 985, 80);
            }
            return Promise.reject(new OpsCanvasLayoutConflictError());
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];

      store.recordNodePos("task:t1", 970, 80);
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });
      await new Promise((r) => setTimeout(r, 40));

      // Edit gen 1 ran 3 attempts (1, 2, 3); attempt 3's 409 is NOT charged against edit gen 2 ->
      // edit gen 2 receives its FULL 5 attempts (4, 5, 6, 7, 8) => total 8!
      expect(totalPutAttempts).toBe(8);
      expect(errors).toEqual([{ code: "OPS_CANVAS_LAYOUT_CONFLICT" }]);

      // Standalone edit with no mid-flight new edit hits EXACTLY 5 total attempts (1 initial + 4 retries)!
      totalPutAttempts = 0;
      errors.length = 0;
      store.recordNodePos("task:t1", 995, 80);
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });
      await new Promise((r) => setTimeout(r, 40));

      expect(totalPutAttempts).toBe(5);
      expect(errors).toEqual([{ code: "OPS_CANVAS_LAYOUT_CONFLICT" }]);
      unsub();
      await new Promise((r) => setTimeout(r, 15));
      expect(peekOpsCanvasTenantSyncStore(qc, tid)).toBeUndefined();
    }
  });

  it("[R19: P2-1, P2-4, P2-5, P2-6, P2-7, P3-3] preserves weak ETag strength, forces refresh on unknown provenance & missing ETag after tokenized, protects ACK ETag binding, surfaces pre-409/partial/delete-vs-edit conflicts, caps recovery GET resync seq to start, and cleans up 400/413 server rejections", async () => {
    const hexTok = (n: number) => n.toString(16).padStart(64, "0");
    const makeBase = (): OpsCanvasSnapshotResponse => ({
      conflicts: [],
      edges: [],
      generatedAt: "2026-12-29T17:00:00Z",
      layout: {
        groups: [
          {
            height: 260,
            id: "grp_zone",
            label: "Zone",
            nodeIds: ["task:t1"],
            width: 440,
            x: 40,
            y: 40,
          },
        ],
        nodes: {
          "task:t1": { height: 144, width: 300, x: 100, y: 80 },
        },
        updatedAt: "2026-12-29T17:00:00Z",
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
          updatedAt: "2026-12-29T17:00:00Z",
        },
      ],
      queueRules: [],
      revision: "rev-r19-base",
      zones: [],
    });

    // === 1. [P2-1] Weak ETag W/"<64-hex>" is NEVER stripped/promoted to strong expectedConcurrencyToken ===
    {
      const weakToken = hexTok(0xabc1);
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = "t_r19_p21_weak_etag";
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const base = makeBase();
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
        etagState: { kind: "weak", raw: `W/"${weakToken}"` },
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      let putCalls = 0;
      const errors: Array<{ code: string }> = [];
      const client = {
        api: {
          GET: () =>
            Promise.resolve({
              data: base,
              response: new Response(null, {
                headers: { ETag: `W/"${weakToken}"` },
              }),
            }),
          PUT: () => {
            putCalls += 1;
            return Promise.resolve({ data: base.layout });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];

      store.recordNodePos("task:t1", 920, 80);
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });
      await new Promise((r) => setTimeout(r, 25));

      expect(putCalls).toBe(0);
      expect(errors).toEqual([{ code: "OPS_CANVAS_PRECONDITION_UNRESOLVED" }]);
      unsub();
      await new Promise((r) => setTimeout(r, 15));
      expect(peekOpsCanvasTenantSyncStore(qc, tid)).toBeUndefined();
    }

    // === 2. [P2-4] Cold hydrated Query (everTokenized=false) forces guarded GET first + tokenized server missing ETag never downgrades to tokenless ===
    {
      const tokFresh = hexTok(0x2401);
      const tokAfterPut = hexTok(0x2402);
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = "t_r19_p24_unknown_provenance";
      const key = opsCanvasSnapshotQueryKey(tid);
      const base = makeBase();
      // Hydrate Query cache directly via setQueryData WITHOUT any authoritative GET!
      qc.setQueryData(key, base);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      store.hydrateIfUnseeded(base);

      let getCalls = 0;
      let omitETagOnGet = false;
      const sentBodies: Array<Record<string, unknown>> = [];
      const errors: Array<{ code: string }> = [];
      const client = {
        api: {
          GET: () => {
            getCalls += 1;
            const liveSnap =
              qc.getQueryData<OpsCanvasSnapshotResponse>(key) ?? base;
            return Promise.resolve({
              data: {
                ...(omitETagOnGet ? liveSnap : base),
                revision: `rev-r19-get-${getCalls}`,
              },
              response: omitETagOnGet
                ? new Response(null)
                : new Response(null, { headers: { ETag: `"${tokFresh}"` } }),
            });
          },
          PUT: (_path: string, opts: { body: unknown }) => {
            const body = opts.body as Record<string, unknown>;
            sentBodies.push(body);
            return Promise.resolve({
              data: {
                ...(body as unknown as OpsCanvasSnapshotResponse["layout"]),
                updatedAt: "2026-12-29T17:01:00Z",
              },
              response: new Response(null, {
                headers: { ETag: `"${tokAfterPut}"` },
              }),
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];

      // (a) Cold hydrated cache -> MUST run guarded GET BEFORE PUT #1 (0 unconditional PUTs!)
      store.recordNodePos("task:t1", 950, 80);
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });
      await new Promise((r) => setTimeout(r, 25));
      expect(getCalls).toBe(1);
      expect(sentBodies.length).toBe(1);
      expect(sentBodies[0]!.expectedConcurrencyToken).toBe(tokFresh);
      expect(errors).toEqual([]);

      // (b) Now server is confirmed tokenized -> a subsequent GET unexpectedly omits ETag ->
      //     MUST NOT downgrade to unconditional "tokenless" PUT!
      omitETagOnGet = true;
      const tDrop = store.beginAuthoritativeSnapshotFetch();
      const normDrop = store.ingestAuthoritativeSnapshot(
        {
          ...base,
          layout: {
            ...base.layout,
            nodes: { "task:t1": { height: 144, width: 300, x: 950, y: 80 } },
          },
          revision: "rev-r19-missing-etag",
        },
        tDrop,
        { etagState: { kind: "absent" } },
      );
      store.endAuthoritativeSnapshotFetch(tDrop.fetchEpoch);
      qc.setQueryData(key, normDrop);

      store.recordNodePos("task:t1", 965, 80);
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });
      await new Promise((r) => setTimeout(r, 25));
      expect(getCalls).toBe(2);
      expect(sentBodies.length).toBe(1); // 0 unconditional PUTs!
      expect(errors).toEqual([{ code: "OPS_CANVAS_PRECONDITION_UNRESOLVED" }]);
      unsub();
    }

    // === 3. [P2-5] PUT ACK retaining a newer concurrent remote override NEVER binds older PUT ETag ===
    {
      const tokInit = hexTok(0x2501);
      const tokOlderPut = hexTok(0x2502);
      const tokFreshAfterOverride = hexTok(0x2503);
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = "t_r19_p25_ack_etag_guard";
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const base = makeBase();
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
        concurrencyToken: tokInit,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      let getCount = 0;
      const sentBodies: Array<Record<string, unknown>> = [];
      let resolvePut1!: (res: {
        data: OpsCanvasSnapshotResponse["layout"];
        response: Response;
      }) => void;
      const client = {
        api: {
          GET: () => {
            getCount += 1;
            return Promise.resolve({
              data: {
                ...base,
                layout: {
                  ...base.layout,
                  groups: [{ ...base.layout.groups[0]!, width: 610 }],
                  nodes: {
                    "task:t1": { height: 144, width: 300, x: 910, y: 80 },
                  },
                },
                revision: "rev-r19-after-override-get",
              },
              response: new Response(null, {
                headers: { ETag: `"${tokFreshAfterOverride}"` },
              }),
            });
          },
          PUT: (_path: string, opts: { body: unknown }) => {
            const body = opts.body as Record<string, unknown>;
            sentBodies.push(body);
            if (sentBodies.length === 1) {
              return new Promise((resolve) => {
                resolvePut1 = resolve;
              });
            }
            return Promise.resolve({
              data: {
                ...(body as unknown as OpsCanvasSnapshotResponse["layout"]),
                updatedAt: "2026-12-29T17:02:00Z",
              },
              response: new Response(null, {
                headers: { ETag: `"${hexTok(0x2504)}"` },
              }),
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];

      const ctx = {
        client,
        fallbackLens: "topology" as const,
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: () => {},
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      };

      store.recordNodePos("task:t1", 910, 80);
      store.scheduleLayoutPut(ctx);
      await flushMicrotasks();
      expect(sentBodies.length).toBe(1);

      // While PUT #1 is in flight, a newer remote override changes grp_zone width to 610 in cache!
      const remote610: OpsCanvasSnapshotResponse = {
        ...base,
        layout: {
          ...base.layout,
          groups: [{ ...base.layout.groups[0]!, width: 610 }],
        },
        revision: "rev-r19-remote-610",
      };
      qc.setQueryData(key, remote610);

      // PUT #1 ACKs with older layout (width 440) and tokOlderPut -> reconciledLayout retains width 610,
      // so tokOlderPut MUST NOT be bound to the retained width-610 cache!
      resolvePut1({
        data: {
          ...(sentBodies[0]! as unknown as OpsCanvasSnapshotResponse["layout"]),
          updatedAt: "2026-12-29T17:01:30Z",
        },
        response: new Response(null, {
          headers: { ETag: `"${tokOlderPut}"` },
        }),
      });
      await flushMicrotasks();
      expect(store.getLastAcceptedConcurrencyToken()).toBeNull();

      // Next edit forces guarded refresh GET to acquire tokFreshAfterOverride instead of sending tokOlderPut!
      store.recordNodePos("task:t1", 930, 80);
      store.scheduleLayoutPut(ctx);
      await new Promise((r) => setTimeout(r, 25));
      expect(getCount).toBe(1);
      expect(sentBodies.length).toBe(2);
      expect(sentBodies[1]!.expectedConcurrencyToken).toBe(
        tokFreshAfterOverride,
      );
      unsub();
    }

    // === 4. [P2-6 (a), (b), (c)] Pre-409 visibility GET override, partial conflict, and delete-vs-edit conflict ===
    {
      // (a) Visibility GET overrides local height BEFORE 409 -> MUST report OPS_CANVAS_LAYOUT_CONFLICT!
      const qcA = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tidA = "t_r19_p26a_vis_override_before_409";
      const keyA = opsCanvasSnapshotQueryKey(tidA);
      const storeA = getOpsCanvasTenantSyncStore(qcA, tidA);
      const unsubA = storeA.subscribe(() => {});
      const baseA = makeBase();
      const t0A = storeA.beginAuthoritativeSnapshotFetch();
      const norm0A = storeA.ingestAuthoritativeSnapshot(baseA, t0A, {
        concurrencyToken: hexTok(0x26a0),
      });
      storeA.endAuthoritativeSnapshotFetch(t0A.fetchEpoch);
      qcA.setQueryData(keyA, norm0A);

      let rejectPutA!: (err: unknown) => void;
      const errorsA: Array<{ code: string }> = [];
      let putCallsA = 0;
      const remoteH340: OpsCanvasSnapshotResponse = {
        ...baseA,
        layout: {
          ...baseA.layout,
          groups: [{ ...baseA.layout.groups[0]!, height: 340 }],
        },
        revision: "rev-p26a-h340",
      };
      const clientA = {
        api: {
          GET: () =>
            Promise.resolve({
              data: remoteH340,
              response: new Response(null, {
                headers: { ETag: `"${hexTok(0x26a1)}"` },
              }),
            }),
          PUT: () => {
            putCallsA += 1;
            return new Promise((_resolve, reject) => {
              rejectPutA = reject;
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];

      storeA.recordGroupSize("grp_zone", 440, 300);
      storeA.scheduleLayoutPut({
        client: clientA,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err) => errorsA.push(err),
        queryClient: qcA,
        stageSize: { height: 800, width: 1200 },
      });
      await flushMicrotasks();
      // Visibility GET arrives while PUT #1 is in flight and overrides height -> 340!
      const visT = storeA.beginAuthoritativeSnapshotFetch();
      const visNorm = storeA.ingestAuthoritativeSnapshot(remoteH340, visT, {
        concurrencyToken: hexTok(0x26a1),
      });
      storeA.endAuthoritativeSnapshotFetch(visT.fetchEpoch);
      qcA.setQueryData(keyA, visNorm);
      // Now PUT #1 rejects 409 -> rebase has 0 surviving deltas -> MUST report conflict!
      rejectPutA(new OpsCanvasLayoutConflictError());
      await new Promise((r) => setTimeout(r, 25));
      expect(putCallsA).toBe(1);
      expect(errorsA).toEqual([{ code: "OPS_CANVAS_LAYOUT_CONFLICT" }]);
      unsubA();
      await new Promise((r) => setTimeout(r, 15));
      expect(peekOpsCanvasTenantSyncStore(qcA, tidA)).toBeUndefined();

      // (b) Partial conflict: local edits BOTH width (440->520) AND height (260->300),
      //     remote edits width (440->580) -> MUST report OPS_CANVAS_LAYOUT_CONFLICT AND commit 580x300!
      const qcB = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tidB = "t_r19_p26b_partial_conflict";
      const keyB = opsCanvasSnapshotQueryKey(tidB);
      const storeB = getOpsCanvasTenantSyncStore(qcB, tidB);
      const unsubB = storeB.subscribe(() => {});
      const baseB = makeBase();
      const t0B = storeB.beginAuthoritativeSnapshotFetch();
      const norm0B = storeB.ingestAuthoritativeSnapshot(baseB, t0B, {
        concurrencyToken: hexTok(0x26b0),
      });
      storeB.endAuthoritativeSnapshotFetch(t0B.fetchEpoch);
      qcB.setQueryData(keyB, norm0B);

      const sentB: OpsCanvasSnapshotResponse["layout"][] = [];
      const errorsB: Array<{ code: string }> = [];
      const clientB = {
        api: {
          GET: () =>
            Promise.resolve({
              data: {
                ...baseB,
                layout: {
                  ...baseB.layout,
                  groups: [
                    { ...baseB.layout.groups[0]!, height: 260, width: 580 },
                  ],
                },
                revision: "rev-p26b-w580",
              },
              response: new Response(null, {
                headers: { ETag: `"${hexTok(0x26b1)}"` },
              }),
            }),
          PUT: (_path: string, opts: { body: unknown }) => {
            const body = opts.body as OpsCanvasSnapshotResponse["layout"];
            sentB.push(body);
            if (sentB.length === 1) {
              return Promise.reject(new OpsCanvasLayoutConflictError());
            }
            return Promise.resolve({
              data: { ...body, updatedAt: "2026-12-29T17:03:00Z" },
              response: new Response(null, {
                headers: { ETag: `"${hexTok(0x26b2)}"` },
              }),
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];

      storeB.recordGroupSize("grp_zone", 520, 300);
      storeB.scheduleLayoutPut({
        client: clientB,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err) => errorsB.push(err),
        queryClient: qcB,
        stageSize: { height: 800, width: 1200 },
      });
      await new Promise((r) => setTimeout(r, 25));
      expect(sentB.length).toBe(2);
      expect(sentB[1]!.groups[0]).toMatchObject({
        height: 300,
        id: "grp_zone",
        width: 580,
      });
      expect(errorsB).toEqual([{ code: "OPS_CANVAS_LAYOUT_CONFLICT" }]);
      unsubB();

      // (c) Delete-vs-edit conflict: local deletes grp_zone while remote renames it ->
      //     MUST abort deletion, preserve remotely renamed group, report OPS_CANVAS_LAYOUT_CONFLICT, and evict cleanly!
      const qcC = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tidC = "t_r19_p26c_delete_vs_edit";
      const keyC = opsCanvasSnapshotQueryKey(tidC);
      const storeC = getOpsCanvasTenantSyncStore(qcC, tidC);
      const unsubC = storeC.subscribe(() => {});
      const baseC = makeBase();
      const t0C = storeC.beginAuthoritativeSnapshotFetch();
      const norm0C = storeC.ingestAuthoritativeSnapshot(baseC, t0C, {
        concurrencyToken: hexTok(0x26c0),
      });
      storeC.endAuthoritativeSnapshotFetch(t0C.fetchEpoch);
      qcC.setQueryData(keyC, norm0C);

      let putCallsC = 0;
      const errorsC: Array<{ code: string }> = [];
      const clientC = {
        api: {
          GET: () =>
            Promise.resolve({
              data: {
                ...baseC,
                layout: {
                  ...baseC.layout,
                  groups: [
                    { ...baseC.layout.groups[0]!, label: "Renamed Remotely" },
                  ],
                },
                revision: "rev-p26c-renamed",
              },
              response: new Response(null, {
                headers: { ETag: `"${hexTok(0x26c1)}"` },
              }),
            }),
          PUT: () => {
            putCallsC += 1;
            return Promise.reject(new OpsCanvasLayoutConflictError());
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];

      storeC.recordGroupDelete("grp_zone");
      storeC.scheduleLayoutPut({
        client: clientC,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err) => errorsC.push(err),
        queryClient: qcC,
        stageSize: { height: 800, width: 1200 },
      });
      await new Promise((r) => setTimeout(r, 25));
      expect(putCallsC).toBe(1); // 0 destructive retry PUT!
      expect(errorsC).toEqual([{ code: "OPS_CANVAS_LAYOUT_CONFLICT" }]);
      expect(
        qcC.getQueryData<OpsCanvasSnapshotResponse>(keyC)?.layout.groups[0]
          ?.label,
      ).toBe("Renamed Remotely");
      unsubC();
      await new Promise((r) => setTimeout(r, 15));
      expect(peekOpsCanvasTenantSyncStore(qcC, tidC)).toBeUndefined();
    }

    // === 5. [P2-7] Recovery GET `e` MUST NOT consume a newer layout SSE arriving after `e` started ===
    {
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = "t_r19_p27_recovery_seq_cap";
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const base = makeBase();
      commitAuthoritativeGet(store, qc, key, base);

      const putBodies: OpsCanvasSnapshotResponse["layout"][] = [];
      const getQueue: Array<{
        resolve: (snap: OpsCanvasSnapshotResponse) => void;
      }> = [];
      const client = {
        api: {
          GET: () =>
            new Promise((resolve) => {
              getQueue.push({ resolve: (data) => resolve({ data }) });
            }),
          PUT: (_path: string, opts: { body: unknown }) => {
            const body = opts.body as OpsCanvasSnapshotResponse["layout"];
            putBodies.push(body);
            return Promise.resolve({
              data: { ...body, updatedAt: "2026-12-29T17:04:00Z" },
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];

      // Arm failure guard while user edit 950 is queued
      store.markPendingResync();
      const failT = store.beginAuthoritativeSnapshotFetch();
      store.failAuthoritativeSnapshotFetch(failT.fetchEpoch);
      store.endAuthoritativeSnapshotFetch(failT.fetchEpoch);
      expect(store.isBlockedByResyncFailure()).toBe(true);

      store.recordNodePos("task:t1", 950, 80);
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: () => {},
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });
      await flushMicrotasks();
      expect(putBodies.length).toBe(0);

      // Recovery GET `e` starts BEFORE a newer layout SSE (580) arrives!
      const recTok = store.beginAuthoritativeSnapshotFetch();
      // Newer layout SSE arrives while recovery GET `e` is in flight -> bumps genuineResyncRequestedSeq!
      store.markPendingResync();

      // Recovery GET `e` resolves with stale width 440 -> clears failure guard,
      // MUST NOT consume the newer SSE, MUST NOT send premature 950/440 PUT,
      // and triggers GET `e+1`!
      const recNorm = store.ingestAuthoritativeSnapshot(
        { ...base, revision: "rev-p27-recovery-440" },
        recTok,
      );
      store.endAuthoritativeSnapshotFetch(recTok.fetchEpoch);
      qc.setQueryData(key, recNorm);
      await flushMicrotasks();

      expect(store.isBlockedByResyncFailure()).toBe(false);
      expect(putBodies.length).toBe(0);
      expect(getQueue.length).toBe(1);

      // GET `e+1` returns width 580 -> PUT commits 950/580!
      getQueue[0]!.resolve({
        ...base,
        layout: {
          ...base.layout,
          groups: [{ ...base.layout.groups[0]!, width: 580 }],
        },
        revision: "rev-p27-fresh-580",
      });
      await flushMicrotasks();
      expect(putBodies.length).toBe(1);
      expect(putBodies[0]!.nodes["task:t1"]?.x).toBe(950);
      expect(putBodies[0]!.groups[0]?.width).toBe(580);
      unsub();
    }

    // === 6. [P3-3] Server 400 / 413 terminal rejections clear rejected deltas, flush non-layout refresh, and evict with 0 listeners ===
    {
      for (const errCase of [
        { code: "OPS_CANVAS_LAYOUT_LIMIT_EXCEEDED", status: 400 },
        { code: "OPS_CANVAS_PAYLOAD_TOO_LARGE", status: 413 },
      ]) {
        const qc = new QueryClient({
          defaultOptions: { queries: { gcTime: 60_000, retry: false } },
        });
        const tid = `t_r19_p33_server_${errCase.status}`;
        const key = opsCanvasSnapshotQueryKey(tid);
        const store = getOpsCanvasTenantSyncStore(qc, tid);
        const unsub = store.subscribe(() => {});
        const base = makeBase();
        commitAuthoritativeGet(store, qc, key, base);

        const errors: Array<{ code: string }> = [];
        const invalidateSpy = vi.spyOn(qc, "invalidateQueries");
        const client = {
          api: {
            GET: () => Promise.resolve({ data: base }),
            PUT: () => {
              store.markPendingNonLayoutRefresh();
              const err = Object.assign(new Error(errCase.code), {
                code: errCase.code,
                status: errCase.status,
              });
              return Promise.reject(err);
            },
          },
        } as unknown as Parameters<
          OpsCanvasTenantSyncStore["scheduleLayoutPut"]
        >[0]["client"];

        store.recordNodePos("task:t1", 940, 80);
        store.scheduleLayoutPut({
          client,
          fallbackLens: "topology",
          fallbackViewport: { x: 0, y: 0, zoom: 1 },
          onError: (err) => errors.push(err),
          queryClient: qc,
          stageSize: { height: 800, width: 1200 },
        });
        await new Promise((r) => setTimeout(r, 25));

        expect(errors).toEqual([{ code: errCase.code }]);
        expect(invalidateSpy).toHaveBeenCalledWith({
          exact: true,
          queryKey: key,
        });
        unsub();
        await new Promise((r) => setTimeout(r, 15));
        expect(peekOpsCanvasTenantSyncStore(qc, tid)).toBeUndefined();
        const cacheListeners = (
          qc.getQueryCache() as unknown as { readonly listeners: Set<unknown> }
        ).listeners;
        expect(cacheListeners.size).toBe(0);
      }
    }
  });

  it("[R20: P2-01, P2-03, P2-04, P2-06, P2-07, P2-08] preserves newer queued edit B on terminal rejection of A, isolates detached GET provenance & revalidates before projection, records first strong PUT capability on retained layout, preserves newer group color & ETag_2 on delayed ACK, reports visibility-delete & guarded pre-PUT partial conflicts, and advances queued delete baseGroup across create/rename ACKs", async () => {
    const hexTok = (n: number) => n.toString(16).padStart(64, "0");
    const makeBase = (): OpsCanvasSnapshotResponse => ({
      conflicts: [],
      edges: [],
      generatedAt: "2026-12-29T18:00:00Z",
      layout: {
        groups: [
          {
            color: "#111111",
            height: 260,
            id: "grp_zone",
            label: "Zone",
            nodeIds: ["task:t1"],
            width: 440,
            x: 40,
            y: 40,
          },
        ],
        nodes: {
          "task:t1": { height: 144, width: 300, x: 100, y: 80 },
        },
        updatedAt: "2026-12-29T18:00:00Z",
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
          updatedAt: "2026-12-29T18:00:00Z",
        },
      ],
      queueRules: [],
      revision: "rev-r20-base",
      zones: [],
    });

    // === 1. [R20 P2-01] Terminal 400/413/422 rejection on PUT A prunes ONLY A (<= flushedOpId) and dispatches surviving queued edit B ===
    for (const errCase of [
      { code: "OPS_CANVAS_LAYOUT_LIMIT_EXCEEDED", status: 400 },
      { code: "OPS_CANVAS_PAYLOAD_TOO_LARGE", status: 413 },
      { code: "INVALID_REQUEST", status: 422 },
    ]) {
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = `t_r20_p201_surviving_b_${errCase.status}`;
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const base = makeBase();
      commitAuthoritativeGet(store, qc, key, base);

      const sentBodies: OpsCanvasSnapshotResponse["layout"][] = [];
      const errors: Array<{ code: string }> = [];
      let rejectPutA!: (err: unknown) => void;
      const client = {
        api: {
          GET: () => Promise.resolve({ data: base }),
          PUT: (_path: string, opts: { body: unknown }) => {
            const body = opts.body as OpsCanvasSnapshotResponse["layout"];
            sentBodies.push(body);
            if (sentBodies.length === 1) {
              return new Promise((_resolve, reject) => {
                rejectPutA = reject;
              });
            }
            return Promise.resolve({
              data: { ...body, updatedAt: "2026-12-29T18:01:00Z" },
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];
      const ctx = {
        client,
        fallbackLens: "topology" as const,
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      };

      // Edit A starts PUT #1 (task:t1 x -> 910)
      store.recordNodePos("task:t1", 910, 80);
      store.scheduleLayoutPut(ctx);
      await flushMicrotasks();
      expect(sentBodies.length).toBe(1);

      // Edit B queues behind PUT #1 on independent group height (260 -> 330)
      store.recordGroupSize("grp_zone", 440, 330);
      store.scheduleLayoutPut(ctx);

      // PUT A rejects with terminal 400/413/422 -> A is pruned (x reverts to 100), B survives and dispatches!
      rejectPutA(
        Object.assign(new Error(errCase.code), {
          code: errCase.code,
          status: errCase.status,
        }),
      );
      await new Promise((r) => setTimeout(r, 25));

      expect(errors).toEqual([{ code: errCase.code }]);
      expect(sentBodies.length).toBe(2);
      expect(sentBodies[1]!.nodes["task:t1"]?.x).toBe(100); // A pruned
      expect(sentBodies[1]!.groups[0]?.height).toBe(330); // B survived and committed!
      unsub();
    }

    // === 2. [R20 P2-03] Detached guarded GET without existing Query data MUST NOT leak token onto later unrelated setQueryData + post-resync projection revalidates live cache ===
    {
      const tokDetached = hexTok(0x2031);
      const tokFreshAfterUnrelated = hexTok(0x2032);
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = "t_r20_p203_detached_get_and_revalidate";
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const base = makeBase();

      let getCalls = 0;
      const sentBodies: Array<Record<string, unknown>> = [];
      const getDeferreds: Array<{
        resolve: (res: {
          data: OpsCanvasSnapshotResponse;
          response: Response;
        }) => void;
      }> = [];
      const client = {
        api: {
          GET: () => {
            getCalls += 1;
            return new Promise((resolve) => {
              getDeferreds.push({ resolve });
            });
          },
          PUT: (_path: string, opts: { body: unknown }) => {
            const body = opts.body as Record<string, unknown>;
            sentBodies.push(body);
            return Promise.resolve({
              data: {
                ...(body as unknown as OpsCanvasSnapshotResponse["layout"]),
                updatedAt: "2026-12-29T18:02:00Z",
              },
              response: new Response(null, {
                headers: { ETag: `"${hexTok(0x2039)}"` },
              }),
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];
      const ctx = {
        client,
        fallbackLens: "topology" as const,
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: () => {},
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      };

      // (a) Run guarded standalone resync when QueryCache has NO entry (`undefined`).
      //     Trigger via blocked-resync mount recovery so 0 PUTs are queued.
      //     Then insert an UNRELATED snapshot via setQueryData -> MUST NOT inherit tokDetached!
      store.markPendingResync();
      const tDetachedFail = store.beginAuthoritativeSnapshotFetch();
      store.failAuthoritativeSnapshotFetch(tDetachedFail.fetchEpoch);
      store.recoverBlockedResyncOnMount(ctx);
      await flushMicrotasks();
      expect(getCalls).toBe(1);
      getDeferreds[0]!.resolve({
        data: { ...base, revision: "rev-detached-get" },
        response: new Response(null, {
          headers: { ETag: `"${tokDetached}"` },
        }),
      });
      await flushMicrotasks();
      expect(sentBodies.length).toBe(0);

      // Unrelated external cache write AFTER detached GET completes
      const unrelatedSnap: OpsCanvasSnapshotResponse = {
        ...base,
        layout: {
          ...base.layout,
          groups: [{ ...base.layout.groups[0]!, width: 510 }],
        },
        revision: "rev-unrelated-external",
      };
      qc.setQueryData(key, unrelatedSnap);

      // Drag triggers guarded refresh GET #2 (NEVER sends tokDetached on unrelatedSnap!)
      store.recordNodePos("task:t1", 920, 80);
      store.scheduleLayoutPut(ctx);
      await flushMicrotasks();
      expect(getCalls).toBe(2);
      expect(sentBodies.length).toBe(0);

      // (b) External setQueryData mutates cache right as resync GET #2 resolves
      //     (before drainLayoutPutQueue resumes from await) -> post-resync
      //     revalidation detects mismatch and forces GET #3 BEFORE PUT!
      const tokAfterMidResyncExternal = hexTok(0x2033);
      const midExternalSnap: OpsCanvasSnapshotResponse = {
        ...unrelatedSnap,
        layout: {
          ...unrelatedSnap.layout,
          groups: [{ ...unrelatedSnap.layout.groups[0]!, width: 525 }],
        },
        revision: "rev-mid-resync-external",
      };
      getDeferreds[1]!.resolve({
        data: { ...unrelatedSnap, revision: "rev-get-2" },
        response: new Response(null, {
          headers: { ETag: `"${tokFreshAfterUnrelated}"` },
        }),
      });
      // Synchronously replace cache with external snapshot right after GET #2 settles!
      queueMicrotask(() => {
        qc.setQueryData(key, midExternalSnap);
      });
      await flushMicrotasks();
      expect(getCalls).toBe(3);
      expect(sentBodies.length).toBe(0);
      getDeferreds[2]!.resolve({
        data: { ...midExternalSnap, revision: "rev-get-3" },
        response: new Response(null, {
          headers: { ETag: `"${tokAfterMidResyncExternal}"` },
        }),
      });
      await flushMicrotasks();
      expect(sentBodies.length).toBe(1);
      expect(sentBodies[0]!.expectedConcurrencyToken).toBe(
        tokAfterMidResyncExternal,
      );
      unsub();
    }

    // === 3. [R20 P2-04] Starting from confirmed tokenless state, first strong PUT ETag during retained newer layout MUST record everTokenized ===
    {
      const tokFirstStrong = hexTok(0x2041);
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = "t_r20_p204_first_strong_put_capability";
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const base = makeBase();
      // Start in confirmed tokenless state (no ETag on initial GET)
      commitAuthoritativeGet(store, qc, key, base);

      const sentBodies: Array<Record<string, unknown>> = [];
      const errors: Array<{ code: string }> = [];
      let resolvePut1!: (res: {
        data: OpsCanvasSnapshotResponse["layout"];
        response: Response;
      }) => void;
      const client = {
        api: {
          GET: () =>
            // Subsequent GET unexpectedly omits ETag (returns current layout without conflict)!
            Promise.resolve({
              data: {
                ...(qc.getQueryData<OpsCanvasSnapshotResponse>(key) ?? base),
                revision: "rev-p204-no-etag-get",
              },
              response: new Response(null),
            }),
          PUT: (_path: string, opts: { body: unknown }) => {
            const body = opts.body as Record<string, unknown>;
            sentBodies.push(body);
            return new Promise((resolve) => {
              resolvePut1 = resolve;
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];
      const ctx = {
        client,
        fallbackLens: "topology" as const,
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      };

      store.recordNodePos("task:t1", 910, 80);
      store.scheduleLayoutPut(ctx);
      await flushMicrotasks();
      expect(sentBodies.length).toBe(1);

      // Newer remote layout arrives while PUT #1 is in flight (width 600)
      qc.setQueryData(key, {
        ...base,
        layout: {
          ...base.layout,
          groups: [{ ...base.layout.groups[0]!, width: 600 }],
        },
        revision: "rev-p204-newer-600",
      });

      // PUT #1 ACKs with FIRST strong ETag while retained cache keeps width 600 ->
      // MUST record everTokenized = true so subsequent missing-ETag GET NEVER reverts to tokenless!
      resolvePut1({
        data: {
          ...(sentBodies[0]! as unknown as OpsCanvasSnapshotResponse["layout"]),
          updatedAt: "2026-12-29T18:03:00Z",
        },
        response: new Response(null, {
          headers: { ETag: `"${tokFirstStrong}"` },
        }),
      });
      await flushMicrotasks();

      // Next edit runs guarded GET (which omits ETag) -> MUST refuse unconditional PUT!
      store.recordNodePos("task:t1", 930, 80);
      store.scheduleLayoutPut(ctx);
      await new Promise((r) => setTimeout(r, 25));
      expect(sentBodies.length).toBe(1); // 0 unconditional PUTs!
      expect(errors).toEqual([{ code: "OPS_CANVAS_PRECONDITION_UNRESOLVED" }]);
      unsub();
    }

    // === 4. [R20 P2-06] Delayed PUT ACK preserves newer group color AND retains ETag_2 (never overwritten by stale ETag_1) ===
    {
      const tok0 = hexTok(0x2060);
      const tokPut1Stale = hexTok(0x2061);
      const tokColor2 = hexTok(0x2062);
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = "t_r20_p206_delayed_ack_group_color";
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const base = makeBase();
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      let resolvePut1!: (res: {
        data: OpsCanvasSnapshotResponse["layout"];
        response: Response;
      }) => void;
      const sentBodies: Array<Record<string, unknown>> = [];
      const client = {
        api: {
          GET: () => Promise.resolve({ data: base }),
          PUT: (_path: string, opts: { body: unknown }) => {
            sentBodies.push(opts.body as Record<string, unknown>);
            return new Promise((resolve) => {
              resolvePut1 = resolve;
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];

      // Start node-move PUT #1 (task:t1 x -> 915, group color still #111111)
      store.recordNodePos("task:t1", 915, 80);
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: () => {},
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });
      await flushMicrotasks();
      expect(sentBodies.length).toBe(1);

      // Newer authoritative GET arrives BEFORE PUT #1 ACK: reflects x=915 AND newer group color "#22CC88" + ETag_2!
      const t2 = store.beginAuthoritativeSnapshotFetch();
      const snapColor2: OpsCanvasSnapshotResponse = {
        ...base,
        layout: {
          ...base.layout,
          groups: [{ ...base.layout.groups[0]!, color: "#22CC88" }],
          nodes: {
            "task:t1": { height: 144, width: 300, x: 915, y: 80 },
          },
        },
        revision: "rev-p206-color-2",
      };
      const norm2 = store.ingestAuthoritativeSnapshot(snapColor2, t2, {
        concurrencyToken: tokColor2,
      });
      store.endAuthoritativeSnapshotFetch(t2.fetchEpoch);
      qc.setQueryData(key, norm2);

      // Delayed PUT #1 ACK arrives with OLD color "#111111" & stale ETag_1!
      resolvePut1({
        data: {
          ...(sentBodies[0]! as unknown as OpsCanvasSnapshotResponse["layout"]),
          updatedAt: "2026-12-29T18:04:00Z",
        },
        response: new Response(null, {
          headers: { ETag: `"${tokPut1Stale}"` },
        }),
      });
      await flushMicrotasks();

      // Cache MUST retain newer color "#22CC88" AND retain ETag_2 (NEVER tokPut1Stale)!
      expect(
        qc.getQueryData<OpsCanvasSnapshotResponse>(key)?.layout.groups[0]
          ?.color,
      ).toBe("#22CC88");
      expect(store.getLastAcceptedConcurrencyToken()).toBe(tokColor2);
      unsub();
    }

    // === 5. [R20 P2-07 (a) & (b)] In-flight rename + visibility GET group deletion + guarded pre-PUT partial discard ===
    {
      // (a) In-flight rename + visibility GET showing group deleted -> subsequent 409 MUST report OPS_CANVAS_LAYOUT_CONFLICT!
      const qcA = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tidA = "t_r20_p207a_inflight_rename_vis_delete";
      const keyA = opsCanvasSnapshotQueryKey(tidA);
      const storeA = getOpsCanvasTenantSyncStore(qcA, tidA);
      const unsubA = storeA.subscribe(() => {});
      const baseA = makeBase();
      const t0A = storeA.beginAuthoritativeSnapshotFetch();
      const norm0A = storeA.ingestAuthoritativeSnapshot(baseA, t0A, {
        concurrencyToken: hexTok(0x2070),
      });
      storeA.endAuthoritativeSnapshotFetch(t0A.fetchEpoch);
      qcA.setQueryData(keyA, norm0A);

      let rejectPutA!: (err: unknown) => void;
      const errorsA: Array<{ code: string }> = [];
      const deletedGroupSnap: OpsCanvasSnapshotResponse = {
        ...baseA,
        layout: { ...baseA.layout, groups: [] },
        revision: "rev-p207a-deleted",
      };
      const clientA = {
        api: {
          GET: () =>
            Promise.resolve({
              data: deletedGroupSnap,
              response: new Response(null, {
                headers: { ETag: `"${hexTok(0x2071)}"` },
              }),
            }),
          PUT: () =>
            new Promise((_resolve, reject) => {
              rejectPutA = reject;
            }),
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];

      storeA.recordGroupLabel("grp_zone", "Local Rename");
      storeA.scheduleLayoutPut({
        client: clientA,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err) => errorsA.push(err),
        queryClient: qcA,
        stageSize: { height: 800, width: 1200 },
      });
      await flushMicrotasks();

      // Visibility GET arrives while rename PUT is in flight showing grp_zone deleted remotely!
      const visT = storeA.beginAuthoritativeSnapshotFetch();
      const visNorm = storeA.ingestAuthoritativeSnapshot(
        deletedGroupSnap,
        visT,
        { concurrencyToken: hexTok(0x2071) },
      );
      storeA.endAuthoritativeSnapshotFetch(visT.fetchEpoch);
      qcA.setQueryData(keyA, visNorm);

      // Rename PUT rejects 409 -> MUST report OPS_CANVAS_LAYOUT_CONFLICT (never silent exit)!
      rejectPutA(new OpsCanvasLayoutConflictError());
      await new Promise((r) => setTimeout(r, 25));
      expect(errorsA).toEqual([{ code: "OPS_CANVAS_LAYOUT_CONFLICT" }]);
      unsubA();

      // (b) Guarded pre-PUT GET reveals remote edited width while local edited width + height ->
      //     width dropped, height commits (580x300) AND OPS_CANVAS_LAYOUT_CONFLICT is reported!
      const qcB = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tidB = "t_r20_p207b_guarded_preput_partial";
      const keyB = opsCanvasSnapshotQueryKey(tidB);
      const storeB = getOpsCanvasTenantSyncStore(qcB, tidB);
      const unsubB = storeB.subscribe(() => {});
      const baseB = makeBase();
      const t0B = storeB.beginAuthoritativeSnapshotFetch();
      const norm0B = storeB.ingestAuthoritativeSnapshot(baseB, t0B, {
        concurrencyToken: hexTok(0x2072),
      });
      storeB.endAuthoritativeSnapshotFetch(t0B.fetchEpoch);
      qcB.setQueryData(keyB, norm0B);

      const sentB: OpsCanvasSnapshotResponse["layout"][] = [];
      const errorsB: Array<{ code: string }> = [];
      const clientB = {
        api: {
          GET: () =>
            Promise.resolve({
              data: {
                ...baseB,
                layout: {
                  ...baseB.layout,
                  groups: [
                    { ...baseB.layout.groups[0]!, height: 260, width: 580 },
                  ],
                },
                revision: "rev-p207b-remote-580",
              },
              response: new Response(null, {
                headers: { ETag: `"${hexTok(0x2073)}"` },
              }),
            }),
          PUT: (_path: string, opts: { body: unknown }) => {
            const body = opts.body as OpsCanvasSnapshotResponse["layout"];
            sentB.push(body);
            return Promise.resolve({
              data: { ...body, updatedAt: "2026-12-29T18:05:00Z" },
              response: new Response(null, {
                headers: { ETag: `"${hexTok(0x2074)}"` },
              }),
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];

      // Arm guarded pre-PUT resync (not 409!) and edit BOTH width (440->520) and height (260->300)
      storeB.markPendingResync();
      storeB.recordGroupSize("grp_zone", 520, 300);
      storeB.scheduleLayoutPut({
        client: clientB,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err) => errorsB.push(err),
        queryClient: qcB,
        stageSize: { height: 800, width: 1200 },
      });
      await new Promise((r) => setTimeout(r, 25));

      expect(sentB.length).toBe(1);
      expect(sentB[0]!.groups[0]).toMatchObject({ height: 300, width: 580 });
      expect(errorsB).toEqual([{ code: "OPS_CANVAS_LAYOUT_CONFLICT" }]);
      unsubB();
    }

    // === 6. [R20 P2-08] Queued group deletion advances `baseGroup` on Create ACK & Rename ACK ===
    {
      // (a) Create grp_new + immediately queue Delete grp_new -> Create ACKs -> remote renames grp_new ->
      //     Delete gets 409 -> delete-vs-edit detects remote rename, preserves group, reports conflict!
      const qcA = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tidA = "t_r20_p208a_delete_behind_create";
      const keyA = opsCanvasSnapshotQueryKey(tidA);
      const storeA = getOpsCanvasTenantSyncStore(qcA, tidA);
      const unsubA = storeA.subscribe(() => {});
      const baseA = makeBase();
      const t0A = storeA.beginAuthoritativeSnapshotFetch();
      const norm0A = storeA.ingestAuthoritativeSnapshot(baseA, t0A, {
        concurrencyToken: hexTok(0x2080),
      });
      storeA.endAuthoritativeSnapshotFetch(t0A.fetchEpoch);
      qcA.setQueryData(keyA, norm0A);

      const sentA: OpsCanvasSnapshotResponse["layout"][] = [];
      const errorsA: Array<{ code: string }> = [];
      let resolveCreate!: (res: {
        data: OpsCanvasSnapshotResponse["layout"];
        response: Response;
      }) => void;
      const createdGroup = {
        color: "#3366FF",
        height: 200,
        id: "grp_new",
        label: "Initial Name",
        nodeIds: [] as string[],
        width: 300,
        x: 500,
        y: 40,
      };
      const clientA = {
        api: {
          GET: () =>
            Promise.resolve({
              data: {
                ...baseA,
                layout: {
                  ...baseA.layout,
                  groups: [
                    ...baseA.layout.groups,
                    { ...createdGroup, label: "Renamed Remotely After Create" },
                  ],
                },
                revision: "rev-p208a-renamed",
              },
              response: new Response(null, {
                headers: { ETag: `"${hexTok(0x2082)}"` },
              }),
            }),
          PUT: (_path: string, opts: { body: unknown }) => {
            const body = opts.body as OpsCanvasSnapshotResponse["layout"];
            sentA.push(body);
            if (sentA.length === 1) {
              return new Promise((resolve) => {
                resolveCreate = resolve;
              });
            }
            return Promise.reject(new OpsCanvasLayoutConflictError());
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];
      const ctxA = {
        client: clientA,
        fallbackLens: "topology" as const,
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errorsA.push(err),
        queryClient: qcA,
        stageSize: { height: 800, width: 1200 },
      };

      storeA.recordGroupCreate(createdGroup);
      storeA.scheduleLayoutPut(ctxA);
      await flushMicrotasks();
      expect(sentA.length).toBe(1);

      // Queue Delete grp_new while Create PUT #1 is in flight!
      storeA.recordGroupDelete("grp_new");
      storeA.scheduleLayoutPut(ctxA);

      // Create PUT #1 ACKs -> advances queued tombstone's baseGroup to createdGroup!
      resolveCreate({
        data: { ...sentA[0]!, updatedAt: "2026-12-29T18:06:00Z" },
        response: new Response(null, {
          headers: { ETag: `"${hexTok(0x2081)}"` },
        }),
      });
      await new Promise((r) => setTimeout(r, 30));

      // Delete PUT #2 hit 409 -> rebase saw remote rename -> aborted destructive retry (only 2 PUTs total)!
      expect(sentA.length).toBe(2);
      expect(errorsA).toEqual([{ code: "OPS_CANVAS_LAYOUT_CONFLICT" }]);
      expect(
        qcA
          .getQueryData<OpsCanvasSnapshotResponse>(keyA)
          ?.layout.groups.find((g) => g.id === "grp_new")?.label,
      ).toBe("Renamed Remotely After Create");
      unsubA();

      // (b) Rename grp_zone + immediately queue Delete grp_zone -> Rename ACKs ->
      //     Delete commits cleanly (0 false conflict!) even across a 409 rebase echoing our own rename!
      const qcB = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tidB = "t_r20_p208b_delete_behind_rename";
      const keyB = opsCanvasSnapshotQueryKey(tidB);
      const storeB = getOpsCanvasTenantSyncStore(qcB, tidB);
      const unsubB = storeB.subscribe(() => {});
      const baseB = makeBase();
      const t0B = storeB.beginAuthoritativeSnapshotFetch();
      const norm0B = storeB.ingestAuthoritativeSnapshot(baseB, t0B, {
        concurrencyToken: hexTok(0x2085),
      });
      storeB.endAuthoritativeSnapshotFetch(t0B.fetchEpoch);
      qcB.setQueryData(keyB, norm0B);

      const sentB: OpsCanvasSnapshotResponse["layout"][] = [];
      const errorsB: Array<{ code: string }> = [];
      let resolveRename!: (res: {
        data: OpsCanvasSnapshotResponse["layout"];
        response: Response;
      }) => void;
      const clientB = {
        api: {
          GET: () =>
            // Remote snapshot has OUR OWN committed rename "My Local Rename" (and an unrelated node move)
            Promise.resolve({
              data: {
                ...baseB,
                layout: {
                  ...baseB.layout,
                  groups: [
                    { ...baseB.layout.groups[0]!, label: "My Local Rename" },
                  ],
                  nodes: {
                    "task:t1": { height: 144, width: 300, x: 222, y: 80 },
                  },
                },
                revision: "rev-p208b-echo-own-rename",
              },
              response: new Response(null, {
                headers: { ETag: `"${hexTok(0x2087)}"` },
              }),
            }),
          PUT: (_path: string, opts: { body: unknown }) => {
            const body = opts.body as OpsCanvasSnapshotResponse["layout"];
            sentB.push(body);
            if (sentB.length === 1) {
              return new Promise((resolve) => {
                resolveRename = resolve;
              });
            }
            if (sentB.length === 2) {
              return Promise.reject(new OpsCanvasLayoutConflictError());
            }
            return Promise.resolve({
              data: { ...body, updatedAt: "2026-12-29T18:06:30Z" },
              response: new Response(null, {
                headers: { ETag: `"${hexTok(0x2088)}"` },
              }),
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];
      const ctxB = {
        client: clientB,
        fallbackLens: "topology" as const,
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errorsB.push(err),
        queryClient: qcB,
        stageSize: { height: 800, width: 1200 },
      };

      storeB.recordGroupLabel("grp_zone", "My Local Rename");
      storeB.scheduleLayoutPut(ctxB);
      await flushMicrotasks();
      expect(sentB.length).toBe(1);

      // Queue Delete grp_zone while Rename PUT #1 is in flight!
      storeB.recordGroupDelete("grp_zone");
      storeB.scheduleLayoutPut(ctxB);

      // Rename PUT #1 ACKs -> advances tombstone.baseGroup.label = "My Local Rename" ->
      // Delete PUT #2 hits 409, rebases onto remote echoing "My Local Rename" -> 0 false conflict ->
      // Delete PUT #3 commits cleanly with 0 errors!
      resolveRename({
        data: { ...sentB[0]!, updatedAt: "2026-12-29T18:06:10Z" },
        response: new Response(null, {
          headers: { ETag: `"${hexTok(0x2086)}"` },
        }),
      });
      await new Promise((r) => setTimeout(r, 30));

      expect(errorsB).toEqual([]);
      expect(sentB.length).toBe(3);
      expect(sentB[2]!.groups).toEqual([]);
      unsubB();
    }
  });

  it("[R21: P2-1, P2-3, P2-5, P2-6, P2-7] rejects dependent edits on failed group create & 412, enforces full-signature + atomic detached provenance, preserves unreported conflicts across delayed 200 ACK & later edits, keeps members on pre-creation GETs, and blocks queued delete on pre-ACK remote color edit", async () => {
    const hexTok = (n: number) => n.toString(16).padStart(64, "0");
    const makeBase = (): OpsCanvasSnapshotResponse => ({
      conflicts: [],
      edges: [],
      generatedAt: "2026-12-29T19:00:00Z",
      handoffWires: [],
      layout: {
        groups: [
          {
            color: "#2563EB",
            height: 260,
            id: "grp_zone",
            label: "Orig Group",
            nodeIds: ["task:t1"],
            width: 440,
            x: 40,
            y: 40,
          },
        ],
        nodes: {
          "task:t1": { height: 144, width: 300, x: 100, y: 80 },
          "task:t2": { height: 144, width: 300, x: 480, y: 80 },
        },
        updatedAt: "2026-12-29T19:00:00Z",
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
          updatedAt: "2026-12-29T19:00:00Z",
        },
        {
          blockedBy: [],
          id: "task:t2",
          kind: "task",
          status: "working",
          summary: "",
          taskId: "t2",
          title: "Task 2",
          triggers: [],
          updatedAt: "2026-12-29T19:00:00Z",
        },
      ],
      queueRules: [],
      revision: "rev-r21-base",
      zones: [],
    });

    // === 1. [R21 P2-1] Rejected parent group creation (400 & 412) explicitly rejects dependent queued rename/resize B while independent edit C survives and commits ===
    for (const errCase of [
      { code: "OPS_CANVAS_LAYOUT_LIMIT_EXCEEDED", status: 400 },
      { code: "OPS_CANVAS_PRECONDITION_FAILED", status: 412 },
    ]) {
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = `t_r21_p21_dep_edit_${errCase.status}`;
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const base = makeBase();
      commitAuthoritativeGet(store, qc, key, base);

      const sentBodies: OpsCanvasSnapshotResponse["layout"][] = [];
      const errors: Array<{ code: string }> = [];
      let rejectPutA!: (err: unknown) => void;
      const client = {
        api: {
          GET: () => Promise.resolve({ data: base }),
          PUT: (_path: string, opts: { body: unknown }) => {
            const body = opts.body as OpsCanvasSnapshotResponse["layout"];
            sentBodies.push(body);
            if (sentBodies.length === 1) {
              return new Promise((_resolve, reject) => {
                rejectPutA = reject;
              });
            }
            return Promise.resolve({
              data: { ...body, updatedAt: "2026-12-29T19:01:00Z" },
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];
      const ctx = {
        client,
        fallbackLens: "topology" as const,
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      };

      // PUT A creates brand-new group grp_rejected
      store.recordGroupCreate({
        height: 220,
        id: "grp_rejected",
        label: "Draft Group",
        nodeIds: [],
        width: 360,
        x: 600,
        y: 60,
      });
      store.scheduleLayoutPut(ctx);
      await flushMicrotasks();
      expect(sentBodies.length).toBe(1);

      // Queued B depends on grp_rejected (rename + resize); queued C is independent (move task:t1)
      store.recordGroupLabel("grp_rejected", "Renamed Rejected");
      store.recordGroupSize("grp_rejected", 420, 280);
      store.recordNodePos("task:t1", 925, 80);
      store.scheduleLayoutPut(ctx);

      rejectPutA(
        Object.assign(new Error(errCase.code), {
          code: errCase.code,
          status: errCase.status,
        }),
      );
      await new Promise((r) => setTimeout(r, 30));

      // Both A's terminal rejection AND explicit rejection of dependent edit B are reported!
      expect(errors).toEqual([
        { code: errCase.code },
        { code: "OPS_CANVAS_LAYOUT_CONFLICT" },
      ]);
      // Independent edit C dispatched and committed cleanly without grp_rejected!
      expect(sentBodies.length).toBe(2);
      expect(sentBodies[1]!.nodes["task:t1"]?.x).toBe(925);
      expect(
        sentBodies[1]!.groups.find((g) => g.id === "grp_rejected"),
      ).toBeUndefined();
      unsub();
    }

    // === 2. [R21 P2-3] (a) Snapshot with matching revision/generatedAt/layout but differing nodes/zones does NOT inherit pending provenance; (b) external setQueryData(525) + eviction NEVER pairs 525 with 510's token ===
    {
      const tok510 = hexTok(0x2131);
      const tokFreshAfterMismatch = hexTok(0x2132);
      const tokFreshAfterEvict = hexTok(0x2133);
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = "t_r21_p23_signature_and_evict_pair";
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const base = makeBase();
      const snap510: OpsCanvasSnapshotResponse = {
        ...base,
        layout: {
          ...base.layout,
          groups: [{ ...base.layout.groups[0]!, width: 510 }],
        },
        revision: "rev-r21-510",
      };

      // (a) Ingest authoritative snap510 (sets pendingAuthoritativeProvenanceCommit),
      //     then externally write a DIFFERENT snapshot with identical revision,
      //     generatedAt, and layout, but DIFFERENT `nodes`!
      const t0 = store.beginAuthoritativeSnapshotFetch();
      store.ingestAuthoritativeSnapshot(snap510, t0, {
        concurrencyToken: tok510,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);

      const differentNodesSameLayout: OpsCanvasSnapshotResponse = {
        ...snap510,
        nodes: [
          ...snap510.nodes,
          {
            blockedBy: [],
            id: "task:t_extra",
            kind: "task",
            status: "working",
            summary: "",
            taskId: "t_extra",
            title: "Extra Node",
            triggers: [],
            updatedAt: "2026-12-29T19:00:00Z",
          },
        ],
      };
      qc.setQueryData(key, differentNodesSameLayout);

      let getCalls = 0;
      const sentBodies: Array<Record<string, unknown>> = [];
      let nextGetSnap = differentNodesSameLayout;
      let nextGetToken = tokFreshAfterMismatch;
      const client = {
        api: {
          GET: () => {
            getCalls += 1;
            return Promise.resolve({
              data: nextGetSnap,
              response: new Response(null, {
                headers: { ETag: `"${nextGetToken}"` },
              }),
            });
          },
          PUT: (_path: string, opts: { body: unknown }) => {
            const body = opts.body as Record<string, unknown>;
            sentBodies.push(body);
            return Promise.resolve({
              data: {
                ...(body as unknown as OpsCanvasSnapshotResponse["layout"]),
                updatedAt: "2026-12-29T19:02:00Z",
              },
              response: new Response(null, {
                headers: { ETag: `"${hexTok(0x2139)}"` },
              }),
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];
      const ctx = {
        client,
        fallbackLens: "topology" as const,
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: () => {},
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      };

      // Drag MUST trigger guarded refresh GET #1 (never reusing tok510 on mismatched nodes!)
      store.recordNodePos("task:t1", 150, 80);
      store.scheduleLayoutPut(ctx);
      await new Promise((r) => setTimeout(r, 25));
      expect(getCalls).toBe(1);
      expect(sentBodies.length).toBe(1);
      expect(sentBodies[0]!.expectedConcurrencyToken).toBe(
        tokFreshAfterMismatch,
      );

      // (b) Commit authoritative 510 GET -> external setQueryData(525) ->
      //     immediate Query eviction -> drag MUST NOT pair 525 with tok510!
      const t1 = store.beginAuthoritativeSnapshotFetch();
      const norm510 = store.ingestAuthoritativeSnapshot(snap510, t1, {
        concurrencyToken: tok510,
      });
      store.endAuthoritativeSnapshotFetch(t1.fetchEpoch);
      qc.setQueryData(key, norm510);

      const snap525External: OpsCanvasSnapshotResponse = {
        ...snap510,
        layout: {
          ...snap510.layout,
          groups: [{ ...snap510.layout.groups[0]!, width: 525 }],
        },
        revision: "rev-r21-external-525",
      };
      // Seed pending work so reconcileWithRemoteSnapshot updates lastConfirmedSnapshotEntry
      store.recordNodePos("task:t1", 175, 80);
      qc.setQueryData(key, snap525External);
      qc.removeQueries({ exact: true, queryKey: key });

      nextGetSnap = snap525External;
      nextGetToken = tokFreshAfterEvict;
      store.scheduleLayoutPut(ctx);
      await new Promise((r) => setTimeout(r, 25));
      expect(getCalls).toBe(2);
      expect(sentBodies.length).toBe(2);
      expect(sentBodies[1]!.expectedConcurrencyToken).toBe(tokFreshAfterEvict);
      expect(sentBodies[1]!.expectedConcurrencyToken).not.toBe(tok510);
      unsub();
    }

    // === 3. [R21 P2-5] Unreported conflict survives delayed HTTP 200 ACK AND subsequent unrelated edit (delivered exactly once!) ===
    {
      const tok0 = hexTok(0x2151);
      const tok1 = hexTok(0x2152);
      const tok2 = hexTok(0x2153);
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = "t_r21_p25_delayed_200_and_unrelated_edit";
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const base = makeBase();
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      const sentBodies: OpsCanvasSnapshotResponse["layout"][] = [];
      const errors: Array<{ code: string }> = [];
      let resolvePut1!: (res: {
        data: OpsCanvasSnapshotResponse["layout"];
        response: Response;
      }) => void;
      const client = {
        api: {
          GET: () =>
            Promise.resolve({
              data: {
                ...base,
                layout: { ...base.layout, groups: [] },
                revision: "rev-r21-p25-deleted",
              },
              response: new Response(null, {
                headers: { ETag: `"${tok2}"` },
              }),
            }),
          PUT: (_path: string, opts: { body: unknown }) => {
            const body = opts.body as OpsCanvasSnapshotResponse["layout"];
            sentBodies.push(body);
            if (sentBodies.length === 1) {
              return new Promise((resolve) => {
                resolvePut1 = resolve;
              });
            }
            return Promise.resolve({
              data: { ...body, updatedAt: "2026-12-29T19:03:00Z" },
              response: new Response(null, {
                headers: { ETag: `"${hexTok(0x2154)}"` },
              }),
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];
      const ctx = {
        client,
        fallbackLens: "topology" as const,
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      };

      // (a) In-flight rename + visibility GET observing remote group deletion + delayed HTTP 200 ACK
      store.recordGroupLabel("grp_zone", "Local Rename");
      store.scheduleLayoutPut(ctx);
      await flushMicrotasks();
      expect(sentBodies.length).toBe(1);

      const tVis = store.beginAuthoritativeSnapshotFetch();
      const visDeleted = store.ingestAuthoritativeSnapshot(
        {
          ...base,
          layout: { ...base.layout, groups: [] },
          revision: "rev-r21-p25-vis-deleted",
        },
        tVis,
        { concurrencyToken: tok1 },
      );
      store.endAuthoritativeSnapshotFetch(tVis.fetchEpoch);
      qc.setQueryData(key, visDeleted);

      resolvePut1({
        data: { ...sentBodies[0]!, updatedAt: "2026-12-29T19:03:00Z" },
        response: new Response(null, {
          headers: { ETag: `"${tok0}"` },
        }),
      });
      await new Promise((r) => setTimeout(r, 25));
      expect(errors).toEqual([{ code: "OPS_CANVAS_LAYOUT_CONFLICT" }]);

      // (b) Unreported conflict detected while idle + subsequent unrelated local edit on task:t2
      //     (calling bumpEditGeneration()) -> conflict MUST NOT be erased and MUST fire once!
      store.recordNodePos("task:t1", 210, 80);
      const tRemoteMove = store.beginAuthoritativeSnapshotFetch();
      const remoteMovedT1 = store.ingestAuthoritativeSnapshot(
        {
          ...visDeleted,
          layout: {
            ...visDeleted.layout,
            nodes: {
              ...visDeleted.layout.nodes,
              "task:t1": { height: 144, width: 300, x: 350, y: 80 },
            },
          },
          revision: "rev-r21-p25-t1-conflict",
        },
        tRemoteMove,
        { concurrencyToken: tok2 },
      );
      store.endAuthoritativeSnapshotFetch(tRemoteMove.fetchEpoch);
      qc.setQueryData(key, remoteMovedT1);

      // Unrelated edit on task:t2 bumps editGeneration BEFORE scheduleLayoutPut!
      store.recordNodePos("task:t2", 540, 80);
      store.scheduleLayoutPut(ctx);
      await new Promise((r) => setTimeout(r, 25));
      expect(errors).toEqual([
        { code: "OPS_CANVAS_LAYOUT_CONFLICT" },
        { code: "OPS_CANVAS_LAYOUT_CONFLICT" },
      ]);
      expect(sentBodies.length).toBe(2);
      expect(sentBodies[1]!.nodes["task:t2"]?.x).toBe(540);
      unsub();
    }

    // === 4. [R21 P2-6] Pre-creation visibility GET omitting newly created group MUST NOT drop added member on 409 retry ===
    {
      const tok0 = hexTok(0x2161);
      const tok1 = hexTok(0x2162);
      const tok2 = hexTok(0x2163);
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = "t_r21_p26_pre_creation_visibility_get";
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const base = makeBase();
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      const sentBodies: OpsCanvasSnapshotResponse["layout"][] = [];
      const errors: Array<{ code: string }> = [];
      let rejectPut1!: (err: unknown) => void;
      const remoteUnrelatedSnap: OpsCanvasSnapshotResponse = {
        ...base,
        layout: {
          ...base.layout,
          nodes: {
            ...base.layout.nodes,
            "task:t2": { height: 144, width: 300, x: 520, y: 80 },
          },
        },
        revision: "rev-r21-p26-pre-create-vis",
      };
      const client = {
        api: {
          GET: () =>
            Promise.resolve({
              data: remoteUnrelatedSnap,
              response: new Response(null, {
                headers: { ETag: `"${tok1}"` },
              }),
            }),
          PUT: (_path: string, opts: { body: unknown }) => {
            const body = opts.body as OpsCanvasSnapshotResponse["layout"];
            sentBodies.push(body);
            if (sentBodies.length === 1) {
              return new Promise((_resolve, reject) => {
                rejectPut1 = reject;
              });
            }
            return Promise.resolve({
              data: { ...body, updatedAt: "2026-12-29T19:04:00Z" },
              response: new Response(null, {
                headers: { ETag: `"${tok2}"` },
              }),
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];
      const ctx = {
        client,
        fallbackLens: "topology" as const,
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      };

      // Create brand-new group grp_brand_new AND add member task:t1 in PUT #1
      store.recordGroupCreate({
        height: 220,
        id: "grp_brand_new",
        label: "Brand New",
        nodeIds: [],
        width: 360,
        x: 620,
        y: 60,
      });
      store.recordOrdinaryGroupMemberChange("grp_brand_new", "task:t1", "add");
      store.scheduleLayoutPut(ctx);
      await flushMicrotasks();
      expect(sentBodies.length).toBe(1);
      expect(
        sentBodies[0]!.groups.find((g) => g.id === "grp_brand_new")?.nodeIds,
      ).toEqual(["task:t1"]);

      // Pre-creation visibility GET arrives BEFORE server observes grp_brand_new!
      const tVis = store.beginAuthoritativeSnapshotFetch();
      const normVis = store.ingestAuthoritativeSnapshot(
        remoteUnrelatedSnap,
        tVis,
        { concurrencyToken: tok1 },
      );
      store.endAuthoritativeSnapshotFetch(tVis.fetchEpoch);
      qc.setQueryData(key, normVis);

      // PUT #1 receives 409 -> retry PUT #2 MUST still create grp_brand_new WITH ["task:t1"] and 0 false conflicts!
      rejectPut1(new OpsCanvasLayoutConflictError());
      await new Promise((r) => setTimeout(r, 30));

      expect(errors).toEqual([]);
      expect(sentBodies.length).toBe(2);
      expect(
        sentBodies[1]!.groups.find((g) => g.id === "grp_brand_new")?.nodeIds,
      ).toEqual(["task:t1"]);
      unsub();
    }

    // === 5. [R21 P2-7] Queued delete B behind rename A MUST NOT absorb concurrent remote color edit from pre-ACK GET (T2) -> aborts destructive delete and surfaces conflict ===
    {
      const tok1 = hexTok(0x2171);
      const tok2 = hexTok(0x2172);
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = "t_r21_p27_queued_delete_remote_color_guard";
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const base = makeBase();
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
        concurrencyToken: tok1,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      const sentBodies: OpsCanvasSnapshotResponse["layout"][] = [];
      const errors: Array<{ code: string }> = [];
      let resolvePutA!: (res: {
        data: OpsCanvasSnapshotResponse["layout"];
        response: Response;
      }) => void;
      const client = {
        api: {
          GET: () =>
            Promise.resolve({
              data: qc.getQueryData<OpsCanvasSnapshotResponse>(key) ?? base,
              response: new Response(null, {
                headers: { ETag: `"${tok2}"` },
              }),
            }),
          PUT: (_path: string, opts: { body: unknown }) => {
            const body = opts.body as OpsCanvasSnapshotResponse["layout"];
            sentBodies.push(body);
            if (sentBodies.length === 1) {
              return new Promise((resolve) => {
                resolvePutA = resolve;
              });
            }
            return Promise.resolve({
              data: { ...body, updatedAt: "2026-12-29T19:05:30Z" },
              response: new Response(null, {
                headers: { ETag: `"${hexTok(0x2173)}"` },
              }),
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];
      const ctx = {
        client,
        fallbackLens: "topology" as const,
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      };

      // A starts PUT #1 renaming grp_zone -> "Local Renamed"
      store.recordGroupLabel("grp_zone", "Local Renamed");
      store.scheduleLayoutPut(ctx);
      await flushMicrotasks();
      expect(sentBodies.length).toBe(1);

      // B queues deletion of grp_zone while A is in flight
      store.recordGroupDelete("grp_zone");
      store.scheduleLayoutPut(ctx);

      // Before A's ACK, authoritative GET arrives carrying A's rename + remote writer's color "#DC2626" + token T2!
      const tRemoteColor = store.beginAuthoritativeSnapshotFetch();
      const remoteColorSnap = store.ingestAuthoritativeSnapshot(
        {
          ...base,
          layout: {
            ...base.layout,
            groups: [
              {
                ...base.layout.groups[0]!,
                color: "#DC2626",
                label: "Local Renamed",
              },
            ],
          },
          revision: "rev-r21-p27-remote-color",
        },
        tRemoteColor,
        { concurrencyToken: tok2 },
      );
      store.endAuthoritativeSnapshotFetch(tRemoteColor.fetchEpoch);
      qc.setQueryData(key, remoteColorSnap);

      // Now A's HTTP 200 ACK arrives -> MUST advance B.baseGroup strictly by A's
      // rename (keeping color "#2563EB"), detect remote "#DC2626" divergence BEFORE
      // dispatching B, send 0 destructive delete PUTs, preserve grp_zone with "#DC2626",
      // and deliver OPS_CANVAS_LAYOUT_CONFLICT!
      resolvePutA({
        data: { ...sentBodies[0]!, updatedAt: "2026-12-29T19:05:10Z" },
        response: new Response(null, {
          headers: { ETag: `"${hexTok(0x2179)}"` },
        }),
      });
      await new Promise((r) => setTimeout(r, 30));

      expect(sentBodies.length).toBe(1); // ZERO destructive delete PUT sent for B!
      expect(errors).toEqual([{ code: "OPS_CANVAS_LAYOUT_CONFLICT" }]);
      const finalGroup = qc
        .getQueryData<OpsCanvasSnapshotResponse>(key)
        ?.layout.groups.find((g) => g.id === "grp_zone");
      expect(finalGroup?.color).toBe("#DC2626");
      expect(finalGroup?.label).toBe("Local Renamed");
      unsub();
    }
  });

  const makeR22Base = (options?: {
    readonly emptyGroup?: boolean;
  }): OpsCanvasSnapshotResponse => ({
    conflicts: [],
    edges: [],
    generatedAt: "2026-12-29T19:30:00Z",
    handoffWires: [],
    layout: {
      groups: [
        {
          color: "#2563EB",
          height: 260,
          id: "grp_zone",
          label: "Old",
          nodeIds: options?.emptyGroup ? [] : ["task:t1"],
          width: 440,
          x: 40,
          y: 40,
        },
      ],
      nodes: {
        "task:t1": { height: 144, width: 300, x: 100, y: 80 },
        "task:t2": { height: 144, width: 300, x: 480, y: 80 },
      },
      updatedAt: "2026-12-29T19:30:00Z",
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
        updatedAt: "2026-12-29T19:30:00Z",
      },
      {
        blockedBy: [],
        id: "task:t2",
        kind: "task",
        status: "working",
        summary: "",
        taskId: "t2",
        title: "Task 2",
        triggers: [],
        updatedAt: "2026-12-29T19:30:00Z",
      },
    ],
    queueRules: [],
    revision: "rev-r22-base",
    zones: [],
  });

  const hexTokR23 = (n: number) => n.toString(16).padStart(64, "0");

  it("[R22 P2-1 & R23 N3] prunes dependent queued delete on failed create (400/412/413/422) with/without independent edit C and cleanly evicts", async () => {
    for (const errCase of [
      { code: "OPS_CANVAS_LAYOUT_LIMIT_EXCEEDED", status: 400 },
      { code: "OPS_CANVAS_PRECONDITION_FAILED", status: 412 },
      { code: "OPS_CANVAS_PAYLOAD_TOO_LARGE", status: 413 },
      { code: "INVALID_REQUEST", status: 422 },
    ]) {
      for (const withIndependentC of [true, false]) {
        const qc = new QueryClient({
          defaultOptions: { queries: { gcTime: 60_000, retry: false } },
        });
        const tid = `t_r22_p21_del_dep_${errCase.status}_${withIndependentC ? "withC" : "noC"}`;
        const key = opsCanvasSnapshotQueryKey(tid);
        const store = getOpsCanvasTenantSyncStore(qc, tid);
        const unsub = store.subscribe(() => {});
        const base = makeR22Base();
        commitAuthoritativeGet(store, qc, key, base);

        const sentBodies: OpsCanvasSnapshotResponse["layout"][] = [];
        const errors: Array<{ code: string }> = [];
        let rejectPutA!: (err: unknown) => void;
        let putBSettled = false;
        const client = {
          api: {
            GET: () => Promise.resolve({ data: base }),
            PUT: (_path: string, opts: { body: unknown }) => {
              const body = opts.body as OpsCanvasSnapshotResponse["layout"];
              sentBodies.push(body);
              if (sentBodies.length === 1) {
                return new Promise((_resolve, reject) => {
                  rejectPutA = reject;
                });
              }
              return Promise.resolve({
                data: { ...body, updatedAt: "2026-12-29T19:31:00Z" },
              }).finally(() => {
                putBSettled = true;
              });
            },
          },
        } as unknown as Parameters<
          OpsCanvasTenantSyncStore["scheduleLayoutPut"]
        >[0]["client"];
        const ctx = {
          client,
          fallbackLens: "topology" as const,
          fallbackViewport: { x: 0, y: 0, zoom: 1 },
          onError: (err: { code: string }) => errors.push(err),
          queryClient: qc,
          stageSize: { height: 800, width: 1200 },
        };

        store.recordGroupCreate({
          height: 220,
          id: "grp_temp_created",
          label: "Temp",
          nodeIds: [],
          width: 360,
          x: 620,
          y: 60,
        });
        store.scheduleLayoutPut(ctx);
        await waitUntil(() => sentBodies.length === 1, "PUT A dispatched");

        store.recordGroupDelete("grp_temp_created");
        if (withIndependentC) {
          store.recordNodePos("task:t1", 940, 80);
        }
        store.scheduleLayoutPut(ctx);

        rejectPutA(
          Object.assign(new Error(errCase.code), {
            code: errCase.code,
            status: errCase.status,
          }),
        );
        await waitUntil(
          () =>
            errors.length >= 2 &&
            (!withIndependentC || (sentBodies.length === 2 && putBSettled)),
          `R22 P2-1 settle ${errCase.status}/${withIndependentC}`,
        );

        expect(errors).toEqual([
          { code: errCase.code },
          { code: "OPS_CANVAS_LAYOUT_CONFLICT" },
        ]);
        if (withIndependentC) {
          expect(sentBodies.length).toBe(2);
          expect(sentBodies[1]!.nodes["task:t1"]?.x).toBe(940);
        } else {
          expect(sentBodies.length).toBe(1);
        }

        unsub();
        await waitUntil(
          () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
          `R22 P2-1 evict ${errCase.status}/${withIndependentC}`,
        );
        const qcListeners = (
          qc.getQueryCache() as unknown as { listeners: Set<unknown> }
        ).listeners;
        expect(qcListeners.size).toBe(0);
      }
    }
  });

  it("[R22 P2-2 & R23 F2] enforces exact sentOps + knownNodeIds ACK: rejects filtered member addition and filtered member removal with OPS_CANVAS_LAYOUT_CONFLICT while server preserves hidden member", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const tid = "t_r23_f2_filtered_member_ops";
    const key = opsCanvasSnapshotQueryKey(tid);
    const store = getOpsCanvasTenantSyncStore(qc, tid);
    const unsub = store.subscribe(() => {});
    const base = makeR22Base();
    // Persisted group grp_zone contains hidden node `task:t_hidden` absent from live `nodes[]`!
    base.layout.groups[0]!.nodeIds = ["task:t1", "task:t_hidden"];
    commitAuthoritativeGet(store, qc, key, base);

    const sentBodies: Array<Record<string, unknown>> = [];
    const errors: Array<{ code: string }> = [];
    let putCount = 0;
    const client = {
      api: {
        GET: () => Promise.resolve({ data: base }),
        PUT: (_path: string, opts: { body: unknown }) => {
          putCount += 1;
          const body = opts.body as Record<string, unknown>;
          sentBodies.push(body);
          const knownNodes = new Set(
            Array.isArray(body.knownNodeIds)
              ? (body.knownNodeIds as string[])
              : [],
          );
          // Simulate Go service.go:876-888: preserve persisted `task:t_hidden`
          // whenever `task:t_hidden` is absent from `knownNodeIds`!
          const incomingGroups = (
            body as unknown as OpsCanvasSnapshotResponse["layout"]
          ).groups;
          const savedGroups = incomingGroups.map((g) => {
            if (g.id === "grp_zone" && !knownNodes.has("task:t_hidden")) {
              return {
                ...g,
                nodeIds: [...new Set([...(g.nodeIds ?? []), "task:t_hidden"])],
              };
            }
            return g;
          });
          return Promise.resolve({
            data: {
              ...(body as unknown as OpsCanvasSnapshotResponse["layout"]),
              groups: savedGroups,
              updatedAt: "2026-12-29T19:32:00Z",
            },
          });
        },
      },
    } as unknown as Parameters<
      OpsCanvasTenantSyncStore["scheduleLayoutPut"]
    >[0]["client"];
    const ctx = {
      client,
      fallbackLens: "topology" as const,
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      onError: (err: { code: string }) => errors.push(err),
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    };

    // (a) Filtered member addition (`task:nonexistent_filtered` not live) +
    //     filtered member removal (`task:t_hidden` persisted on server, not live -> Go preserves it!) +
    //     unknown group deletion tombstone (`grp_unseen_not_in_known` absent from knownGroupIds) +
    //     independent live node move (`task:t1`).
    store.recordOrdinaryGroupMemberChange(
      "grp_zone",
      "task:nonexistent_filtered",
      "add",
    );
    store.recordOrdinaryGroupMemberChange(
      "grp_zone",
      "task:t_hidden",
      "remove",
    );
    store.recordGroupDelete("grp_unseen_not_in_known");
    store.recordNodePos("task:t1", 180, 80);
    store.scheduleLayoutPut(ctx);
    await waitUntil(
      () => putCount === 1 && errors.length >= 1 && !store.isQueueBusy(),
      "F2 PUT ACK settled",
    );

    expect(sentBodies.length).toBe(1);
    expect(sentBodies[0]!.knownNodeIds).not.toContain("task:t_hidden");
    // Server preserved `task:t_hidden` in persisted grp_zone!
    const cachedGroup = qc
      .getQueryData<OpsCanvasSnapshotResponse>(key)
      ?.layout.groups.find((g) => g.id === "grp_zone");
    expect(cachedGroup?.nodeIds).toContain("task:t_hidden");
    expect(errors).toEqual([{ code: "OPS_CANVAS_LAYOUT_CONFLICT" }]);
    const internals = store as unknown as {
      groupDeleted: Map<string, unknown>;
      groupMembers: Map<string, unknown>;
    };
    expect(internals.groupMembers.size).toBe(0);
    // R25 [F4]: Pre-PUT authoritative GET confirms `grp_unseen_not_in_known` is
    // absent on server and retires the tombstone cleanly instead of stranding it.
    expect(internals.groupDeleted.has("grp_unseen_not_in_known")).toBe(false);

    // Pure F2 check (ONLY filtered member removal + live edit, zero other deltas) -> clean eviction!
    const qc2 = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const tid2 = "t_r23_f2_filtered_remove_only";
    const key2 = opsCanvasSnapshotQueryKey(tid2);
    const store2 = getOpsCanvasTenantSyncStore(qc2, tid2);
    const unsub2 = store2.subscribe(() => {});
    commitAuthoritativeGet(store2, qc2, key2, base);
    const errors2: Array<{ code: string }> = [];
    let putCount2 = 0;
    const client2 = {
      api: {
        GET: () => Promise.resolve({ data: base }),
        PUT: (_path: string, opts: { body: unknown }) => {
          putCount2 += 1;
          const body = opts.body as OpsCanvasSnapshotResponse["layout"];
          return Promise.resolve({
            data: {
              ...body,
              groups: body.groups.map((g) =>
                g.id === "grp_zone"
                  ? {
                      ...g,
                      nodeIds: [...(g.nodeIds ?? []), "task:t_hidden"],
                    }
                  : g,
              ),
              updatedAt: "2026-12-29T19:32:10Z",
            },
          });
        },
      },
    } as unknown as Parameters<
      OpsCanvasTenantSyncStore["scheduleLayoutPut"]
    >[0]["client"];
    store2.recordOrdinaryGroupMemberChange(
      "grp_zone",
      "task:t_hidden",
      "remove",
    );
    store2.recordNodePos("task:t1", 222, 80);
    store2.scheduleLayoutPut({
      client: client2,
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      onError: (err) => errors2.push(err),
      queryClient: qc2,
      stageSize: { height: 800, width: 1200 },
    });
    await waitUntil(
      () => putCount2 === 1 && errors2.length === 1 && !store2.isQueueBusy(),
      "F2 remove-only PUT ACK settled",
    );
    expect(errors2).toEqual([{ code: "OPS_CANVAS_LAYOUT_CONFLICT" }]);
    expect(
      qc2
        .getQueryData<OpsCanvasSnapshotResponse>(key2)
        ?.layout.groups.find((g) => g.id === "grp_zone")?.nodeIds,
    ).toContain("task:t_hidden");
    unsub2();
    await waitUntil(
      () => peekOpsCanvasTenantSyncStore(qc2, tid2) === undefined,
      "F2 remove-only store evicted",
    );
    expect(
      (qc2.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
        .size,
    ).toBe(0);

    unsub();
  });

  it("[R23 F3] cancels unsent create+delete cleanly without dangling tombstone and resolves ambiguous unknown tombstones on authoritative GETs to 0-store/0-listener eviction", async () => {
    // (a) Unsent create + delete while unrelated PUT X is in flight -> NO dangling tombstone -> 0 stores & 0 listeners!
    {
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = "t_r23_f3_unsent_create_delete";
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const base = makeR22Base({ emptyGroup: true });
      commitAuthoritativeGet(store, qc, key, base);

      const sentBodies: OpsCanvasSnapshotResponse["layout"][] = [];
      let resolvePutX!: (res: {
        data: OpsCanvasSnapshotResponse["layout"];
      }) => void;
      const client = {
        api: {
          GET: () => Promise.resolve({ data: base }),
          PUT: (_path: string, opts: { body: unknown }) => {
            const body = opts.body as OpsCanvasSnapshotResponse["layout"];
            sentBodies.push(body);
            if (sentBodies.length === 1) {
              return new Promise((resolve) => {
                resolvePutX = resolve;
              });
            }
            return Promise.resolve({
              data: { ...body, updatedAt: "2026-12-29T19:33:00Z" },
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];
      const ctx = {
        client,
        fallbackLens: "topology" as const,
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: () => {},
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      };

      // Hold unrelated PUT X in flight
      store.recordNodePos("task:t1", 175, 80);
      store.scheduleLayoutPut(ctx);
      await waitUntil(() => sentBodies.length === 1, "PUT X dispatched");

      // [R24 P3-4] Create empty group G then delete G before PUT X settles,
      // calling production `scheduleLayoutPut(ctx)` on BOTH ops (matching
      // ops-canvas-view.tsx) -> cancellation clears redundant `pendingPut` so
      // 0 spurious follow-up PUTs fire after PUT X finishes!
      store.recordGroupCreate({
        height: 220,
        id: "grp_unsent_pair",
        label: "Transient",
        nodeIds: [],
        width: 360,
        x: 620,
        y: 60,
      });
      store.scheduleLayoutPut(ctx);
      const internals = store as unknown as {
        groupCreated: Map<string, unknown>;
        groupDeleted: Map<string, unknown>;
        pendingPut: boolean;
      };
      expect(internals.pendingPut).toBe(true);
      store.recordGroupDelete("grp_unsent_pair");
      store.scheduleLayoutPut(ctx);
      expect(internals.pendingPut).toBe(false);
      expect(internals.groupCreated.has("grp_unsent_pair")).toBe(false);
      expect(internals.groupDeleted.has("grp_unsent_pair")).toBe(false);

      resolvePutX({
        data: { ...sentBodies[0]!, updatedAt: "2026-12-29T19:33:05Z" },
      });
      await waitUntil(() => !store.isQueueBusy(), "PUT X settled");
      expect(sentBodies.length).toBe(1); // ZERO bogus follow-up PUT!

      unsub();
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        "F3 unsent create+delete store evicted",
      );
      expect(
        (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
          .size,
      ).toBe(0);
    }

    // (b) Ambiguous unknown tombstone (`baseGroup === null`) resolves cleanly on authoritative GET
    //     (both when absent on server -> silent retirement, and when present on server -> conflict!)
    for (const serverHasGroup of [false, true]) {
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = `t_r23_f3_ambig_${serverHasGroup ? "present" : "absent"}`;
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const errors: Array<{ code: string }> = [];
      const unregErr = registerOpsCanvasErrorConsumer(qc, tid, (err) => {
        errors.push(err);
        return true;
      });
      const base = makeR22Base({ emptyGroup: true });
      commitAuthoritativeGet(store, qc, key, base);

      store.recordGroupDelete("grp_ambiguous_unknown");
      const internals = store as unknown as {
        groupDeleted: Map<string, unknown>;
      };
      expect(internals.groupDeleted.has("grp_ambiguous_unknown")).toBe(true);

      // Authoritative full GET arrives:
      const authSnap: OpsCanvasSnapshotResponse = serverHasGroup
        ? {
            ...base,
            layout: {
              ...base.layout,
              groups: [
                ...base.layout.groups,
                {
                  height: 220,
                  id: "grp_ambiguous_unknown",
                  label: "Remote Present",
                  nodeIds: [],
                  width: 360,
                  x: 620,
                  y: 60,
                },
              ],
            },
            revision: "rev-r23-f3-present",
          }
        : { ...base, revision: "rev-r23-f3-absent" };
      commitAuthoritativeGet(store, qc, key, authSnap);

      expect(internals.groupDeleted.has("grp_ambiguous_unknown")).toBe(false);
      if (serverHasGroup) {
        expect(errors).toEqual([{ code: "OPS_CANVAS_LAYOUT_CONFLICT" }]);
      } else {
        expect(errors).toEqual([]);
      }

      unregErr();
      unsub();
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        `F3 ambiguous (${serverHasGroup}) evicted`,
      );
      expect(
        (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
          .size,
      ).toBe(0);
    }
  });

  it("[R23 F4] rejects post-delete scalar and member edits targeting a pending group deletion with OPS_CANVAS_LAYOUT_CONFLICT while deletion commits cleanly", async () => {
    for (const editKind of ["label", "pos", "size", "member"] as const) {
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = `t_r23_f4_post_delete_${editKind}`;
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const base = makeR22Base({ emptyGroup: true });
      commitAuthoritativeGet(store, qc, key, base);

      const sentBodies: Array<Record<string, unknown>> = [];
      const errors: Array<{ code: string }> = [];
      let resolvePutX!: (res: {
        data: OpsCanvasSnapshotResponse["layout"];
      }) => void;
      const client = {
        api: {
          GET: () => Promise.resolve({ data: base }),
          PUT: (_path: string, opts: { body: unknown }) => {
            const body = opts.body as Record<string, unknown>;
            sentBodies.push(body);
            if (sentBodies.length === 1) {
              return new Promise((resolve) => {
                resolvePutX = resolve;
              });
            }
            return Promise.resolve({
              data: {
                ...(body as unknown as OpsCanvasSnapshotResponse["layout"]),
                updatedAt: "2026-12-29T19:34:00Z",
              },
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];
      const ctx = {
        client,
        fallbackLens: "topology" as const,
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      };

      // Hold unrelated PUT X in flight
      store.recordNodePos("task:t1", 190, 80);
      store.scheduleLayoutPut(ctx);
      await waitUntil(() => sentBodies.length === 1, `F4 PUT X (${editKind})`);

      // Queue delete of empty group grp_zone, then stage a post-delete edit on grp_zone!
      store.recordGroupDelete("grp_zone");
      if (editKind === "label") {
        store.recordGroupLabel("grp_zone", "Later Label");
      } else if (editKind === "pos") {
        store.recordGroupPos("grp_zone", 220, 220);
      } else if (editKind === "size") {
        store.recordGroupSize("grp_zone", 600, 320);
      } else {
        store.recordOrdinaryGroupMemberChange("grp_zone", "task:t1", "add");
      }
      store.scheduleLayoutPut(ctx);

      resolvePutX({
        data: {
          ...(sentBodies[0]! as unknown as OpsCanvasSnapshotResponse["layout"]),
          updatedAt: "2026-12-29T19:33:50Z",
        },
      });
      await waitUntil(
        () => sentBodies.length === 2 && !store.isQueueBusy(),
        `F4 PUT 2 delete (${editKind})`,
      );

      expect(errors).toEqual([{ code: "OPS_CANVAS_LAYOUT_CONFLICT" }]);
      const deletePayload = sentBodies[1]! as unknown as {
        groups: Array<{ id: string }>;
        knownGroupIds: string[];
      };
      expect(deletePayload.groups.some((g) => g.id === "grp_zone")).toBe(false);
      expect(deletePayload.knownGroupIds).toContain("grp_zone");

      unsub();
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        `F4 evict (${editKind})`,
      );
      expect(
        (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
          .size,
      ).toBe(0);
    }
  });

  it("[R22 P2-3 & R23 N3] blocks delayed PUT ACK from restoring invalidated detached provenance onto externally replaced topology after Query eviction", async () => {
    const tokA0 = hexTokR23(0x2231);
    const tokAAck = hexTokR23(0x2232);
    const tokFreshC = hexTokR23(0x2233);
    const qc = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const tid = "t_r22_p23_delayed_ack_external_topology";
    const key = opsCanvasSnapshotQueryKey(tid);
    const store = getOpsCanvasTenantSyncStore(qc, tid);
    const unsub = store.subscribe(() => {});
    const base = makeR22Base();
    const t0 = store.beginAuthoritativeSnapshotFetch();
    const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
      concurrencyToken: tokA0,
    });
    store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
    qc.setQueryData(key, norm0);

    let getCalls = 0;
    const sentBodies: Array<Record<string, unknown>> = [];
    let resolvePutA!: (res: {
      data: OpsCanvasSnapshotResponse["layout"];
      response: Response;
    }) => void;
    const extReplacedTopology: OpsCanvasSnapshotResponse = {
      ...base,
      nodes: [
        ...base.nodes,
        {
          blockedBy: [],
          id: "task:t_external_only",
          kind: "task",
          status: "working",
          summary: "",
          taskId: "t_external_only",
          title: "External Node",
          triggers: [],
          updatedAt: "2026-12-29T19:33:00Z",
        },
      ],
      revision: "rev-r22-p23-external-topo",
    };
    const client = {
      api: {
        GET: () => {
          getCalls += 1;
          return Promise.resolve({
            data: extReplacedTopology,
            response: new Response(null, {
              headers: { ETag: `"${tokFreshC}"` },
            }),
          });
        },
        PUT: (_path: string, opts: { body: unknown }) => {
          const body = opts.body as Record<string, unknown>;
          sentBodies.push(body);
          if (sentBodies.length === 1) {
            return new Promise((resolve) => {
              resolvePutA = resolve;
            });
          }
          return Promise.resolve({
            data: {
              ...(body as unknown as OpsCanvasSnapshotResponse["layout"]),
              updatedAt: "2026-12-29T19:33:30Z",
            },
            response: new Response(null, {
              headers: { ETag: `"${hexTokR23(0x2239)}"` },
            }),
          });
        },
      },
    } as unknown as Parameters<
      OpsCanvasTenantSyncStore["scheduleLayoutPut"]
    >[0]["client"];
    const ctx = {
      client,
      fallbackLens: "topology" as const,
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      onError: () => {},
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    };

    store.recordNodePos("task:t1", 160, 80);
    store.scheduleLayoutPut(ctx);
    await waitUntil(() => sentBodies.length === 1, "P2-3 PUT A dispatched");

    store.recordNodePos("task:t2", 540, 80);
    store.scheduleLayoutPut(ctx);

    qc.setQueryData(key, extReplacedTopology);
    qc.removeQueries({ exact: true, queryKey: key });

    resolvePutA({
      data: {
        ...(sentBodies[0]! as unknown as OpsCanvasSnapshotResponse["layout"]),
        updatedAt: "2026-12-29T19:33:10Z",
      },
      response: new Response(null, {
        headers: { ETag: `"${tokAAck}"` },
      }),
    });
    await waitUntil(
      () => sentBodies.length === 2 && !store.isQueueBusy(),
      "P2-3 PUT C dispatched after guarded GET",
    );

    expect(getCalls).toBe(1);
    expect(sentBodies.length).toBe(2);
    expect(sentBodies[1]!.expectedConcurrencyToken).toBe(tokFreshC);
    expect(sentBodies[1]!.expectedConcurrencyToken).not.toBe(tokAAck);
    unsub();
  });

  it("[R22 P2-4 & R23 F6] invalidates detached tokenless on strong ETag and records strong-token capability from superseded overlapping GET before stale-epoch rejection", async () => {
    // (a) [R22 P2-4] Detached tokenless invalidated on strong ETag
    {
      const tokStrongAfterEvict = hexTokR23(0x2241);
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = "t_r22_p24_detached_tokenless_invalidated";
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const base = makeR22Base();
      commitAuthoritativeGet(store, qc, key, base);
      store.recordNodePos("task:t1", 145, 80);
      qc.setQueryData(key, { ...base, revision: "rev-r22-p24-tl-detached" });

      store.recordObservedStrongTokenCapability();
      qc.removeQueries({ exact: true, queryKey: key });

      let getCalls = 0;
      const sentBodies: Array<Record<string, unknown>> = [];
      const client = {
        api: {
          GET: () => {
            getCalls += 1;
            return Promise.resolve({
              data: base,
              response: new Response(null, {
                headers: { ETag: `"${tokStrongAfterEvict}"` },
              }),
            });
          },
          PUT: (_path: string, opts: { body: unknown }) => {
            const body = opts.body as Record<string, unknown>;
            sentBodies.push(body);
            return Promise.resolve({
              data: {
                ...(body as unknown as OpsCanvasSnapshotResponse["layout"]),
                updatedAt: "2026-12-29T19:34:00Z",
              },
              response: new Response(null, {
                headers: { ETag: `"${hexTokR23(0x2242)}"` },
              }),
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: () => {},
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });
      await waitUntil(
        () => sentBodies.length === 1 && !store.isQueueBusy(),
        "P2-4 PUT dispatched with strong token",
      );

      expect(getCalls).toBe(1);
      expect(sentBodies.length).toBe(1);
      expect(sentBodies[0]!.expectedConcurrencyToken).toBe(tokStrongAfterEvict);
      unsub();
    }

    // (b) [R23 F6] Superseded overlapping GET A returning the first strong ETag
    //     AFTER newer tokenless GET B completes MUST permanently record strong
    //     token capability (without calling recordObservedStrongTokenCapability
    //     directly!) and block unconditional PUTs!
    {
      const tokSupersededStrong = hexTokR23(0x2361);
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = "t_r23_f6_superseded_strong_get";
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const base = makeR22Base();
      commitAuthoritativeGet(store, qc, key, base);

      // Overlapping GET A (epoch 1) starts BEFORE GET B (epoch 2)
      const tokensA = store.beginAuthoritativeSnapshotFetch();
      const tokensB = store.beginAuthoritativeSnapshotFetch();

      // Newer GET B finishes FIRST without an ETag (accepted as legacy tokenless,
      // carrying newer width 510!)
      const snapB: OpsCanvasSnapshotResponse = {
        ...base,
        layout: {
          ...base.layout,
          groups: [{ ...base.layout.groups[0]!, width: 510 }],
        },
        revision: "rev-r23-f6-b-tokenless",
      };
      const ingestedB = store.ingestAuthoritativeSnapshot(snapB, tokensB, {
        etagState: { kind: "absent" },
      });
      store.endAuthoritativeSnapshotFetch(tokensB.fetchEpoch);
      qc.setQueryData(key, ingestedB);

      // Older GET A finishes SECOND with the first strong ETag (stale width 440) ->
      // MUST be superseded (preserving width 510 & NOT binding stale tokSupersededStrong)
      // YET MUST record everTokenized and clear "tokenless" provenance!
      const snapA = { ...base, revision: "rev-r23-f6-a-strong" };
      const returnedA = store.ingestAuthoritativeSnapshot(snapA, tokensA, {
        etagState: { kind: "strong", token: tokSupersededStrong },
      });
      store.endAuthoritativeSnapshotFetch(tokensA.fetchEpoch);
      expect(returnedA.layout.groups[0]?.width).toBe(510);
      expect(store.getLastAcceptedConcurrencyToken()).toBeNull();

      // Subsequent edit drains -> guarded GET returns missing ETag -> MUST emit
      // 0 unconditional PUTs and report OPS_CANVAS_PRECONDITION_UNRESOLVED!
      let guardedGetCalls = 0;
      let putCalls = 0;
      const errors: Array<{ code: string }> = [];
      const client = {
        api: {
          GET: () => {
            guardedGetCalls += 1;
            return Promise.resolve({
              data: { ...snapB, revision: "rev-r23-f6-guarded-no-etag" },
              response: new Response(null),
            });
          },
          PUT: () => {
            putCalls += 1;
            return Promise.resolve({ data: snapB.layout });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];
      store.recordNodePos("task:t1", 215, 80);
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });
      await waitUntil(
        () =>
          guardedGetCalls === 1 && errors.length === 1 && !store.isQueueBusy(),
        "F6 guarded GET rejects unconditional PUT",
      );
      expect(putCalls).toBe(0);
      expect(errors).toEqual([{ code: "OPS_CANVAS_PRECONDITION_UNRESOLVED" }]);
      unsub();
    }
  });

  it("[R22 P2-5 & R23 F7 & F8] delivers latched conflicts across unresolved guarded-GET (0 PUTs), missing onError, terminal 413/422 rejections (0 dependent groups), and unmounted callbacks returning false to active error consumer C", async () => {
    // (a) [R22 P2-5a & N3] Guarded GET detecting conflict + unresolved provenance -> 0 PUTs!
    {
      const tok0 = hexTokR23(0x2251);
      const qcA = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tidA = "t_r22_p25a_conflict_plus_unresolved";
      const keyA = opsCanvasSnapshotQueryKey(tidA);
      const storeA = getOpsCanvasTenantSyncStore(qcA, tidA);
      const unsubA = storeA.subscribe(() => {});
      const baseA = makeR22Base();
      const t0A = storeA.beginAuthoritativeSnapshotFetch();
      const norm0A = storeA.ingestAuthoritativeSnapshot(baseA, t0A, {
        concurrencyToken: tok0,
      });
      storeA.endAuthoritativeSnapshotFetch(t0A.fetchEpoch);
      qcA.setQueryData(keyA, norm0A);

      qcA.setQueryData(keyA, { ...baseA, revision: "rev-r22-p25a-ext" });
      let putCallsA = 0;
      const errorsA: Array<{ code: string }> = [];
      const clientA = {
        api: {
          GET: () =>
            Promise.resolve({
              data: {
                ...baseA,
                layout: {
                  ...baseA.layout,
                  nodes: {
                    ...baseA.layout.nodes,
                    "task:t1": { height: 144, width: 300, x: 333, y: 80 },
                  },
                },
                revision: "rev-r22-p25a-conflict-no-etag",
              },
              response: new Response(null),
            }),
          PUT: () => {
            putCallsA += 1;
            return Promise.resolve({ data: baseA.layout });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];
      storeA.recordNodePos("task:t1", 210, 80);
      storeA.scheduleLayoutPut({
        client: clientA,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err) => errorsA.push(err),
        queryClient: qcA,
        stageSize: { height: 800, width: 1200 },
      });
      await waitUntil(
        () => errorsA.length === 2 && !storeA.isQueueBusy(),
        "P2-5a conflict + unresolved delivered",
      );
      expect(putCallsA).toBe(0);
      expect(errorsA).toEqual([
        { code: "OPS_CANVAS_LAYOUT_CONFLICT" },
        { code: "OPS_CANVAS_PRECONDITION_UNRESOLVED" },
      ]);
      unsubA();
    }

    // (b) [R22 P2-5b & N3] Delayed 200 ACK with onError: undefined keeps conflict
    //     latched until active consumer / PUT C registers and receives it ONCE!
    {
      const qcB = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tidB = "t_r22_p25b_missing_onerror_latch";
      const keyB = opsCanvasSnapshotQueryKey(tidB);
      const storeB = getOpsCanvasTenantSyncStore(qcB, tidB);
      const unsubB = storeB.subscribe(() => {});
      const baseB = makeR22Base();
      const t0B = storeB.beginAuthoritativeSnapshotFetch();
      const norm0B = storeB.ingestAuthoritativeSnapshot(baseB, t0B, {
        concurrencyToken: hexTokR23(0x2252),
      });
      storeB.endAuthoritativeSnapshotFetch(t0B.fetchEpoch);
      qcB.setQueryData(keyB, norm0B);

      let resolvePutNoHandler!: (res: {
        data: OpsCanvasSnapshotResponse["layout"];
        response: Response;
      }) => void;
      const sentB: OpsCanvasSnapshotResponse["layout"][] = [];
      const errorsC: Array<{ code: string }> = [];
      const clientB = {
        api: {
          GET: () =>
            Promise.resolve({
              data: qcB.getQueryData<OpsCanvasSnapshotResponse>(keyB) ?? baseB,
              response: new Response(null, {
                headers: { ETag: `"${hexTokR23(0x2255)}"` },
              }),
            }),
          PUT: (_path: string, opts: { body: unknown }) => {
            const body = opts.body as OpsCanvasSnapshotResponse["layout"];
            sentB.push(body);
            if (sentB.length === 1) {
              return new Promise((resolve) => {
                resolvePutNoHandler = resolve;
              });
            }
            return Promise.resolve({
              data: { ...body, updatedAt: "2026-12-29T19:35:30Z" },
              response: new Response(null, {
                headers: { ETag: `"${hexTokR23(0x2256)}"` },
              }),
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];

      storeB.recordGroupLabel("grp_zone", "Rename Without Handler");
      storeB.scheduleLayoutPut({
        client: clientB,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        queryClient: qcB,
        stageSize: { height: 800, width: 1200 },
      });
      await waitUntil(() => sentB.length === 1, "P2-5b PUT A dispatched");

      const tVisB = storeB.beginAuthoritativeSnapshotFetch();
      const visDelB = storeB.ingestAuthoritativeSnapshot(
        {
          ...baseB,
          layout: { ...baseB.layout, groups: [] },
          revision: "rev-r22-p25b-vis-del",
        },
        tVisB,
        { concurrencyToken: hexTokR23(0x2253) },
      );
      storeB.endAuthoritativeSnapshotFetch(tVisB.fetchEpoch);
      qcB.setQueryData(keyB, visDelB);

      // Delayed 200 ACK settles while onError is undefined -> conflict MUST stay latched!
      resolvePutNoHandler({
        data: { ...sentB[0]!, updatedAt: "2026-12-29T19:35:10Z" },
        response: new Response(null, {
          headers: { ETag: `"${hexTokR23(0x2254)}"` },
        }),
      });
      await waitUntil(() => !storeB.isQueueBusy(), "P2-5b PUT A settled");

      // Register C's active callback via PUT C -> receives latched conflict EXACTLY ONCE!
      storeB.recordNodePos("task:t2", 560, 80);
      storeB.scheduleLayoutPut({
        client: clientB,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err) => errorsC.push(err),
        queryClient: qcB,
        stageSize: { height: 800, width: 1200 },
      });
      await waitUntil(
        () =>
          sentB.length === 2 && errorsC.length === 1 && !storeB.isQueueBusy(),
        "P2-5b PUT C delivered conflict",
      );
      expect(errorsC).toEqual([{ code: "OPS_CANVAS_LAYOUT_CONFLICT" }]);
      expect(sentB.length).toBe(2);
      unsubB();
    }

    // (c) [R23 F7] Terminal 413/422 rejection with 0 dependent groups and 0 remaining edits
    //     MUST still deliver already-latched conflict BEFORE terminal cleanup & idle eviction!
    for (const termErr of [
      { code: "OPS_CANVAS_PAYLOAD_TOO_LARGE", status: 413 },
      { code: "INVALID_REQUEST", status: 422 },
    ]) {
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = `t_r23_f7_terminal_${termErr.status}`;
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const base = makeR22Base();
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
        concurrencyToken: hexTokR23(0x2370 + termErr.status),
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      let rejectPutA!: (err: unknown) => void;
      let putCount = 0;
      const errors: Array<{ code: string }> = [];
      const client = {
        api: {
          GET: () => Promise.resolve({ data: base }),
          PUT: () => {
            putCount += 1;
            return new Promise((_resolve, reject) => {
              rejectPutA = reject;
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];

      store.recordGroupLabel("grp_zone", "Rename Before Terminal");
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });
      await waitUntil(() => putCount === 1, `F7 PUT A (${termErr.status})`);

      // Authoritative GET removes grp_zone while PUT A is in flight -> latches conflict!
      const tDel = store.beginAuthoritativeSnapshotFetch();
      const snapDel = store.ingestAuthoritativeSnapshot(
        {
          ...base,
          layout: { ...base.layout, groups: [] },
          revision: `rev-r23-f7-del-${termErr.status}`,
        },
        tDel,
        { concurrencyToken: hexTokR23(0x2380 + termErr.status) },
      );
      store.endAuthoritativeSnapshotFetch(tDel.fetchEpoch);
      qc.setQueryData(key, snapDel);

      // PUT A rejects with 413/422 (0 dependent groups, 0 remaining edits) ->
      // MUST deliver BOTH terminal error AND already-latched conflict!
      rejectPutA(
        Object.assign(new Error(termErr.code), {
          code: termErr.code,
          status: termErr.status,
        }),
      );
      await waitUntil(
        () => errors.length === 2 && !store.isQueueBusy(),
        `F7 terminal exit (${termErr.status})`,
      );
      expect(errors).toEqual([
        { code: termErr.code },
        { code: "OPS_CANVAS_LAYOUT_CONFLICT" },
      ]);
      unsub();
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        `F7 evict (${termErr.status})`,
      );
      expect(
        (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
          .size,
      ).toBe(0);
    }

    // (d) [R23 F8] Unmounted view A callback returning `false` MUST NOT consume
    //     latched conflict; mounted active consumer C receives it ONCE!
    {
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = "t_r23_f8_unmounted_callback_consumer";
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const base = makeR22Base();
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
        concurrencyToken: hexTokR23(0x2381),
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      let resolvePutA!: (res: {
        data: OpsCanvasSnapshotResponse["layout"];
        response: Response;
      }) => void;
      const sentBodies: OpsCanvasSnapshotResponse["layout"][] = [];
      const client = {
        api: {
          GET: () =>
            Promise.resolve({
              data: qc.getQueryData<OpsCanvasSnapshotResponse>(key) ?? base,
              response: new Response(null, {
                headers: { ETag: `"${hexTokR23(0x2384)}"` },
              }),
            }),
          PUT: (_path: string, opts: { body: unknown }) => {
            const body = opts.body as OpsCanvasSnapshotResponse["layout"];
            sentBodies.push(body);
            if (sentBodies.length === 1) {
              return new Promise((resolve) => {
                resolvePutA = resolve;
              });
            }
            return Promise.resolve({
              data: { ...body, updatedAt: "2026-12-29T19:38:30Z" },
              response: new Response(null, {
                headers: { ETag: `"${hexTokR23(0x2385)}"` },
              }),
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];

      // View A starts PUT A with a mounted-guarded onError callback
      let mountedA = true;
      const errorsA: Array<{ code: string }> = [];
      store.recordGroupLabel("grp_zone", "Rename From View A");
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err) => {
          if (!mountedA) return false;
          errorsA.push(err);
          return true;
        },
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });
      await waitUntil(() => sentBodies.length === 1, "F8 PUT A dispatched");

      // View A unmounts while PUT A is in flight; View C mounts & registers active consumer + queues edit C
      mountedA = false;
      const errorsC: Array<{ code: string }> = [];
      const unregC = registerOpsCanvasErrorConsumer(qc, tid, (err) => {
        errorsC.push(err);
        return true;
      });
      store.recordNodePos("task:t2", 575, 80);
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err) => {
          errorsC.push(err);
          return true;
        },
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });

      // Visibility GET removes grp_zone -> latches conflict
      const tVis = store.beginAuthoritativeSnapshotFetch();
      const snapVis = store.ingestAuthoritativeSnapshot(
        {
          ...base,
          layout: { ...base.layout, groups: [] },
          revision: "rev-r23-f8-vis-del",
        },
        tVis,
        { concurrencyToken: hexTokR23(0x2382) },
      );
      store.endAuthoritativeSnapshotFetch(tVis.fetchEpoch);
      qc.setQueryData(key, snapVis);

      // Delayed 200 ACK of View A's PUT settles -> View C MUST receive conflict ONCE (not swallowed by unmounted View A!)
      resolvePutA({
        data: { ...sentBodies[0]!, updatedAt: "2026-12-29T19:38:10Z" },
        response: new Response(null, {
          headers: { ETag: `"${hexTokR23(0x2383)}"` },
        }),
      });
      await waitUntil(
        () => sentBodies.length === 2 && !store.isQueueBusy(),
        "F8 PUT C settled",
      );
      expect(errorsA).toEqual([]);
      expect(errorsC).toEqual([{ code: "OPS_CANVAS_LAYOUT_CONFLICT" }]);

      unregC();
      unsub();
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        "F8 store evicted",
      );
      expect(
        (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
          .size,
      ).toBe(0);
    }
  });

  it("[R22 P2-6 & R23 F9 & N3] persists creation echoSeen across retries (including in-flight retry tracker reseeding) and blocks non-authoritative setQueryData from fabricating echoSeen", async () => {
    // (a) [R22 P2-6 & N3] Persistent echoSeen reseeds in-flight retry tracker on PUT #2!
    {
      const tok0 = hexTokR23(0x2261);
      const tokEcho = hexTokR23(0x2262);
      const tokDeleted = hexTokR23(0x2263);
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = "t_r22_p26_echo_reseeds_retry_tracker";
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const base = makeR22Base();
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      const sentBodies: OpsCanvasSnapshotResponse["layout"][] = [];
      const errors: Array<{ code: string }> = [];
      let rejectPut1!: (err: unknown) => void;
      let resolvePut2!: (res: {
        data: OpsCanvasSnapshotResponse["layout"];
        response: Response;
      }) => void;
      const client = {
        api: {
          GET: () =>
            Promise.resolve({
              data: qc.getQueryData<OpsCanvasSnapshotResponse>(key) ?? base,
              response: new Response(null, {
                headers: { ETag: `"${tokDeleted}"` },
              }),
            }),
          PUT: (_path: string, opts: { body: unknown }) => {
            const body = opts.body as OpsCanvasSnapshotResponse["layout"];
            sentBodies.push(body);
            if (sentBodies.length === 1) {
              return new Promise((_resolve, reject) => {
                rejectPut1 = reject;
              });
            }
            if (sentBodies.length === 2) {
              return new Promise((resolve) => {
                resolvePut2 = resolve;
              });
            }
            return Promise.resolve({
              data: { ...body, updatedAt: "2026-12-29T19:36:40Z" },
              response: new Response(null, {
                headers: { ETag: `"${hexTokR23(0x2265)}"` },
              }),
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];
      const ctx = {
        client,
        fallbackLens: "topology" as const,
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      };

      const createdGroup = {
        height: 220,
        id: "grp_echo_then_fail",
        label: "Echoed Group",
        nodeIds: [] as string[],
        width: 360,
        x: 620,
        y: 60,
      };
      store.recordGroupCreate(createdGroup);
      store.recordOrdinaryGroupMemberChange(
        "grp_echo_then_fail",
        "task:t1",
        "add",
      );
      store.scheduleLayoutPut(ctx);
      await waitUntil(() => sentBodies.length === 1, "P2-6 PUT 1 dispatched");

      // Authoritative GET echoes grp_echo_then_fail while PUT #1 is in flight!
      const tEcho = store.beginAuthoritativeSnapshotFetch();
      const normEcho = store.ingestAuthoritativeSnapshot(
        {
          ...base,
          layout: {
            ...base.layout,
            groups: [
              ...base.layout.groups,
              { ...createdGroup, nodeIds: ["task:t1"] },
            ],
          },
          revision: "rev-r22-p26-echoed",
        },
        tEcho,
        { concurrencyToken: tokEcho },
      );
      store.endAuthoritativeSnapshotFetch(tEcho.fetchEpoch);
      qc.setQueryData(key, normEcho);

      // PUT #1 fails with retryable 409 (not 504 uncertain confirmation, which
      // retires confirmed creations per R34-P2-1) -> clears in-flight trackers
      // while retaining groupCreated.echoSeen === true for retry tracker reseeding!
      rejectPut1(
        Object.assign(new Error("Conflict"), {
          code: "OPS_CANVAS_LAYOUT_CONFLICT",
          status: 409,
        }),
      );
      await waitUntil(
        () => sentBodies.length === 2,
        "P2-6 retry PUT 2 dispatched",
      );

      // [R24 P3-3] Assert retry tracker reseeding directly at dispatch barrier
      // AND queue delete of `grp_echo_then_fail` (removing persistent `groupCreated`!)
      // so ONLY the reseeded `inFlightGroupCreateTrackers.echoSeen === true` can
      // detect the subsequent remote deletion while retry PUT #2 is in flight!
      const retryInternals = store as unknown as {
        groupCreated: Map<string, unknown>;
        inFlightGroupCreateTrackers: Map<
          string,
          { echoSeen: boolean; remoteDeleted: boolean }
        >;
      };
      expect(
        retryInternals.inFlightGroupCreateTrackers.get("grp_echo_then_fail")
          ?.echoSeen,
      ).toBe(true);
      store.recordGroupDelete("grp_echo_then_fail");
      expect(retryInternals.groupCreated.has("grp_echo_then_fail")).toBe(false);

      // Queue another edit so PUT #3 inspects final layout after PUT #2 ACK!
      store.recordNodePos("task:t1", 135, 80);
      store.scheduleLayoutPut(ctx);

      // While retry PUT #2 is IN FLIGHT (and groupCreated is ALREADY gone!), remote writer deletes grp_echo_then_fail!
      const tDel = store.beginAuthoritativeSnapshotFetch();
      const normDel = store.ingestAuthoritativeSnapshot(
        { ...base, revision: "rev-r22-p26-remote-deleted-mid-retry" },
        tDel,
        { concurrencyToken: tokDeleted },
      );
      store.endAuthoritativeSnapshotFetch(tDel.fetchEpoch);
      qc.setQueryData(key, normDel);
      expect(
        retryInternals.inFlightGroupCreateTrackers.get("grp_echo_then_fail")
          ?.remoteDeleted,
      ).toBe(true);

      // Resolve retry PUT #2 ACK -> reseeded tracker MUST prevent resurrecting grp_echo_then_fail!
      resolvePut2({
        data: { ...sentBodies[1]!, updatedAt: "2026-12-29T19:36:30Z" },
        response: new Response(null, {
          headers: { ETag: `"${hexTokR23(0x2264)}"` },
        }),
      });
      await waitUntil(
        () => sentBodies.length === 3 && !store.isQueueBusy(),
        "P2-6 PUT 3 settled without resurrecting group",
      );

      expect(
        sentBodies[2]!.groups.find((g) => g.id === "grp_echo_then_fail"),
      ).toBeUndefined();
      expect(
        qc
          .getQueryData<OpsCanvasSnapshotResponse>(key)
          ?.layout.groups.find((g) => g.id === "grp_echo_then_fail"),
      ).toBeUndefined();
      expect(errors.some((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT")).toBe(
        true,
      );
      unsub();
    }

    // (b) [R23 F9] Non-authoritative external setQueryData projecting locally
    //     created G MUST NOT fabricate persistent created.echoSeen; genuine GET
    //     omitting never-created G MUST preserve G & its member for clean retry!
    {
      const tok0 = hexTokR23(0x2391);
      const tokGet = hexTokR23(0x2392);
      const tokCommitted = hexTokR23(0x2393);
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = "t_r23_f9_non_authoritative_echo_blocked";
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const base = makeR22Base();
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      const sentBodies: OpsCanvasSnapshotResponse["layout"][] = [];
      const errors: Array<{ code: string }> = [];
      let rejectPut1!: (err: unknown) => void;
      const client = {
        api: {
          GET: () =>
            Promise.resolve({
              data: { ...base, revision: "rev-r23-f9-genuine-get-omits-g" },
              response: new Response(null, {
                headers: { ETag: `"${tokGet}"` },
              }),
            }),
          PUT: (_path: string, opts: { body: unknown }) => {
            const body = opts.body as OpsCanvasSnapshotResponse["layout"];
            sentBodies.push(body);
            if (sentBodies.length === 1) {
              return new Promise((_resolve, reject) => {
                rejectPut1 = reject;
              });
            }
            return Promise.resolve({
              data: { ...body, updatedAt: "2026-12-29T19:39:30Z" },
              response: new Response(null, {
                headers: { ETag: `"${tokCommitted}"` },
              }),
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];
      const ctx = {
        client,
        fallbackLens: "topology" as const,
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      };

      const localGroup = {
        height: 220,
        id: "grp_f9_never_echoed",
        label: "Local Uncommitted",
        nodeIds: [] as string[],
        width: 360,
        x: 620,
        y: 60,
      };
      store.recordGroupCreate(localGroup);
      store.recordOrdinaryGroupMemberChange(
        "grp_f9_never_echoed",
        "task:t1",
        "add",
      );
      store.scheduleLayoutPut(ctx);
      await waitUntil(() => sentBodies.length === 1, "F9 PUT 1 dispatched");

      // [R24 P2-4] While PUT #1 is STILL IN FLIGHT, write TWO non-authoritative
      // external setQueryData projections (first `[task:t1]`, then `[]`) ->
      // MUST NOT fabricate in-flight member `echoSeen` or `remoteOverridden`
      // and MUST NOT erase the uncommitted member addition `task:t1`!
      qc.setQueryData(key, {
        ...base,
        layout: {
          ...base.layout,
          groups: [
            ...base.layout.groups,
            { ...localGroup, nodeIds: ["task:t1"] },
          ],
        },
        revision: "rev-r24-p24-non-auth-in-flight-with-member",
      });
      qc.setQueryData(key, {
        ...base,
        layout: {
          ...base.layout,
          groups: [...base.layout.groups, { ...localGroup, nodeIds: [] }],
        },
        revision: "rev-r24-p24-non-auth-in-flight-empty-members",
      });

      // PUT #1 fails transiently (504) BEFORE any server echo!
      rejectPut1(
        Object.assign(new Error("Gateway Timeout"), {
          code: "INTERNAL_ERROR",
          status: 504,
        }),
      );
      await waitUntil(() => !store.isQueueBusy(), "F9 PUT 1 failed");

      // External non-authoritative setQueryData writes a snapshot containing
      // locally projected `grp_f9_never_echoed` -> MUST NOT set created.echoSeen!
      qc.setQueryData(key, {
        ...base,
        layout: {
          ...base.layout,
          groups: [
            ...base.layout.groups,
            { ...localGroup, nodeIds: ["task:t1"] },
          ],
        },
        revision: "rev-r23-f9-external-local-projection",
      });

      // Next genuine authoritative GET omits never-created `grp_f9_never_echoed` ->
      // MUST NOT wipe `grp_f9_never_echoed` or its member `task:t1`!
      const tAuth = store.beginAuthoritativeSnapshotFetch();
      const normAuth = store.ingestAuthoritativeSnapshot(
        { ...base, revision: "rev-r23-f9-auth-omits-g" },
        tAuth,
        { concurrencyToken: tokGet },
      );
      store.endAuthoritativeSnapshotFetch(tAuth.fetchEpoch);
      qc.setQueryData(key, normAuth);

      // Retry PUT #2 commits `grp_f9_never_echoed` with `task:t1` intact and 0 conflict!
      store.scheduleLayoutPut(ctx);
      await waitUntil(
        () => sentBodies.length === 2 && !store.isQueueBusy(),
        "F9 retry PUT 2 committed",
      );
      const committed = sentBodies[1]!.groups.find(
        (g) => g.id === "grp_f9_never_echoed",
      );
      expect(committed).toBeDefined();
      expect(committed?.nodeIds).toContain("task:t1");
      expect(errors.some((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT")).toBe(
        false,
      );
      unsub();
    }
  });

  it("[R22 P2-7 & R23 F1 & N3] aborts queued empty-group deletion on same-field Old->New->Old reversal across BOTH HTTP 200 ACK and lost/failed PUT response while preserving independent queued edits", async () => {
    for (const variant of ["label", "size"] as const) {
      for (const settlement of [
        "ack200",
        "lost500",
        "lost500WithIndependentEdit",
      ] as const) {
        const seed =
          (variant === "label" ? 0x2270 : 0x2280) +
          (settlement === "ack200"
            ? 0
            : settlement === "lost500"
              ? 0x100
              : 0x200);
        const tok0 = hexTokR23(seed + 1);
        const tokEcho = hexTokR23(seed + 2);
        const tokRevert = hexTokR23(seed + 3);
        const qc = new QueryClient({
          defaultOptions: { queries: { gcTime: 60_000, retry: false } },
        });
        const tid = `t_r23_f1_reversal_${variant}_${settlement}`;
        const key = opsCanvasSnapshotQueryKey(tid);
        const store = getOpsCanvasTenantSyncStore(qc, tid);
        const unsub = store.subscribe(() => {});
        // Empty ordinary group fixture (`nodeIds: []`, matching handleDeleteEmptyGroup!)
        const base = makeR22Base({ emptyGroup: true });
        const t0 = store.beginAuthoritativeSnapshotFetch();
        const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
          concurrencyToken: tok0,
        });
        store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
        qc.setQueryData(key, norm0);

        const sentBodies: OpsCanvasSnapshotResponse["layout"][] = [];
        const errors: Array<{ code: string }> = [];
        let resolvePutA!: (res: {
          data: OpsCanvasSnapshotResponse["layout"];
          response: Response;
        }) => void;
        let rejectPutA!: (err: unknown) => void;
        const client = {
          api: {
            GET: () =>
              Promise.resolve({
                data: qc.getQueryData<OpsCanvasSnapshotResponse>(key) ?? base,
                response: new Response(null, {
                  headers: { ETag: `"${tokRevert}"` },
                }),
              }),
            PUT: (_path: string, opts: { body: unknown }) => {
              const body = opts.body as OpsCanvasSnapshotResponse["layout"];
              sentBodies.push(body);
              if (sentBodies.length === 1) {
                return new Promise((resolve, reject) => {
                  resolvePutA = resolve;
                  rejectPutA = reject;
                });
              }
              return Promise.resolve({
                data: { ...body, updatedAt: "2026-12-29T19:37:30Z" },
                response: new Response(null, {
                  headers: { ETag: `"${hexTokR23(seed + 9)}"` },
                }),
              });
            },
          },
        } as unknown as Parameters<
          OpsCanvasTenantSyncStore["scheduleLayoutPut"]
        >[0]["client"];
        const ctx = {
          client,
          fallbackLens: "topology" as const,
          fallbackViewport: { x: 0, y: 0, zoom: 1 },
          onError: (err: { code: string }) => errors.push(err),
          queryClient: qc,
          stageSize: { height: 800, width: 1200 },
        };

        // A edits empty group grp_zone (Old -> New OR 440 -> 520)
        if (variant === "label") {
          store.recordGroupLabel("grp_zone", "New");
        } else {
          store.recordGroupSize("grp_zone", 520, 260);
        }
        store.scheduleLayoutPut(ctx);
        await waitUntil(() => sentBodies.length === 1, `F1 PUT A (${tid})`);

        // B queues delete of empty group grp_zone (capturing baseGroup = Old / 440)
        store.recordGroupDelete("grp_zone");
        if (settlement === "lost500WithIndependentEdit") {
          store.recordNodePos("task:t2", 615, 80);
        }
        store.scheduleLayoutPut(ctx);

        // GET #1 echoes New / 520
        const tEcho = store.beginAuthoritativeSnapshotFetch();
        const echoSnap = store.ingestAuthoritativeSnapshot(
          {
            ...base,
            layout: {
              ...base.layout,
              groups: [
                {
                  ...base.layout.groups[0]!,
                  ...(variant === "label" ? { label: "New" } : { width: 520 }),
                },
              ],
            },
            revision: `rev-r23-f1-${variant}-${settlement}-echo`,
          },
          tEcho,
          { concurrencyToken: tokEcho },
        );
        store.endAuthoritativeSnapshotFetch(tEcho.fetchEpoch);
        qc.setQueryData(key, echoSnap);

        // GET #2 has remote writer revert back to Old / 440 with newer token tokRevert!
        const tRev = store.beginAuthoritativeSnapshotFetch();
        const revSnap = store.ingestAuthoritativeSnapshot(
          {
            ...base,
            revision: `rev-r23-f1-${variant}-${settlement}-reverted`,
          },
          tRev,
          { concurrencyToken: tokRevert },
        );
        store.endAuthoritativeSnapshotFetch(tRev.fetchEpoch);
        qc.setQueryData(key, revSnap);

        if (settlement === "ack200") {
          resolvePutA({
            data: { ...sentBodies[0]!, updatedAt: "2026-12-29T19:37:10Z" },
            response: new Response(null, {
              headers: { ETag: `"${tokEcho}"` },
            }),
          });
          await waitUntil(
            () => errors.length === 1 && !store.isQueueBusy(),
            `F1 ack200 settled (${tid})`,
          );
          expect(sentBodies.length).toBe(1);
          expect(errors).toEqual([{ code: "OPS_CANVAS_LAYOUT_CONFLICT" }]);
        } else {
          // Lost PUT response / 5xx network failure!
          rejectPutA(
            Object.assign(new Error("Gateway Timeout"), {
              code: "INTERNAL_ERROR",
              status: 504,
            }),
          );
          const expectedPuts =
            settlement === "lost500WithIndependentEdit" ? 2 : 1;
          await waitUntil(
            () =>
              sentBodies.length === expectedPuts &&
              errors.some((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT") &&
              !store.isQueueBusy(),
            `F1 lost response settled (${tid})`,
          );
          expect(sentBodies.length).toBe(expectedPuts);
          expect(
            errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
          ).toHaveLength(1);
          if (settlement === "lost500WithIndependentEdit") {
            expect(sentBodies[1]!.nodes["task:t2"]?.x).toBe(615);
            // Independent PUT #2 MUST preserve grp_zone (NOT delete it!)
            const keptInPut2 = sentBodies[1]!.groups.find(
              (g) => g.id === "grp_zone",
            );
            expect(keptInPut2?.label).toBe("Old");
            expect(keptInPut2?.width).toBe(440);
          }
        }

        const keptGroup = qc
          .getQueryData<OpsCanvasSnapshotResponse>(key)
          ?.layout.groups.find((g) => g.id === "grp_zone");
        expect(keptGroup?.label).toBe("Old");
        expect(keptGroup?.width).toBe(440);

        unsub();
        await waitUntil(
          () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
          `F1 evict (${tid})`,
        );
        expect(
          (qc.getQueryCache() as unknown as { listeners: Set<unknown> })
            .listeners.size,
        ).toBe(0);
      }
    }
  });

  it("[R24 P2-1] lost creation response (504) never authorizes deleting a remotely edited group across both GET-before-504 and 504-before-GET orderings", async () => {
    // Ordering 1: Authoritative GET with remote rename + T2 arrives BEFORE 504 (both without and with independent edit C)
    for (const withIndependentC of [false, true]) {
      const seed = withIndependentC ? 0x2415 : 0x2410;
      const tok0 = hexTokR23(seed + 1);
      const tokRenamed = hexTokR23(seed + 2);
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = `t_r24_p21_ord1_${withIndependentC ? "withC" : "noC"}`;
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const base = makeR22Base({ emptyGroup: true });
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      const sentBodies: OpsCanvasSnapshotResponse["layout"][] = [];
      const errors: Array<{ code: string }> = [];
      let rejectPutA!: (err: unknown) => void;
      const client = {
        api: {
          GET: () =>
            Promise.resolve({
              data: qc.getQueryData<OpsCanvasSnapshotResponse>(key) ?? base,
              response: new Response(null, {
                headers: { ETag: `"${tokRenamed}"` },
              }),
            }),
          PUT: (_path: string, opts: { body: unknown }) => {
            const body = opts.body as OpsCanvasSnapshotResponse["layout"];
            sentBodies.push(body);
            if (sentBodies.length === 1) {
              return new Promise((_resolve, reject) => {
                rejectPutA = reject;
              });
            }
            return Promise.resolve({
              data: { ...body, updatedAt: "2026-12-29T21:10:30Z" },
              response: new Response(null, {
                headers: { ETag: `"${hexTokR23(seed + 9)}"` },
              }),
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];
      const ctx = {
        client,
        fallbackLens: "topology" as const,
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      };

      const createdG = {
        height: 220,
        id: "grp_p21_created",
        label: "Created Local",
        nodeIds: [] as string[],
        width: 360,
        x: 620,
        y: 60,
      };
      store.recordGroupCreate(createdG);
      store.scheduleLayoutPut(ctx);
      await waitUntil(() => sentBodies.length === 1, "P2-1 Ord1 PUT A sent");

      // Queue delete B before any echo (freezes dispatched creation payload as baseGroup!)
      store.recordGroupDelete("grp_p21_created");
      if (withIndependentC) {
        store.recordNodePos("task:t2", 675, 80);
      }
      store.scheduleLayoutPut(ctx);

      // Server committed A, then remote writer renamed grp_p21_created -> authoritative GET arrives with T2!
      const tRemote = store.beginAuthoritativeSnapshotFetch();
      const snapRenamed = store.ingestAuthoritativeSnapshot(
        {
          ...base,
          layout: {
            ...base.layout,
            groups: [
              ...base.layout.groups,
              { ...createdG, label: "Remote Renamed" },
            ],
          },
          revision: `rev-r24-p21-ord1-renamed-${withIndependentC}`,
        },
        tRemote,
        { concurrencyToken: tokRenamed },
      );
      store.endAuthoritativeSnapshotFetch(tRemote.fetchEpoch);
      qc.setQueryData(key, snapRenamed);

      // PUT A's HTTP response is lost (504)!
      rejectPutA(
        Object.assign(new Error("Gateway Timeout"), {
          code: "INTERNAL_ERROR",
          status: 504,
        }),
      );
      const expectedPuts = withIndependentC ? 2 : 1;
      await waitUntil(
        () =>
          sentBodies.length === expectedPuts &&
          errors.some((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT") &&
          !store.isQueueBusy(),
        `P2-1 Ord1 settled (${withIndependentC})`,
      );

      expect(sentBodies.length).toBe(expectedPuts);
      expect(
        errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
      ).toHaveLength(1);
      if (withIndependentC) {
        expect(sentBodies[1]!.nodes["task:t2"]?.x).toBe(675);
        expect(
          sentBodies[1]!.groups.find((g) => g.id === "grp_p21_created")?.label,
        ).toBe("Remote Renamed");
      }
      expect(
        qc
          .getQueryData<OpsCanvasSnapshotResponse>(key)
          ?.layout.groups.find((g) => g.id === "grp_p21_created")?.label,
      ).toBe("Remote Renamed");

      unsub();
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        `P2-1 Ord1 evict (${withIndependentC})`,
      );
      expect(
        (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
          .size,
      ).toBe(0);
    }

    // Ordering 2: 504 arrives BEFORE authoritative GET with remote rename (409 rebase GET brings renamed G + T2!)
    {
      const tok0 = hexTokR23(0x2421);
      const tokRenamed = hexTokR23(0x2422);
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = "t_r24_p21_ord2_504_before_get";
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const base = makeR22Base({ emptyGroup: true });
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      const createdG = {
        height: 220,
        id: "grp_p21_ord2",
        label: "Created Local",
        nodeIds: [] as string[],
        width: 360,
        x: 620,
        y: 60,
      };
      const renamedRemoteSnap: OpsCanvasSnapshotResponse = {
        ...base,
        layout: {
          ...base.layout,
          groups: [
            ...base.layout.groups,
            { ...createdG, label: "Remote Renamed After 504" },
          ],
        },
        revision: "rev-r24-p21-ord2-renamed",
      };
      const sentBodies: Array<
        OpsCanvasSnapshotResponse["layout"] & {
          readonly expectedConcurrencyToken?: string;
          readonly knownGroupIds?: readonly string[];
        }
      > = [];
      const errors: Array<{ code: string }> = [];
      let rejectPutA!: (err: unknown) => void;
      let getCalls = 0;
      const client = {
        api: {
          GET: () => {
            getCalls += 1;
            return Promise.resolve({
              data: renamedRemoteSnap,
              response: new Response(null, {
                headers: { ETag: `"${tokRenamed}"` },
              }),
            });
          },
          PUT: (_path: string, opts: { body: unknown }) => {
            const body = opts.body as OpsCanvasSnapshotResponse["layout"] & {
              readonly expectedConcurrencyToken?: string;
              readonly knownGroupIds?: readonly string[];
            };
            sentBodies.push(body);
            if (sentBodies.length === 1) {
              return new Promise((_resolve, reject) => {
                rejectPutA = reject;
              });
            }
            throw new Error(
              `Unexpected follow-up PUT erasing remote rename in P2-1 Ord2`,
            );
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];
      const ctx = {
        client,
        fallbackLens: "topology" as const,
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      };

      store.recordGroupCreate(createdG);
      store.scheduleLayoutPut(ctx);
      await waitUntil(() => sentBodies.length === 1, "P2-1 Ord2 PUT A sent");

      store.recordGroupDelete("grp_p21_ord2");
      store.scheduleLayoutPut(ctx);

      // 504 arrives BEFORE any GET!
      rejectPutA(
        Object.assign(new Error("Gateway Timeout"), {
          code: "INTERNAL_ERROR",
          status: 504,
        }),
      );
      await waitUntil(
        () =>
          errors.some((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT") &&
          !store.isQueueBusy(),
        "P2-1 Ord2 aborted after authoritative post-504 GET",
      );

      // R25 [F4 & N1]: Post-504 authoritative GET runs BEFORE any PUT #2,
      // detects `Remote Renamed After 504`, and aborts B with strictly 1 PUT!
      expect(getCalls).toBe(1);
      expect(sentBodies.length).toBe(1);
      expect(
        errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
      ).toHaveLength(1);
      expect(
        qc
          .getQueryData<OpsCanvasSnapshotResponse>(key)
          ?.layout.groups.find((g) => g.id === "grp_p21_ord2")?.label,
      ).toBe("Remote Renamed After 504");

      unsub();
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        "P2-1 Ord2 evict",
      );
      expect(
        (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
          .size,
      ).toBe(0);
    }

    // Ordering 2b (N1): 504 after A ACTUALLY committed unedited -> post-504
    // authoritative GET returns G unmodified with tokCreated -> PUT #2 sends
    // exact expectedConcurrencyToken=tokCreated, knownGroupIds containing G,
    // and outgoing groups omitting G!
    {
      const tok0 = hexTokR23(0x2426);
      const tokCreated = hexTokR23(0x2427);
      const tokDeleted = hexTokR23(0x2428);
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = "t_r24_p21_504_committed_unedited";
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const base = makeR22Base({ emptyGroup: true });
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      const createdG = {
        height: 240,
        id: "grp_p21_ord2b",
        label: "Created Unedited",
        nodeIds: [] as string[],
        width: 360,
        x: 620,
        y: 60,
      };
      const committedUneditedSnap: OpsCanvasSnapshotResponse = {
        ...base,
        layout: {
          ...base.layout,
          groups: [...base.layout.groups, createdG],
        },
        revision: "rev-r25-p21-ord2b-unedited",
      };
      const sentBodies: Array<
        OpsCanvasSnapshotResponse["layout"] & {
          readonly expectedConcurrencyToken?: string;
          readonly knownGroupIds?: readonly string[];
        }
      > = [];
      let rejectPutA!: (err: unknown) => void;
      const client = {
        api: {
          GET: () =>
            Promise.resolve({
              data: committedUneditedSnap,
              response: new Response(null, {
                headers: { ETag: `"${tokCreated}"` },
              }),
            }),
          PUT: (_path: string, opts: { body: unknown }) => {
            const body = opts.body as OpsCanvasSnapshotResponse["layout"] & {
              readonly expectedConcurrencyToken?: string;
              readonly knownGroupIds?: readonly string[];
            };
            sentBodies.push(body);
            if (sentBodies.length === 1) {
              return new Promise((_resolve, reject) => {
                rejectPutA = reject;
              });
            }
            return Promise.resolve({
              data: { ...body, updatedAt: "2026-12-29T21:45:00Z" },
              response: new Response(null, {
                headers: { ETag: `"${tokDeleted}"` },
              }),
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];
      const ctx = {
        client,
        fallbackLens: "topology" as const,
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      };

      store.recordGroupCreate(createdG);
      store.scheduleLayoutPut(ctx);
      await waitUntil(() => sentBodies.length === 1, "P2-1 Ord2b PUT A sent");
      store.recordGroupDelete("grp_p21_ord2b");
      store.scheduleLayoutPut(ctx);

      rejectPutA(
        Object.assign(new Error("Gateway Timeout"), {
          code: "INTERNAL_ERROR",
          status: 504,
        }),
      );
      await waitUntil(
        () => sentBodies.length === 2 && !store.isQueueBusy(),
        "P2-1 Ord2b PUT #2 committed delete",
      );

      expect(sentBodies[1]!.expectedConcurrencyToken).toBe(tokCreated);
      expect([...(sentBodies[1]!.knownGroupIds ?? [])].sort()).toEqual([
        "grp_p21_ord2b",
        "grp_zone",
      ]);
      expect(sentBodies[1]!.groups.map((g) => g.id).sort()).toEqual([
        "grp_zone",
      ]);

      unsub();
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        "P2-1 Ord2b evict",
      );
      expect(
        (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
          .size,
      ).toBe(0);
    }
  });

  it("[R24 P2-2] concurrent deletion of a confirmed known group (baseGroup !== null) retires tombstone on 409 rebase GET with 0 redundant PUTs and 0 leaked stores/listeners", async () => {
    for (const withIndependentC of [false, true]) {
      const seed = withIndependentC ? 0x2435 : 0x2430;
      const tok0 = hexTokR23(seed + 1);
      const tokDeleted = hexTokR23(seed + 2);
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = `t_r24_p22_known_del_vs_del_${withIndependentC ? "withC" : "alone"}`;
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const base = makeR22Base({ emptyGroup: true });
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      const sentBodies: OpsCanvasSnapshotResponse["layout"][] = [];
      const errors: Array<{ code: string }> = [];
      let getCalls = 0;
      const client = {
        api: {
          GET: () => {
            getCalls += 1;
            return Promise.resolve({
              data: {
                ...base,
                layout: { ...base.layout, groups: [] },
                revision: `rev-r24-p22-already-deleted-${withIndependentC}`,
              },
              response: new Response(null, {
                headers: { ETag: `"${tokDeleted}"` },
              }),
            });
          },
          PUT: (_path: string, opts: { body: unknown }) => {
            const body = opts.body as OpsCanvasSnapshotResponse["layout"];
            sentBodies.push(body);
            if (sentBodies.length === 1) {
              return Promise.reject(new OpsCanvasLayoutConflictError());
            }
            return Promise.resolve({
              data: { ...body, updatedAt: "2026-12-29T21:12:00Z" },
              response: new Response(null, {
                headers: { ETag: `"${hexTokR23(seed + 9)}"` },
              }),
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];

      // Delete confirmed known empty group `grp_zone` (baseGroup !== null!)
      store.recordGroupDelete("grp_zone");
      if (withIndependentC) {
        store.recordNodePos("task:t2", 710, 80);
      }
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });

      const expectedPuts = withIndependentC ? 2 : 1;
      await waitUntil(
        () =>
          getCalls === 1 &&
          sentBodies.length === expectedPuts &&
          !store.isQueueBusy(),
        `P2-2 settled (${withIndependentC})`,
      );

      expect(getCalls).toBe(1);
      expect(sentBodies.length).toBe(expectedPuts);
      expect(errors).toEqual([]);
      if (withIndependentC) {
        expect(sentBodies[1]!.nodes["task:t2"]?.x).toBe(710);
        expect(sentBodies[1]!.groups).toEqual([]);
      }
      const internals = store as unknown as {
        groupDeleted: Map<string, unknown>;
      };
      expect(internals.groupDeleted.size).toBe(0);

      unsub();
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        `P2-2 evict (${withIndependentC})`,
      );
      expect(
        (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
          .size,
      ).toBe(0);
    }
  });

  it("[R24 P2-5] suppresses immediate consumer delivery during resync and PUT settlement so pre-PUT guarded GET aborts with 0 PUTs and lost-response reversal delivers transport error before conflict", async () => {
    // Trace A: Registered active error consumer + markPendingResync() + sole edit deletes known empty group G ->
    // pre-PUT guarded GET returns concurrent rename of G -> 0 PUTs dispatched, conflict delivered ONCE!
    {
      const tok0 = hexTokR23(0x2451);
      const tokRenamed = hexTokR23(0x2452);
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = "t_r24_p25_trace_a_resync_gate";
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const errors: Array<{ code: string }> = [];
      const unregConsumer = registerOpsCanvasErrorConsumer(qc, tid, (err) => {
        errors.push(err);
        return true;
      });
      const base = makeR22Base({ emptyGroup: true });
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      let getCalls = 0;
      let putCalls = 0;
      const client = {
        api: {
          GET: () => {
            getCalls += 1;
            return Promise.resolve({
              data: {
                ...base,
                layout: {
                  ...base.layout,
                  groups: [{ ...base.layout.groups[0]!, label: "Renamed!" }],
                },
                revision: "rev-r24-p25-trace-a-renamed",
              },
              response: new Response(null, {
                headers: { ETag: `"${tokRenamed}"` },
              }),
            });
          },
          PUT: () => {
            putCalls += 1;
            return Promise.resolve({ data: base.layout });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];

      store.markPendingResync();
      store.recordGroupDelete("grp_zone");
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err) => {
          errors.push(err);
          return true;
        },
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });

      await waitUntil(
        () => getCalls === 1 && errors.length === 1 && !store.isQueueBusy(),
        "P2-5 Trace A settled",
      );
      expect(putCalls).toBe(0); // ZERO unintended full layout PUT!
      expect(errors).toEqual([{ code: "OPS_CANVAS_LAYOUT_CONFLICT" }]);

      unregConsumer();
      unsub();
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        "P2-5 Trace A evict",
      );
      expect(
        (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
          .size,
      ).toBe(0);
    }

    // Trace B: Registered active error consumer + lost-response 504 reversal without independent edit ->
    // transport error delivered FIRST, OPS_CANVAS_LAYOUT_CONFLICT delivered LAST (so single-slot UI shows conflict!)
    {
      const tok0 = hexTokR23(0x2455);
      const tokEcho = hexTokR23(0x2456);
      const tokRevert = hexTokR23(0x2457);
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = "t_r24_p25_trace_b_error_order";
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const errors: Array<{ code: string }> = [];
      const unregConsumer = registerOpsCanvasErrorConsumer(qc, tid, (err) => {
        errors.push(err);
        return true;
      });
      const base = makeR22Base({ emptyGroup: true });
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      let rejectPutA!: (err: unknown) => void;
      const sentBodies: OpsCanvasSnapshotResponse["layout"][] = [];
      const client = {
        api: {
          GET: () =>
            Promise.resolve({
              data: qc.getQueryData<OpsCanvasSnapshotResponse>(key) ?? base,
              response: new Response(null, {
                headers: { ETag: `"${tokRevert}"` },
              }),
            }),
          PUT: (_path: string, opts: { body: unknown }) => {
            const body = opts.body as OpsCanvasSnapshotResponse["layout"];
            sentBodies.push(body);
            if (sentBodies.length === 1) {
              return new Promise((_resolve, reject) => {
                rejectPutA = reject;
              });
            }
            throw new Error("Unexpected 2nd PUT in P2-5 Trace B");
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];
      const ctx = {
        client,
        fallbackLens: "topology" as const,
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => {
          errors.push(err);
          return true;
        },
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      };

      store.recordGroupLabel("grp_zone", "New");
      store.scheduleLayoutPut(ctx);
      await waitUntil(() => sentBodies.length === 1, "P2-5 Trace B PUT A sent");

      store.recordGroupDelete("grp_zone");
      store.scheduleLayoutPut(ctx);

      const tEcho = store.beginAuthoritativeSnapshotFetch();
      const echoSnap = store.ingestAuthoritativeSnapshot(
        {
          ...base,
          layout: {
            ...base.layout,
            groups: [{ ...base.layout.groups[0]!, label: "New" }],
          },
          revision: "rev-r24-p25-b-echo",
        },
        tEcho,
        { concurrencyToken: tokEcho },
      );
      store.endAuthoritativeSnapshotFetch(tEcho.fetchEpoch);
      qc.setQueryData(key, echoSnap);

      const tRev = store.beginAuthoritativeSnapshotFetch();
      const revSnap = store.ingestAuthoritativeSnapshot(
        { ...base, revision: "rev-r24-p25-b-revert" },
        tRev,
        { concurrencyToken: tokRevert },
      );
      store.endAuthoritativeSnapshotFetch(tRev.fetchEpoch);
      qc.setQueryData(key, revSnap);

      rejectPutA(
        Object.assign(new Error("Gateway Timeout"), {
          code: "INTERNAL_ERROR",
          status: 504,
        }),
      );
      await waitUntil(
        () => errors.length === 2 && !store.isQueueBusy(),
        "P2-5 Trace B settled",
      );
      expect(sentBodies.length).toBe(1);
      // Exact order: transport error FIRST, conflict LAST!
      expect(errors).toEqual([
        { code: "INTERNAL_ERROR" },
        { code: "OPS_CANVAS_LAYOUT_CONFLICT" },
      ]);

      unregConsumer();
      unsub();
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        "P2-5 Trace B evict",
      );
      expect(
        (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
          .size,
      ).toBe(0);
    }
  });

  it("[R24 P2-6] preserves undelivered conflict across zero-delay idle eviction during unmount->remount gap on warm Query without leaking stores or listeners", async () => {
    const tok0 = hexTokR23(0x2461);
    const tokVisDel = hexTokR23(0x2462);
    const tokAck = hexTokR23(0x2463);
    const qc = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const tid = "t_r24_p26_gap_eviction_stash";
    const key = opsCanvasSnapshotQueryKey(tid);
    const storeA = getOpsCanvasTenantSyncStore(qc, tid);
    const unsubA = storeA.subscribe(() => {});
    let mountedA = true;
    const errorsA: Array<{ code: string }> = [];
    const unregA = registerOpsCanvasErrorConsumer(qc, tid, (err) => {
      if (!mountedA) return false;
      errorsA.push(err);
      return true;
    });
    const base = makeR22Base({ emptyGroup: true });
    const t0 = storeA.beginAuthoritativeSnapshotFetch();
    const norm0 = storeA.ingestAuthoritativeSnapshot(base, t0, {
      concurrencyToken: tok0,
    });
    storeA.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
    qc.setQueryData(key, norm0);

    let resolvePutA!: (res: {
      data: OpsCanvasSnapshotResponse["layout"];
      response: Response;
    }) => void;
    const sentBodies: OpsCanvasSnapshotResponse["layout"][] = [];
    const client = {
      api: {
        GET: () => Promise.resolve({ data: base }),
        PUT: (_path: string, opts: { body: unknown }) => {
          const body = opts.body as OpsCanvasSnapshotResponse["layout"];
          sentBodies.push(body);
          return new Promise((resolve) => {
            resolvePutA = resolve;
          });
        },
      },
    } as unknown as Parameters<
      OpsCanvasTenantSyncStore["scheduleLayoutPut"]
    >[0]["client"];

    storeA.recordGroupLabel("grp_zone", "Rename Before Gap");
    storeA.scheduleLayoutPut({
      client,
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      onError: (err) => {
        if (!mountedA) return false;
        errorsA.push(err);
        return true;
      },
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    });
    await waitUntil(() => sentBodies.length === 1, "P2-6 PUT A sent");

    // Visibility GET removes grp_zone -> latches conflict
    const tVis = storeA.beginAuthoritativeSnapshotFetch();
    const snapVis = storeA.ingestAuthoritativeSnapshot(
      {
        ...base,
        layout: { ...base.layout, groups: [] },
        revision: "rev-r24-p26-vis-del",
      },
      tVis,
      { concurrencyToken: tokVisDel },
    );
    storeA.endAuthoritativeSnapshotFetch(tVis.fetchEpoch);
    qc.setQueryData(key, snapVis);

    // View A unmounts BEFORE PUT A settles!
    mountedA = false;
    unregA();
    unsubA();

    // Delayed 200 ACK settles DURING the unmount->remount gap -> zero-delay eviction runs!
    resolvePutA({
      data: { ...sentBodies[0]!, updatedAt: "2026-12-29T21:15:10Z" },
      response: new Response(null, {
        headers: { ETag: `"${tokAck}"` },
      }),
    });
    await waitUntil(
      () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
      "P2-6 store evicted during unmount->remount gap",
    );
    expect(errorsA).toEqual([]);
    expect(
      (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
        .size,
    ).toBe(0);

    // Replacement View C mounts on the still-warm Query and registers active consumer ->
    // receives stashed conflict ONCE!
    const errorsC: Array<{ code: string }> = [];
    const unregC = registerOpsCanvasErrorConsumer(qc, tid, (err) => {
      errorsC.push(err);
      return true;
    });
    expect(errorsC).toEqual([{ code: "OPS_CANVAS_LAYOUT_CONFLICT" }]);

    // Second consumer registration receives NOTHING (consume-once)!
    const errorsD: Array<{ code: string }> = [];
    const unregD = registerOpsCanvasErrorConsumer(qc, tid, (err) => {
      errorsD.push(err);
      return true;
    });
    expect(errorsD).toEqual([]);

    unregD();
    unregC();
    await waitUntil(
      () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
      "P2-6 store re-evicted cleanly after C & D unmount",
    );
    expect(
      (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
        .size,
    ).toBe(0);
  });

  it("[R25 F1] delayed public-hook ACK never restores stale T0 onto externally replaced B after eviction, and synchronous subscribers see final T1 immediately during notify()", async () => {
    // Subcase A: Eviction -> external replacement B -> store recreation -> delayed ACK
    {
      const tok0 = hexTokR23(0x2501);
      const tok1 = hexTokR23(0x2502);
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = "t_r25_f1_delayed_ack_after_evict";
      const key = opsCanvasSnapshotQueryKey(tid);
      const store1 = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub1 = store1.subscribe(() => {});
      const snapA = makeR22Base({ emptyGroup: true });
      const t0 = store1.beginAuthoritativeSnapshotFetch();
      const normA = store1.ingestAuthoritativeSnapshot(snapA, t0, {
        concurrencyToken: tok0,
      });
      store1.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, normA);

      // Unsubscribe & allow idle eviction (warm Query retains A's record)
      unsub1();
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        "F1 store1 evicted",
      );

      // External replacement with B (different geometry & topology) while evicted
      const snapB: OpsCanvasSnapshotResponse = {
        ...normA,
        layout: {
          ...normA.layout,
          nodes: {
            ...normA.layout.nodes,
            "task:t1": { height: 144, width: 300, x: 480, y: 120 },
          },
        },
        nodes: [
          ...normA.nodes,
          {
            blockedBy: [],
            id: "task:t_ext_b",
            kind: "task",
            status: "waiting",
            summary: "External node B",
            taskId: "t_ext_b",
            title: "External B",
            triggers: [],
            updatedAt: "2026-12-29T21:50:00Z",
          },
        ],
        revision: "rev-r25-f1-external-b",
      };
      qc.setQueryData(key, snapB);
      const storedB = qc.getQueryData<OpsCanvasSnapshotResponse>(key)!;
      expect(readQuerySnapshotTokenProvenance(qc, tid).provenance).toBeNull();

      // Recreate & subscribe store BEFORE delayed public-hook ACK arrives
      const store2 = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub2 = store2.subscribe(() => {});

      commitPublicSaveOpsCanvasLayoutAck(qc, tid, {
        baseSnapshot: normA,
        layout: {
          ...normA.layout,
          nodes: {
            ...normA.layout.nodes,
            "task:t1": { height: 144, width: 300, x: 260, y: 80 },
          },
        },
        parsedETag: { kind: "strong", token: tok1 },
      });

      // B MUST stay untouched and its provenance MUST remain null (NEVER T0!)
      expect(qc.getQueryData<OpsCanvasSnapshotResponse>(key)).toBe(storedB);
      expect(readQuerySnapshotTokenProvenance(qc, tid).provenance).toBeNull();
      expect(resolveSnapshotBoundProvenance(qc, tid, storedB)).toBeNull();
      expect(store2.getLastAcceptedConcurrencyToken()).toBeNull();

      unsub2();
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        "F1 store2 evicted",
      );
      expect(
        (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
          .size,
      ).toBe(0);
    }

    // Subcase B: Synchronous subscriber inside notify() observes final T1 immediately
    {
      const tok0 = hexTokR23(0x2503);
      const tok1 = hexTokR23(0x2504);
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = "t_r25_f1_sync_notify_order";
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const snapA = makeR22Base({ emptyGroup: true });
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const normA = store.ingestAuthoritativeSnapshot(snapA, t0, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, normA);

      const observedDuringNotify: Array<{
        readonly queryToken: string | null;
        readonly storeToken: string | null;
      }> = [];
      const unsub = store.subscribe(() => {
        const live = qc.getQueryData<OpsCanvasSnapshotResponse>(key);
        const prov = live
          ? resolveSnapshotBoundProvenance(qc, tid, live)
          : null;
        observedDuringNotify.push({
          queryToken: prov?.kind === "tokenized" ? prov.token : null,
          storeToken: store.getLastAcceptedConcurrencyToken(),
        });
      });

      const savedLayout: OpsCanvasSnapshotResponse["layout"] = {
        ...normA.layout,
        nodes: {
          ...normA.layout.nodes,
          "task:t1": { height: 144, width: 300, x: 245, y: 80 },
        },
        updatedAt: "2026-12-29T21:51:00Z",
      };
      commitPublicSaveOpsCanvasLayoutAck(qc, tid, {
        baseSnapshot: normA,
        layout: savedLayout,
        parsedETag: { kind: "strong", token: tok1 },
      });

      expect(observedDuringNotify).toEqual([
        { queryToken: tok1, storeToken: tok1 },
      ]);

      unsub();
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        "F1 sync notify store evicted",
      );
      expect(
        (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
          .size,
      ).toBe(0);
    }
  });

  it("[R25 F2] public-hook ACK reconciles surviving store deltas so a failed store move (150) never reverts a newer hook save (220) on subsequent unrelated store PUT", async () => {
    const tok0 = hexTokR23(0x2510);
    const tok1 = hexTokR23(0x2511);
    const tok2 = hexTokR23(0x2512);
    const qc = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const tid = "t_r25_f2_hook_reconcile";
    const key = opsCanvasSnapshotQueryKey(tid);
    const store = getOpsCanvasTenantSyncStore(qc, tid);
    const unsub = store.subscribe(() => {});
    const base = makeR22Base({ emptyGroup: true });
    const t0 = store.beginAuthoritativeSnapshotFetch();
    const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
      concurrencyToken: tok0,
    });
    store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
    qc.setQueryData(key, norm0);

    const sentBodies: Array<
      OpsCanvasSnapshotResponse["layout"] & {
        readonly expectedConcurrencyToken?: string;
      }
    > = [];
    const client = {
      api: {
        GET: () =>
          Promise.resolve({
            data: norm0,
            response: new Response(null, { headers: { ETag: `"${tok0}"` } }),
          }),
        PUT: (_path: string, opts: { body: unknown }) => {
          const body = opts.body as OpsCanvasSnapshotResponse["layout"] & {
            readonly expectedConcurrencyToken?: string;
          };
          sentBodies.push(body);
          if (sentBodies.length === 1) {
            return Promise.reject(
              Object.assign(new Error("Gateway Timeout"), {
                code: "INTERNAL_ERROR",
                status: 504,
              }),
            );
          }
          return Promise.resolve({
            data: { ...body, updatedAt: "2026-12-29T21:52:00Z" },
            response: new Response(null, { headers: { ETag: `"${tok2}"` } }),
          });
        },
      },
    } as unknown as Parameters<
      OpsCanvasTenantSyncStore["scheduleLayoutPut"]
    >[0]["client"];
    const ctx = {
      client,
      fallbackLens: "topology" as const,
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    };

    // Store move task:t1 100 -> 150 fails transiently 504 (delta retained)
    store.recordNodePos("task:t1", 150, 80);
    store.scheduleLayoutPut(ctx);
    await waitUntil(
      () => sentBodies.length === 1 && !store.isQueueBusy(),
      "F2 PUT #1 failed 504",
    );

    // Public-hook save commits task:t1 = 220 with strong token T1
    commitPublicSaveOpsCanvasLayoutAck(qc, tid, {
      baseSnapshot: norm0,
      layout: {
        ...norm0.layout,
        nodes: {
          ...norm0.layout.nodes,
          "task:t1": { height: 144, width: 300, x: 220, y: 80 },
        },
        updatedAt: "2026-12-29T21:51:30Z",
      },
      parsedETag: { kind: "strong", token: tok1 },
    });

    // Unrelated edit on task:t2 schedules store PUT #2 -> MUST submit t1=220 (NEVER stale 150!) with T1!
    store.recordNodePos("task:t2", 640, 80);
    store.scheduleLayoutPut(ctx);
    await waitUntil(
      () => sentBodies.length === 2 && !store.isQueueBusy(),
      "F2 PUT #2 committed",
    );

    expect(sentBodies[1]!.expectedConcurrencyToken).toBe(tok1);
    expect(sentBodies[1]!.nodes["task:t1"]?.x).toBe(220);
    expect(sentBodies[1]!.nodes["task:t2"]?.x).toBe(640);

    unsub();
    await waitUntil(
      () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
      "F2 store evicted",
    );
    expect(
      (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
        .size,
    ).toBe(0);
  });

  it("[R25 F3] non-authoritative cache projections never erase pending member ops on transient node absence and never poison confirmed scalar baselines", async () => {
    // Trace A (Absence): create G + add live node N -> PUT A -> non-auth setQueryData omits N ->
    // restores N -> 504 -> authoritative GET confirms N live -> retry commits G with N intact & 0 conflicts!
    {
      const tok0 = hexTokR23(0x2520);
      const tok1 = hexTokR23(0x2521);
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = "t_r25_f3_absence";
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const base = makeR22Base({ emptyGroup: true });
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      const sentBodies: OpsCanvasSnapshotResponse["layout"][] = [];
      const errors: Array<{ code: string }> = [];
      let rejectPutA!: (err: unknown) => void;
      const client = {
        api: {
          GET: () =>
            Promise.resolve({
              data: base,
              response: new Response(null, { headers: { ETag: `"${tok0}"` } }),
            }),
          PUT: (_path: string, opts: { body: unknown }) => {
            const body = opts.body as OpsCanvasSnapshotResponse["layout"];
            sentBodies.push(body);
            if (sentBodies.length === 1) {
              return new Promise((_resolve, reject) => {
                rejectPutA = reject;
              });
            }
            return Promise.resolve({
              data: { ...body, updatedAt: "2026-12-29T21:53:00Z" },
              response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];
      const ctx = {
        client,
        fallbackLens: "topology" as const,
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      };

      store.recordGroupCreate({
        height: 240,
        id: "grp_f3_live",
        label: "F3 Group",
        nodeIds: [],
        width: 360,
        x: 620,
        y: 60,
      });
      store.recordOrdinaryGroupMemberChange("grp_f3_live", "task:t1", "add");
      store.scheduleLayoutPut(ctx);
      await waitUntil(() => sentBodies.length === 1, "F3 absence PUT A sent");

      // Non-authoritative projection temporarily omits task:t1, then restores it
      qc.setQueryData(key, {
        ...norm0,
        nodes: norm0.nodes.filter((n) => n.id !== "task:t1"),
        revision: "rev-r25-f3-non-auth-omit",
      });
      qc.setQueryData(key, {
        ...norm0,
        revision: "rev-r25-f3-non-auth-restore",
      });

      rejectPutA(
        Object.assign(new Error("Gateway Timeout"), {
          code: "INTERNAL_ERROR",
          status: 504,
        }),
      );
      await waitUntil(() => !store.isQueueBusy(), "F3 absence 504 settled");

      // Authoritative GET confirms task:t1 is live -> retry PUT #2 submits grp_f3_live WITH task:t1!
      const tAuth = store.beginAuthoritativeSnapshotFetch();
      const normAuth = store.ingestAuthoritativeSnapshot(base, tAuth, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(tAuth.fetchEpoch);
      qc.setQueryData(key, normAuth);

      store.scheduleLayoutPut(ctx);
      await waitUntil(
        () => sentBodies.length === 2 && !store.isQueueBusy(),
        "F3 absence retry PUT #2 committed",
      );

      expect(
        sentBodies[1]!.groups.find((g) => g.id === "grp_f3_live")?.nodeIds,
      ).toContain("task:t1");
      expect(
        errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
      ).toHaveLength(0);

      unsub();
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        "F3 absence evicted",
      );
      expect(
        (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
          .size,
      ).toBe(0);
    }

    // Trace B (Scalar baseline poison): server N.x=100, local move N.x=150, non-auth
    // setQueryData writes N.x=150, 504 failure, authoritative GET returns unchanged N.x=100 ->
    // local edit N.x=150 is PRESERVED and commits on retry!
    {
      const tok0 = hexTokR23(0x2522);
      const tok1 = hexTokR23(0x2523);
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = "t_r25_f3_baseline_poison";
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const base = makeR22Base({ emptyGroup: true });
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      const sentBodies: OpsCanvasSnapshotResponse["layout"][] = [];
      const errors: Array<{ code: string }> = [];
      let rejectPutA!: (err: unknown) => void;
      const client = {
        api: {
          GET: () =>
            Promise.resolve({
              data: base,
              response: new Response(null, { headers: { ETag: `"${tok0}"` } }),
            }),
          PUT: (_path: string, opts: { body: unknown }) => {
            const body = opts.body as OpsCanvasSnapshotResponse["layout"];
            sentBodies.push(body);
            if (sentBodies.length === 1) {
              return new Promise((_resolve, reject) => {
                rejectPutA = reject;
              });
            }
            return Promise.resolve({
              data: { ...body, updatedAt: "2026-12-29T21:54:00Z" },
              response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];
      const ctx = {
        client,
        fallbackLens: "topology" as const,
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      };

      store.recordNodePos("task:t1", 150, 80);
      store.scheduleLayoutPut(ctx);
      await waitUntil(() => sentBodies.length === 1, "F3 baseline PUT A sent");

      // Non-authoritative projection echoes local 150 into QueryCache
      qc.setQueryData(key, {
        ...norm0,
        layout: {
          ...norm0.layout,
          nodes: {
            ...norm0.layout.nodes,
            "task:t1": { height: 144, width: 300, x: 150, y: 80 },
          },
        },
        revision: "rev-r25-f3-non-auth-150",
      });

      rejectPutA(
        Object.assign(new Error("Gateway Timeout"), {
          code: "INTERNAL_ERROR",
          status: 504,
        }),
      );
      await waitUntil(() => !store.isQueueBusy(), "F3 baseline 504 settled");

      // Authoritative GET returns unchanged server N.x=100 -> local N.x=150 MUST survive!
      const tAuth = store.beginAuthoritativeSnapshotFetch();
      const normAuth = store.ingestAuthoritativeSnapshot(base, tAuth, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(tAuth.fetchEpoch);
      qc.setQueryData(key, normAuth);

      store.scheduleLayoutPut(ctx);
      await waitUntil(
        () => sentBodies.length === 2 && !store.isQueueBusy(),
        "F3 baseline retry PUT #2 committed",
      );

      expect(sentBodies[1]!.nodes["task:t1"]?.x).toBe(150);
      expect(
        errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
      ).toHaveLength(0);

      unsub();
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        "F3 baseline evicted",
      );
      expect(
        (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
          .size,
      ).toBe(0);
    }
  });

  it("[R25 F4 & N1] never-committed creation 504 resolves queued delete via authoritative GET: 1 PUT alone and clean 200 with independent edit C, 0 tombstones & 0 leaked stores", async () => {
    for (const withIndependentC of [false, true]) {
      const seed = withIndependentC ? 0x2535 : 0x2530;
      const tok0 = hexTokR23(seed + 1);
      const tok2 = hexTokR23(seed + 2);
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = `t_r25_f4_uncommitted_504_${withIndependentC ? "withC" : "alone"}`;
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const base = makeR22Base({ emptyGroup: true });
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      const sentBodies: Array<
        OpsCanvasSnapshotResponse["layout"] & {
          readonly expectedConcurrencyToken?: string;
          readonly knownGroupIds?: readonly string[];
        }
      > = [];
      let getCalls = 0;
      let rejectPutA!: (err: unknown) => void;
      const client = {
        api: {
          GET: () => {
            getCalls += 1;
            // Server still at unchanged T0 without grp_f4_ghost (A never committed!)
            return Promise.resolve({
              data: base,
              response: new Response(null, { headers: { ETag: `"${tok0}"` } }),
            });
          },
          PUT: (_path: string, opts: { body: unknown }) => {
            const body = opts.body as OpsCanvasSnapshotResponse["layout"] & {
              readonly expectedConcurrencyToken?: string;
              readonly knownGroupIds?: readonly string[];
            };
            sentBodies.push(body);
            if (sentBodies.length === 1) {
              return new Promise((_resolve, reject) => {
                rejectPutA = reject;
              });
            }
            return Promise.resolve({
              data: { ...body, updatedAt: "2026-12-29T21:55:00Z" },
              response: new Response(null, { headers: { ETag: `"${tok2}"` } }),
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];
      const ctx = {
        client,
        fallbackLens: "topology" as const,
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      };

      store.recordGroupCreate({
        height: 240,
        id: "grp_f4_ghost",
        label: "Ghost Group",
        nodeIds: [],
        width: 360,
        x: 620,
        y: 60,
      });
      store.scheduleLayoutPut(ctx);
      await waitUntil(() => sentBodies.length === 1, "F4 PUT A sent");

      store.recordGroupDelete("grp_f4_ghost");
      if (withIndependentC) {
        store.recordNodePos("task:t2", 715, 80);
      }
      store.scheduleLayoutPut(ctx);

      rejectPutA(
        Object.assign(new Error("Gateway Timeout"), {
          code: "INTERNAL_ERROR",
          status: 504,
        }),
      );
      const expectedPuts = withIndependentC ? 2 : 1;
      await waitUntil(
        () =>
          getCalls >= 1 &&
          sentBodies.length === expectedPuts &&
          !store.isQueueBusy(),
        `F4 settled (${withIndependentC})`,
      );

      expect(getCalls).toBe(1);
      expect(sentBodies.length).toBe(expectedPuts);
      if (withIndependentC) {
        expect(sentBodies[1]!.expectedConcurrencyToken).toBe(tok0);
        expect([...(sentBodies[1]!.knownGroupIds ?? [])].sort()).toEqual([
          "grp_zone",
        ]);
        expect(sentBodies[1]!.groups.map((g) => g.id).sort()).toEqual([
          "grp_zone",
        ]);
        expect(sentBodies[1]!.nodes["task:t2"]?.x).toBe(715);
      }
      const internals = store as unknown as {
        groupDeleted: Map<string, unknown>;
      };
      expect(internals.groupDeleted.size).toBe(0);

      unsub();
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        `F4 store evicted (${withIndependentC})`,
      );
      expect(
        (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
          .size,
      ).toBe(0);
    }
  });

  it("[R25 F5] authoritative retirement of queued delete B while PUT A is in flight clears pendingPut on A ACK with strictly 1 PUT total and clean eviction", async () => {
    const tok0 = hexTokR23(0x2540);
    const tokGet = hexTokR23(0x2541);
    const tokAck = hexTokR23(0x2542);
    const qc = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const tid = "t_r25_f5_retired_before_ack";
    const key = opsCanvasSnapshotQueryKey(tid);
    const store = getOpsCanvasTenantSyncStore(qc, tid);
    const unsub = store.subscribe(() => {});
    const base = makeR22Base({ emptyGroup: true });
    const t0 = store.beginAuthoritativeSnapshotFetch();
    const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
      concurrencyToken: tok0,
    });
    store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
    qc.setQueryData(key, norm0);

    const sentBodies: OpsCanvasSnapshotResponse["layout"][] = [];
    let resolvePutA!: (res: {
      data: OpsCanvasSnapshotResponse["layout"];
      response: Response;
    }) => void;
    const client = {
      api: {
        GET: () =>
          Promise.resolve({
            data: { ...base, layout: { ...base.layout, groups: [] } },
            response: new Response(null, { headers: { ETag: `"${tokGet}"` } }),
          }),
        PUT: (_path: string, opts: { body: unknown }) => {
          const body = opts.body as OpsCanvasSnapshotResponse["layout"];
          sentBodies.push(body);
          if (sentBodies.length === 1) {
            return new Promise((resolve) => {
              resolvePutA = resolve;
            });
          }
          throw new Error("Unexpected redundant follow-up PUT in F5!");
        },
      },
    } as unknown as Parameters<
      OpsCanvasTenantSyncStore["scheduleLayoutPut"]
    >[0]["client"];
    const ctx = {
      client,
      fallbackLens: "topology" as const,
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    };

    // PUT A moves unrelated task:t1
    store.recordNodePos("task:t1", 190, 80);
    store.scheduleLayoutPut(ctx);
    await waitUntil(() => sentBodies.length === 1, "F5 PUT A sent");

    // While A is in flight, queue delete B of confirmed empty grp_zone (sets pendingPut=true)
    store.recordGroupDelete("grp_zone");
    store.scheduleLayoutPut(ctx);
    expect(store.hasPendingPut()).toBe(true);

    // Authoritative GET arrives BEFORE A's ACK showing grp_zone already deleted (retiring B)
    const tVis = store.beginAuthoritativeSnapshotFetch();
    const snapVis = store.ingestAuthoritativeSnapshot(
      {
        ...base,
        layout: {
          ...base.layout,
          groups: [],
          nodes: {
            ...base.layout.nodes,
            "task:t1": { height: 144, width: 300, x: 190, y: 80 },
          },
        },
        revision: "rev-r25-f5-already-deleted",
      },
      tVis,
      { concurrencyToken: tokGet },
    );
    store.endAuthoritativeSnapshotFetch(tVis.fetchEpoch);
    qc.setQueryData(key, snapVis);

    // A's delayed ACK settles -> MUST clear pendingPut and emit strictly 1 PUT total!
    resolvePutA({
      data: { ...sentBodies[0]!, updatedAt: "2026-12-29T21:56:00Z" },
      response: new Response(null, { headers: { ETag: `"${tokAck}"` } }),
    });
    await waitUntil(() => !store.isQueueBusy(), "F5 PUT A settled");
    await new Promise<void>((r) => setTimeout(r, 15));

    expect(sentBodies.length).toBe(1);
    expect(store.hasPendingPut()).toBe(false);

    unsub();
    await waitUntil(
      () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
      "F5 store evicted",
    );
    expect(
      (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
        .size,
    ).toBe(0);
  });

  it("[R25 F6] chained second resync GET 500 delivers GET #1 established conflict cleanly and recovery emits 0 empty PUTs", async () => {
    const tok0 = hexTokR23(0x2550);
    const tok1 = hexTokR23(0x2551);
    const tokRec = hexTokR23(0x2552);
    const qc = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const tid = "t_r25_f6_chained_resync_500";
    const key = opsCanvasSnapshotQueryKey(tid);
    const store = getOpsCanvasTenantSyncStore(qc, tid);
    const unsub = store.subscribe(() => {});
    const base = makeR22Base({ emptyGroup: true });
    const t0 = store.beginAuthoritativeSnapshotFetch();
    const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
      concurrencyToken: tok0,
    });
    store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
    qc.setQueryData(key, norm0);

    const errors: Array<{ code: string }> = [];
    const unregConsumer = registerOpsCanvasErrorConsumer(qc, tid, (err) => {
      errors.push(err);
      return true;
    });

    const renamedSnap: OpsCanvasSnapshotResponse = {
      ...base,
      layout: {
        ...base.layout,
        groups: base.layout.groups.map((g) =>
          g.id === "grp_zone" ? { ...g, label: "Renamed By Remote" } : g,
        ),
      },
      revision: "rev-r25-f6-renamed",
    };

    let getCount = 0;
    let putCount = 0;
    let resolveGet1!: (res: {
      data: OpsCanvasSnapshotResponse;
      response: Response;
    }) => void;
    let rejectGet2!: (err: unknown) => void;
    const client = {
      api: {
        GET: () => {
          getCount += 1;
          if (getCount === 1) {
            return new Promise((resolve) => {
              resolveGet1 = resolve;
            });
          }
          if (getCount === 2) {
            return new Promise((_resolve, reject) => {
              rejectGet2 = reject;
            });
          }
          return Promise.resolve({
            data: { ...renamedSnap, revision: "rev-r25-f6-recovered" },
            response: new Response(null, { headers: { ETag: `"${tokRec}"` } }),
          });
        },
        PUT: () => {
          putCount += 1;
          throw new Error("Unexpected empty PUT after F6 recovery!");
        },
      },
    } as unknown as Parameters<
      OpsCanvasTenantSyncStore["scheduleLayoutPut"]
    >[0]["client"];
    const ctx = {
      client,
      fallbackLens: "topology" as const,
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      onError: () => false,
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    };

    // Arm pre-PUT resync GET #1, record sole delete of grp_zone, schedule PUT
    store.markPendingResync();
    store.recordGroupDelete("grp_zone");
    store.scheduleLayoutPut(ctx);
    await waitUntil(() => getCount === 1, "F6 GET #1 started");

    // Layout-critical SSE arrives while GET #1 is in flight -> arms GET #2!
    store.markPendingResync();
    // GET #1 completes with concurrent rename -> deletes sole delete & latches conflict
    resolveGet1({
      data: renamedSnap,
      response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
    });
    await waitUntil(() => getCount === 2, "F6 GET #2 started");

    // GET #2 fails 500 -> failed resync exit MUST deliver GET #1 conflict AND clear pendingPut!
    rejectGet2(
      Object.assign(new Error("Internal Server Error"), {
        code: "INTERNAL_ERROR",
        status: 500,
      }),
    );
    await waitUntil(
      () => !store.isQueueBusy() && store.isBlockedByResyncFailure(),
      "F6 GET #2 failed",
    );

    expect(errors).toEqual([{ code: "OPS_CANVAS_LAYOUT_CONFLICT" }]);
    expect(store.hasPendingPut()).toBe(false);
    expect(putCount).toBe(0);

    // Replacement consumer registers & recoverBlockedResyncOnMount runs -> 0 PUTs & clean eviction!
    unregConsumer();
    const errors2: Array<{ code: string }> = [];
    const unregConsumer2 = registerOpsCanvasErrorConsumer(qc, tid, (err) => {
      errors2.push(err);
      return true;
    });
    store.recoverBlockedResyncOnMount(ctx);
    await waitUntil(
      () =>
        getCount === 3 &&
        !store.isQueueBusy() &&
        !store.isBlockedByResyncFailure(),
      "F6 recovery GET settled",
    );

    expect(putCount).toBe(0);
    expect(errors2).toEqual([]);

    unregConsumer2();
    unsub();
    await waitUntil(
      () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
      "F6 store evicted",
    );
    expect(
      (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
        .size,
    ).toBe(0);
  });

  it("[R25 F7] terminal 413 and exhausted 409 rejections during unmount evict store & QueryCache listener cleanly and preserve latched conflict on warm Query", async () => {
    const cases: ReadonlyArray<{
      readonly mode: "413-plain" | "413-with-conflict" | "409-exhausted";
    }> = [
      { mode: "413-plain" },
      { mode: "413-with-conflict" },
      { mode: "409-exhausted" },
    ];

    for (const [idx, c] of cases.entries()) {
      const tok0 = hexTokR23(0x2560 + idx * 4);
      const tokVis = hexTokR23(0x2561 + idx * 4);
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = `t_r25_f7_${c.mode}`;
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const base = makeR22Base({ emptyGroup: true });
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      let mounted = true;
      const unregConsumer = registerOpsCanvasErrorConsumer(qc, tid, () => {
        return mounted;
      });

      let putCalls = 0;
      let rejectFinalPut!: (err: unknown) => void;
      const client = {
        api: {
          GET: () =>
            Promise.resolve({
              data: base,
              response: new Response(null, {
                headers: { ETag: `"${hexTokR23(0x2570 + putCalls)}"` },
              }),
            }),
          PUT: () => {
            putCalls += 1;
            if (c.mode === "409-exhausted" && putCalls < 5) {
              return Promise.reject(new OpsCanvasLayoutConflictError());
            }
            return new Promise((_resolve, reject) => {
              rejectFinalPut = reject;
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];

      store.recordNodePos("task:t1", 210, 80);
      if (c.mode === "413-with-conflict") {
        store.recordGroupLabel("grp_zone", "Local Rename Before 413");
      }
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: () => mounted,
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });

      const targetPutCalls = c.mode === "409-exhausted" ? 5 : 1;
      await waitUntil(
        () => putCalls === targetPutCalls && Boolean(rejectFinalPut),
        `F7 ${c.mode} final PUT in flight`,
      );

      if (c.mode === "413-with-conflict") {
        // Authoritative GET removes grp_zone while PUT is in flight -> latches conflict
        const tVis = store.beginAuthoritativeSnapshotFetch();
        const snapVis = store.ingestAuthoritativeSnapshot(
          {
            ...base,
            layout: { ...base.layout, groups: [] },
            revision: "rev-r25-f7-vis-conflict",
          },
          tVis,
          { concurrencyToken: tokVis },
        );
        store.endAuthoritativeSnapshotFetch(tVis.fetchEpoch);
        qc.setQueryData(key, snapVis);
      }

      // Unmount view & unregister consumer BEFORE terminal rejection settles!
      mounted = false;
      unregConsumer();
      unsub();

      rejectFinalPut(
        c.mode === "409-exhausted"
          ? new OpsCanvasLayoutConflictError()
          : Object.assign(new Error("Payload Too Large"), {
              code: "OPS_CANVAS_PAYLOAD_TOO_LARGE",
              status: 413,
            }),
      );

      // MUST evict cleanly to 0 active stores & 0 QueryCache listeners!
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        `F7 ${c.mode} store evicted`,
      );
      expect(
        (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
          .size,
      ).toBe(0);

      // Remounting consumer on warm Query receives stashed conflict ONLY when latched!
      const remountErrors: Array<{ code: string }> = [];
      const unregRemount = registerOpsCanvasErrorConsumer(qc, tid, (err) => {
        remountErrors.push(err);
        return true;
      });
      if (c.mode === "413-plain") {
        expect(remountErrors).toEqual([]);
      } else {
        expect(remountErrors).toEqual([{ code: "OPS_CANVAS_LAYOUT_CONFLICT" }]);
      }
      unregRemount();
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        `F7 ${c.mode} store re-evicted`,
      );
      expect(
        (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
          .size,
      ).toBe(0);
    }
  });

  it("[R26 P2-1] catch replay never pairs a pre-write historical T0 GET with a newer public-hook T1 token after Query eviction", async () => {
    const tok0 = hexTokR23(0x2601);
    const tok1 = hexTokR23(0x2602);
    const tok2 = hexTokR23(0x2603);
    const qc = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const tid = "t_r26_p21_no_stale_get_replay_after_hook";
    const key = opsCanvasSnapshotQueryKey(tid);
    const store = getOpsCanvasTenantSyncStore(qc, tid);
    const unsub = store.subscribe(() => {});
    const base = makeR22Base({ emptyGroup: true });
    const t0 = store.beginAuthoritativeSnapshotFetch();
    const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
      concurrencyToken: tok0,
    });
    store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
    qc.setQueryData(key, norm0);

    const sentBodies: Array<
      OpsCanvasSnapshotResponse["layout"] & {
        readonly expectedConcurrencyToken?: string;
      }
    > = [];
    let rejectPutA!: (err: unknown) => void;
    const hookSavedLayout: OpsCanvasSnapshotResponse["layout"] = {
      ...norm0.layout,
      nodes: {
        ...norm0.layout.nodes,
        "task:t1": { height: 144, width: 300, x: 220, y: 80 },
      },
      updatedAt: "2026-12-29T22:20:00Z",
    };
    const client = {
      api: {
        GET: () =>
          Promise.resolve({
            data: {
              ...norm0,
              layout: hookSavedLayout,
              revision: "rev-r26-p21-get-after-hook",
            },
            response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
          }),
        PUT: (_path: string, opts: { body: unknown }) => {
          const body = opts.body as OpsCanvasSnapshotResponse["layout"] & {
            readonly expectedConcurrencyToken?: string;
          };
          sentBodies.push(body);
          if (sentBodies.length === 1) {
            return new Promise((_resolve, reject) => {
              rejectPutA = reject;
            });
          }
          return Promise.resolve({
            data: { ...body, updatedAt: "2026-12-29T22:20:05Z" },
            response: new Response(null, { headers: { ETag: `"${tok2}"` } }),
          });
        },
      },
    } as unknown as Parameters<
      OpsCanvasTenantSyncStore["scheduleLayoutPut"]
    >[0]["client"];
    const ctx = {
      client,
      fallbackLens: "topology" as const,
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    };

    // PUT A moves task:t2 480 -> 540
    store.recordNodePos("task:t2", 540, 80);
    store.scheduleLayoutPut(ctx);
    await waitUntil(() => sentBodies.length === 1, "P2-1 PUT A sent");

    // Visibility GET completes while A is in flight returning unchanged T0 (t1=100)
    const tVis = store.beginAuthoritativeSnapshotFetch();
    const snapVis = store.ingestAuthoritativeSnapshot(
      { ...base, revision: "rev-r26-p21-vis-t0" },
      tVis,
      { concurrencyToken: tok0 },
    );
    store.endAuthoritativeSnapshotFetch(tVis.fetchEpoch);
    qc.setQueryData(key, snapVis);

    // Public-hook save commits task:t1 = 220 with T1 (advances writeEpoch!)
    commitPublicSaveOpsCanvasLayoutAck(qc, tid, {
      baseSnapshot: snapVis,
      layout: hookSavedLayout,
      parsedETag: { kind: "strong", token: tok1 },
    });

    // Queue M=640 and evict QueryCache while A is still in flight
    store.recordNodePos("task:t2", 640, 80);
    store.scheduleLayoutPut(ctx);
    qc.removeQueries({ exact: true, queryKey: key });

    // A fails 504 -> catch MUST NOT replay stale T0 GET onto T1 provenance!
    rejectPutA(
      Object.assign(new Error("Gateway Timeout"), {
        code: "INTERNAL_ERROR",
        status: 504,
      }),
    );
    await waitUntil(
      () => sentBodies.length === 2 && !store.isQueueBusy(),
      "P2-1 detached PUT #2 committed",
    );

    expect(sentBodies[1]!.expectedConcurrencyToken).toBe(tok1);
    expect(sentBodies[1]!.nodes["task:t1"]?.x).toBe(220);
    expect(sentBodies[1]!.nodes["task:t2"]?.x).toBe(640);

    unsub();
    await waitUntil(
      () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
      "P2-1 store evicted",
    );
    expect(
      (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
        .size,
    ).toBe(0);
  });

  it("[R26 P2-2] layout-only public-hook ACK does not mark an optimistically hidden zone as authoritatively deleted so failed archive rollback restores it", async () => {
    const tok0 = hexTokR23(0x2610);
    const tok1 = hexTokR23(0x2611);
    const qc = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const tid = "t_r26_p22_hook_ack_preserves_optimistic_zone";
    const key = opsCanvasSnapshotQueryKey(tid);
    const store = getOpsCanvasTenantSyncStore(qc, tid);
    const unsub = store.subscribe(() => {});
    const zoneZ = {
      archived: false,
      createdAt: "2026-12-29T22:20:00Z",
      description: "Active zone",
      memberAgentIds: [] as string[],
      memberRoomIds: [] as string[],
      mountedSlotCount: 0,
      paused: false,
      sharedWikiRefs: [],
      title: "Zone Z",
      updatedAt: "2026-12-29T22:21:00Z",
      zoneId: "pzone_z",
    };
    const zoneFrame = {
      height: 280,
      id: "pzone_z",
      label: "Zone Z",
      nodeIds: [] as string[],
      width: 440,
      x: 40,
      y: 40,
    };
    const baseRaw = makeR22Base({ emptyGroup: true });
    const baseWithZone: OpsCanvasSnapshotResponse = {
      ...baseRaw,
      layout: {
        ...baseRaw.layout,
        groups: [...baseRaw.layout.groups, zoneFrame],
      },
      zones: [zoneZ],
    };
    const t0 = store.beginAuthoritativeSnapshotFetch();
    const norm0 = store.ingestAuthoritativeSnapshot(baseWithZone, t0, {
      concurrencyToken: tok0,
    });
    store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
    qc.setQueryData(key, norm0);

    // 1. Optimistic archive hides pzone_z from snapshot.zones (production shape keeps frame in layout.groups)
    store.beginOptimisticZoneLifecycleHide(
      qc,
      "pzone_z",
      zoneZ,
      zoneFrame,
      (current) => ({
        ...current,
        zones: (current.zones ?? []).filter((z) => z.zoneId !== "pzone_z"),
      }),
    );
    const cachedWhileHidden = qc.getQueryData<OpsCanvasSnapshotResponse>(key)!;
    expect(
      (cachedWhileHidden.zones ?? []).some((z) => z.zoneId === "pzone_z"),
    ).toBe(false);

    // 2. Public-hook layout save modifies unrelated task:t1 against the hidden-zone cache object
    commitPublicSaveOpsCanvasLayoutAck(qc, tid, {
      baseSnapshot: cachedWhileHidden,
      layout: {
        ...cachedWhileHidden.layout,
        nodes: {
          ...cachedWhileHidden.layout.nodes,
          "task:t1": { height: 144, width: 300, x: 260, y: 80 },
        },
        updatedAt: "2026-12-29T22:21:10Z",
      },
      parsedETag: { kind: "strong", token: tok1 },
    });

    // 3. Archive mutation fails and triggers rollback -> pzone_z MUST NOT be marked authoritativelyDeleted!
    const reverted = store.endOptimisticZoneLifecycleHide(
      "pzone_z",
      "reverted",
    );
    expect(reverted).toBeDefined();
    expect(reverted!.authoritativelyDeleted).toBe(false);
    expect(reverted!.frame.kind).toBe("present");
    const restoredFrame =
      reverted!.frame.kind === "present" ? reverted!.frame.value : undefined;
    store.applyLocalCachePatch(qc, (current) => {
      if (!current || reverted!.authoritativelyDeleted) return current;
      const existingGroups = current.layout.groups;
      const nextGroups =
        restoredFrame && !existingGroups.some((g) => g.id === restoredFrame.id)
          ? [...existingGroups, restoredFrame]
          : existingGroups;
      const existingZones = current.zones ?? [];
      const nextZones = existingZones.some(
        (z) => z.zoneId === reverted!.zone.zoneId,
      )
        ? existingZones
        : [...existingZones, reverted!.zone];
      return {
        ...current,
        layout: {
          ...current.layout,
          groups: nextGroups,
        },
        zones: nextZones,
      };
    });
    const restored = qc.getQueryData<OpsCanvasSnapshotResponse>(key)!;
    expect(
      (restored.zones ?? []).filter((z) => z.zoneId === "pzone_z"),
    ).toHaveLength(1);
    expect(
      restored.layout.groups.filter((g) => g.id === "pzone_z"),
    ).toHaveLength(1);
    expect(restored.layout.nodes["task:t1"]?.x).toBe(260);

    unsub();
    await waitUntil(
      () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
      "P2-2 store evicted",
    );
    expect(
      (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
        .size,
    ).toBe(0);
  });

  it("[R26 P2-3] successful store ACK never promotes speculative display-cache coordinates into confirmed conflict baselines", async () => {
    const tok0 = hexTokR23(0x2620);
    const tok1 = hexTokR23(0x2621);
    const tok2 = hexTokR23(0x2622);
    const qc = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const tid = "t_r26_p23_no_speculative_baseline_promotion";
    const key = opsCanvasSnapshotQueryKey(tid);
    const store = getOpsCanvasTenantSyncStore(qc, tid);
    const unsub = store.subscribe(() => {});
    const base = makeR22Base({ emptyGroup: true });
    const t0 = store.beginAuthoritativeSnapshotFetch();
    const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
      concurrencyToken: tok0,
    });
    store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
    qc.setQueryData(key, norm0);

    const sentBodies: OpsCanvasSnapshotResponse["layout"][] = [];
    const errors: Array<{ code: string }> = [];
    let resolvePutA!: (res: {
      data: OpsCanvasSnapshotResponse["layout"];
      response: Response;
    }) => void;
    let getCalls = 0;
    const serverAfterA: OpsCanvasSnapshotResponse = {
      ...base,
      layout: {
        ...base.layout,
        nodes: {
          ...base.layout.nodes,
          "task:t1": { height: 144, width: 300, x: 100, y: 80 },
          "task:t2": { height: 144, width: 300, x: 540, y: 80 },
        },
        updatedAt: "2026-12-29T22:22:00Z",
      },
      revision: "rev-r26-p23-server-after-a",
    };
    const client = {
      api: {
        GET: () => {
          getCalls += 1;
          // Server still has unchanged task:t1 x=100!
          return Promise.resolve({
            data: serverAfterA,
            response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
          });
        },
        PUT: (_path: string, opts: { body: unknown }) => {
          const body = opts.body as OpsCanvasSnapshotResponse["layout"];
          sentBodies.push(body);
          if (sentBodies.length === 1) {
            return new Promise((resolve) => {
              resolvePutA = resolve;
            });
          }
          return Promise.resolve({
            data: { ...body, updatedAt: "2026-12-29T22:22:05Z" },
            response: new Response(null, { headers: { ETag: `"${tok2}"` } }),
          });
        },
      },
    } as unknown as Parameters<
      OpsCanvasTenantSyncStore["scheduleLayoutPut"]
    >[0]["client"];
    const ctx = {
      client,
      fallbackLens: "topology" as const,
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      onError: (err: { code: string }) => errors.push(err),
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    };

    // PUT A moves unrelated task:t2 480 -> 540 (no task:t1 tracker!)
    store.recordNodePos("task:t2", 540, 80);
    store.scheduleLayoutPut(ctx);
    await waitUntil(() => sentBodies.length === 1, "P2-3 PUT A sent");

    // Queue task:t1 100 -> 150 after A dispatched, and project speculative 150 into QueryCache
    store.recordNodePos("task:t1", 150, 80);
    store.scheduleLayoutPut(ctx);
    qc.setQueryData(key, {
      ...norm0,
      layout: {
        ...norm0.layout,
        nodes: {
          ...norm0.layout.nodes,
          "task:t1": { height: 144, width: 300, x: 150, y: 80 },
        },
      },
      revision: "rev-r26-p23-speculative-150",
    });

    // A succeeds 200 with server geometry task:t1=100, task:t2=540 ->
    // external invalidation forces guarded GET returning unchanged task:t1=100 ->
    // MUST preserve queued task:t1=150 (0 false conflicts) and commit it in PUT #2!
    resolvePutA({
      data: serverAfterA.layout,
      response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
    });
    await waitUntil(
      () => getCalls === 1 && sentBodies.length === 2 && !store.isQueueBusy(),
      "P2-3 guarded GET + PUT #2 committed",
    );

    expect(sentBodies[1]!.nodes["task:t1"]?.x).toBe(150);
    expect(sentBodies[1]!.nodes["task:t2"]?.x).toBe(540);
    expect(
      errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
    ).toHaveLength(0);

    unsub();
    await waitUntil(
      () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
      "P2-3 store evicted",
    );
    expect(
      (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
        .size,
    ).toBe(0);
  });

  it("[R26 P2-4] precommit visibility GET is not replayed in 504 catch before forced post-504 GET, preserving queued deletion of committed group G", async () => {
    const tok0 = hexTokR23(0x2630);
    const tok1 = hexTokR23(0x2631);
    const tok2 = hexTokR23(0x2632);
    const qc = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const tid = "t_r26_p24_precommit_get_not_replayed";
    const key = opsCanvasSnapshotQueryKey(tid);
    const store = getOpsCanvasTenantSyncStore(qc, tid);
    const unsub = store.subscribe(() => {});
    const base = makeR22Base({ emptyGroup: true });
    const t0 = store.beginAuthoritativeSnapshotFetch();
    const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
      concurrencyToken: tok0,
    });
    store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
    qc.setQueryData(key, norm0);

    const createdG = {
      height: 240,
      id: "grp_p24_live",
      label: "Created Then Deleted",
      nodeIds: [] as string[],
      width: 360,
      x: 620,
      y: 60,
    };
    const committedSnap: OpsCanvasSnapshotResponse = {
      ...base,
      layout: {
        ...base.layout,
        groups: [...base.layout.groups, createdG],
      },
      revision: "rev-r26-p24-committed-g",
    };

    const sentBodies: Array<
      OpsCanvasSnapshotResponse["layout"] & {
        readonly expectedConcurrencyToken?: string;
        readonly knownGroupIds?: readonly string[];
      }
    > = [];
    let getCalls = 0;
    let rejectPutA!: (err: unknown) => void;
    const client = {
      api: {
        GET: () => {
          getCalls += 1;
          return Promise.resolve({
            data: committedSnap,
            response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
          });
        },
        PUT: (_path: string, opts: { body: unknown }) => {
          const body = opts.body as OpsCanvasSnapshotResponse["layout"] & {
            readonly expectedConcurrencyToken?: string;
            readonly knownGroupIds?: readonly string[];
          };
          sentBodies.push(body);
          if (sentBodies.length === 1) {
            return new Promise((_resolve, reject) => {
              rejectPutA = reject;
            });
          }
          return Promise.resolve({
            data: { ...body, updatedAt: "2026-12-29T22:23:00Z" },
            response: new Response(null, { headers: { ETag: `"${tok2}"` } }),
          });
        },
      },
    } as unknown as Parameters<
      OpsCanvasTenantSyncStore["scheduleLayoutPut"]
    >[0]["client"];
    const ctx = {
      client,
      fallbackLens: "topology" as const,
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    };

    // 1. Dispatch creation A of G and queue deletion B
    store.recordGroupCreate(createdG);
    store.scheduleLayoutPut(ctx);
    await waitUntil(() => sentBodies.length === 1, "P2-4 PUT A sent");
    store.recordGroupDelete("grp_p24_live");
    store.scheduleLayoutPut(ctx);

    // 2. Precommit visibility GET completes BEFORE A commits, returning T0 without G
    const tPre = store.beginAuthoritativeSnapshotFetch();
    const snapPre = store.ingestAuthoritativeSnapshot(
      { ...base, revision: "rev-r26-p24-precommit-t0" },
      tPre,
      { concurrencyToken: tok0 },
    );
    store.endAuthoritativeSnapshotFetch(tPre.fetchEpoch);
    qc.setQueryData(key, snapPre);

    // 3. A commits G unedited at T1 then HTTP response is lost (504) ->
    //    catch MUST NOT replay snapPre to erase B; forced post-504 GET returns G (T1) ->
    //    PUT #2 deletes G cleanly with T1 & complete knownGroupIds!
    rejectPutA(
      Object.assign(new Error("Gateway Timeout"), {
        code: "INTERNAL_ERROR",
        status: 504,
      }),
    );
    await waitUntil(
      () => getCalls === 1 && sentBodies.length === 2 && !store.isQueueBusy(),
      "P2-4 forced post-504 GET + PUT #2 delete committed",
    );

    expect(sentBodies[1]!.expectedConcurrencyToken).toBe(tok1);
    expect([...(sentBodies[1]!.knownGroupIds ?? [])].sort()).toEqual([
      "grp_p24_live",
      "grp_zone",
    ]);
    expect(sentBodies[1]!.groups.map((g) => g.id).sort()).toEqual(["grp_zone"]);

    unsub();
    await waitUntil(
      () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
      "P2-4 store evicted",
    );
    expect(
      (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
        .size,
    ).toBe(0);
  });

  it("[R26 P2-5] releases abandoned resync guards after active locks clear on unmount (queued resync 500 & terminal 413/409 under resyncBlockedByFailure) while preserving warm-Query refresh and conflict markers", async () => {
    // Trace A: Chained GET #1 removes sole delete -> unmount final view while GET #2 is in flight ->
    // GET #2 fails 500 -> 0 stores, 0 listeners, warm Query keeps abandoned-refresh + stashed conflict!
    {
      const tok0 = hexTokR23(0x2640);
      const tok1 = hexTokR23(0x2641);
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = "t_r26_p25_trace_a";
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const base = makeR22Base({ emptyGroup: true });
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      let mounted = true;
      const unregConsumer = registerOpsCanvasErrorConsumer(
        qc,
        tid,
        () => mounted,
      );

      let getCalls = 0;
      let resolveGet1!: (res: {
        data: OpsCanvasSnapshotResponse;
        response: Response;
      }) => void;
      let rejectGet2!: (err: unknown) => void;
      const client = {
        api: {
          GET: () => {
            getCalls += 1;
            if (getCalls === 1) {
              return new Promise((resolve) => {
                resolveGet1 = resolve;
              });
            }
            return new Promise((_resolve, reject) => {
              rejectGet2 = reject;
            });
          },
          PUT: () => {
            throw new Error("Unexpected PUT in P2-5 Trace A");
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];

      store.markPendingResync();
      store.recordGroupDelete("grp_zone");
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: () => mounted,
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });
      await waitUntil(() => getCalls === 1, "P2-5A GET #1 started");

      // Arm GET #2 while GET #1 is in flight; GET #1 renames grp_zone -> deletes B & latches conflict
      store.markPendingResync();
      resolveGet1({
        data: {
          ...base,
          layout: {
            ...base.layout,
            groups: base.layout.groups.map((g) =>
              g.id === "grp_zone" ? { ...g, label: "Renamed Remote" } : g,
            ),
          },
          revision: "rev-r26-p25a-renamed",
        },
        response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
      });
      await waitUntil(() => getCalls === 2, "P2-5A GET #2 started");

      // Unmount final view BEFORE GET #2 rejects
      mounted = false;
      unregConsumer();
      unsub();

      rejectGet2(
        Object.assign(new Error("Internal Server Error"), {
          code: "INTERNAL_ERROR",
          status: 500,
        }),
      );

      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        "P2-5A abandoned store evicted cleanly",
      );
      expect(
        (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
          .size,
      ).toBe(0);
      expect(hasQueryAbandonedRefresh(qc, tid)).toBe(true);

      // Remounting consumer on warm Query receives stashed conflict ONCE!
      const remountErrors: Array<{ code: string }> = [];
      const unregRemount = registerOpsCanvasErrorConsumer(qc, tid, (err) => {
        remountErrors.push(err);
        return true;
      });
      expect(remountErrors).toEqual([{ code: "OPS_CANVAS_LAYOUT_CONFLICT" }]);
      unregRemount();
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        "P2-5A store re-evicted",
      );
    }

    // Trace B: PUT in flight + covering visibility GET fails (`resyncBlockedByFailure = true`) ->
    // unmount final view -> PUT rejects 413 (with latched conflict) AND exhausted 409 ->
    // 0 stores, 0 listeners, warm Query preserves abandoned-refresh + stashed conflict!
    for (const mode of ["413-blocked", "409-blocked"] as const) {
      const tok0 = hexTokR23(mode === "413-blocked" ? 0x2644 : 0x2648);
      const tokVis = hexTokR23(mode === "413-blocked" ? 0x2645 : 0x2649);
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = `t_r26_p25_trace_b_${mode}`;
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const base = makeR22Base({ emptyGroup: true });
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      let mounted = true;
      const unregConsumer = registerOpsCanvasErrorConsumer(
        qc,
        tid,
        () => mounted,
      );

      let putCalls = 0;
      let rejectFinalPut!: (err: unknown) => void;
      const client = {
        api: {
          GET: () =>
            Promise.resolve({
              data: base,
              response: new Response(null, {
                headers: { ETag: `"${hexTokR23(0x2650 + putCalls)}"` },
              }),
            }),
          PUT: () => {
            putCalls += 1;
            if (mode === "409-blocked" && putCalls < 5) {
              return Promise.reject(new OpsCanvasLayoutConflictError());
            }
            return new Promise((_resolve, reject) => {
              rejectFinalPut = reject;
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];

      store.recordNodePos("task:t1", 215, 80);
      if (mode === "413-blocked") {
        store.recordGroupLabel("grp_zone", "Rename Before Blocked 413");
      }
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: () => mounted,
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });

      const targetPuts = mode === "409-blocked" ? 5 : 1;
      await waitUntil(
        () => putCalls === targetPuts && Boolean(rejectFinalPut),
        `P2-5B ${mode} final PUT in flight`,
      );

      if (mode === "413-blocked") {
        const tVis = store.beginAuthoritativeSnapshotFetch();
        const snapVis = store.ingestAuthoritativeSnapshot(
          {
            ...base,
            layout: { ...base.layout, groups: [] },
            revision: "rev-r26-p25b-vis-del",
          },
          tVis,
          { concurrencyToken: tokVis },
        );
        store.endAuthoritativeSnapshotFetch(tVis.fetchEpoch);
        qc.setQueryData(key, snapVis);
      }

      // Covering visibility GET fails while PUT is in flight -> sets resyncBlockedByFailure=true!
      store.markPendingResync();
      const failTok = store.beginAuthoritativeSnapshotFetch();
      store.failAuthoritativeSnapshotFetch(failTok.fetchEpoch, {
        aborted: false,
      });
      store.endAuthoritativeSnapshotFetch(failTok.fetchEpoch);
      expect(store.isBlockedByResyncFailure()).toBe(true);

      // Unmount final view BEFORE terminal rejection settles
      mounted = false;
      unregConsumer();
      unsub();

      rejectFinalPut(
        mode === "409-blocked"
          ? new OpsCanvasLayoutConflictError()
          : Object.assign(new Error("Payload Too Large"), {
              code: "OPS_CANVAS_PAYLOAD_TOO_LARGE",
              status: 413,
            }),
      );

      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        `P2-5B ${mode} abandoned store evicted cleanly`,
      );
      expect(
        (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
          .size,
      ).toBe(0);
      expect(hasQueryAbandonedRefresh(qc, tid)).toBe(true);

      const remountErrors: Array<{ code: string }> = [];
      const unregRemount = registerOpsCanvasErrorConsumer(qc, tid, (err) => {
        remountErrors.push(err);
        return true;
      });
      expect(remountErrors).toEqual([{ code: "OPS_CANVAS_LAYOUT_CONFLICT" }]);
      unregRemount();
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        `P2-5B ${mode} store re-evicted`,
      );
    }
  });

  it("[R26 P2-6] deletion preflight normalizes malformed raw cache entries (null groups/zones) without throwing TypeError", async () => {
    const tok0 = hexTokR23(0x2660);
    const tok1 = hexTokR23(0x2661);
    const qc = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const tid = "t_r26_p26_malformed_cache_delete";
    const key = opsCanvasSnapshotQueryKey(tid);
    const store = getOpsCanvasTenantSyncStore(qc, tid);
    const unsub = store.subscribe(() => {});
    const base = makeR22Base({ emptyGroup: true });
    // Raw un-normalized QueryCache with null entries inside layout.groups and zones
    const malformedRaw = {
      ...base,
      layout: {
        ...base.layout,
        groups: [null, ...base.layout.groups],
      },
      zones: [null],
    } as unknown as OpsCanvasSnapshotResponse;
    qc.setQueryData(key, malformedRaw);

    const sentBodies: Array<
      OpsCanvasSnapshotResponse["layout"] & {
        readonly expectedConcurrencyToken?: string;
        readonly knownGroupIds?: readonly string[];
      }
    > = [];
    const client = {
      api: {
        GET: () =>
          Promise.resolve({
            data: base,
            response: new Response(null, { headers: { ETag: `"${tok0}"` } }),
          }),
        PUT: (_path: string, opts: { body: unknown }) => {
          const body = opts.body as OpsCanvasSnapshotResponse["layout"] & {
            readonly expectedConcurrencyToken?: string;
            readonly knownGroupIds?: readonly string[];
          };
          sentBodies.push(body);
          return Promise.resolve({
            data: { ...body, updatedAt: "2026-12-29T22:25:00Z" },
            response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
          });
        },
      },
    } as unknown as Parameters<
      OpsCanvasTenantSyncStore["scheduleLayoutPut"]
    >[0]["client"];

    store.recordGroupDelete("grp_zone");
    store.scheduleLayoutPut({
      client,
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    });

    await waitUntil(
      () => sentBodies.length === 1 && !store.isQueueBusy(),
      "P2-6 malformed-cache delete committed",
    );
    expect(sentBodies[0]!.expectedConcurrencyToken).toBe(tok0);
    expect([...(sentBodies[0]!.knownGroupIds ?? [])].sort()).toEqual([
      "grp_zone",
    ]);
    expect(sentBodies[0]!.groups).toEqual([]);

    unsub();
    await waitUntil(
      () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
      "P2-6 store evicted",
    );
    expect(
      (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
        .size,
    ).toBe(0);
  });

  it("[R27 P2-1] external cache replacement invalidates historical authoritative entry so 504 catch replay never restores T0 or prunes externally added node edits", async () => {
    const tok0 = hexTokR23(0x2701);
    const tokFresh = hexTokR23(0x2702);
    const tokAck = hexTokR23(0x2703);
    const qc = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const tid = "t_r27_p21_external_replace_blocks_catch_replay";
    const key = opsCanvasSnapshotQueryKey(tid);
    const store = getOpsCanvasTenantSyncStore(qc, tid);
    const unsub = store.subscribe(() => {});
    const base = makeR22Base({ emptyGroup: true });
    const t0 = store.beginAuthoritativeSnapshotFetch();
    const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
      concurrencyToken: tok0,
    });
    store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
    qc.setQueryData(key, norm0);

    const extNode = {
      blockedBy: [] as string[],
      id: "task:t_ext_r27",
      kind: "task" as const,
      status: "waiting" as const,
      summary: "Externally added task",
      taskId: "t_ext_r27",
      title: "External Task",
      triggers: [],
      updatedAt: "2026-12-29T22:48:00Z",
    };
    const extSnap: OpsCanvasSnapshotResponse = {
      ...norm0,
      nodes: [...norm0.nodes, extNode],
      revision: "rev-r27-p21-ext-node",
    };

    const sentBodies: Array<
      OpsCanvasSnapshotResponse["layout"] & {
        readonly expectedConcurrencyToken?: string;
      }
    > = [];
    let getCalls = 0;
    let rejectPutA!: (err: unknown) => void;
    const client = {
      api: {
        GET: () => {
          getCalls += 1;
          return Promise.resolve({
            data: { ...extSnap, revision: "rev-r27-p21-guarded-get" },
            response: new Response(null, {
              headers: { ETag: `"${tokFresh}"` },
            }),
          });
        },
        PUT: (_path: string, opts: { body: unknown }) => {
          const body = opts.body as OpsCanvasSnapshotResponse["layout"] & {
            readonly expectedConcurrencyToken?: string;
          };
          sentBodies.push(body);
          if (sentBodies.length === 1) {
            return new Promise((_resolve, reject) => {
              rejectPutA = reject;
            });
          }
          return Promise.resolve({
            data: { ...body, updatedAt: "2026-12-29T22:48:10Z" },
            response: new Response(null, { headers: { ETag: `"${tokAck}"` } }),
          });
        },
      },
    } as unknown as Parameters<
      OpsCanvasTenantSyncStore["scheduleLayoutPut"]
    >[0]["client"];
    const ctx = {
      client,
      fallbackLens: "topology" as const,
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    };

    // 1. Dispatch PUT A moving M (task:t2) 480 -> 540
    store.recordNodePos("task:t2", 540, 80);
    store.scheduleLayoutPut(ctx);
    await waitUntil(() => sentBodies.length === 1, "R27 P2-1 PUT A sent");

    // 2. Accept visibility GET returning unchanged T0 while A is active
    const tVis = store.beginAuthoritativeSnapshotFetch();
    const snapVis = store.ingestAuthoritativeSnapshot(
      { ...base, revision: "rev-r27-p21-vis-t0" },
      tVis,
      { concurrencyToken: tok0 },
    );
    store.endAuthoritativeSnapshotFetch(tVis.fetchEpoch);
    qc.setQueryData(key, snapVis);

    // 3. Externally replace cached topology adding task:t_ext_r27 (NO writeEpoch bump!)
    qc.setQueryData(key, extSnap);

    // 4. Queue M=640 AND position edit on externally added task:t_ext_r27, evict Query, reject A with 504
    store.recordNodePos("task:t2", 640, 80);
    store.recordNodePos("task:t_ext_r27", 720, 140);
    store.scheduleLayoutPut(ctx);
    qc.removeQueries({ exact: true, queryKey: key });

    rejectPutA(
      Object.assign(new Error("Gateway Timeout"), {
        code: "INTERNAL_ERROR",
        status: 504,
      }),
    );

    // 5. Detached dispatch MUST run guarded GET BEFORE PUT #2, use tokFresh (never T0),
    //    and preserve queued edits for BOTH task:t2 and task:t_ext_r27!
    await waitUntil(
      () => getCalls === 1 && sentBodies.length === 2 && !store.isQueueBusy(),
      "R27 P2-1 guarded GET + PUT #2 committed",
    );
    expect(getCalls).toBe(1);
    expect(sentBodies[1]!.expectedConcurrencyToken).toBe(tokFresh);
    expect(sentBodies[1]!.nodes["task:t2"]?.x).toBe(640);
    expect(sentBodies[1]!.nodes["task:t_ext_r27"]?.x).toBe(720);

    unsub();
    await waitUntil(
      () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
      "R27 P2-1 store evicted",
    );
    expect(
      (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
        .size,
    ).toBe(0);
  });

  it("[R27 P2-2] complete public layout ACK reconciles held.frame independently of zone lifecycle (production-shaped archive keeps frame in layout.groups; explicit frame removal never resurrects)", async () => {
    const zoneZ = {
      archived: false,
      createdAt: "2026-12-29T22:49:00Z",
      description: "Active zone Z",
      memberAgentIds: [] as string[],
      memberRoomIds: [] as string[],
      mountedSlotCount: 0,
      paused: false,
      sharedWikiRefs: [],
      title: "Zone Z",
      updatedAt: "2026-12-29T22:49:00Z",
      zoneId: "pzone_z_r27",
    };
    const frameF = {
      height: 280,
      id: "pzone_z_r27",
      label: "Zone Z",
      nodeIds: [] as string[],
      width: 440,
      x: 40,
      y: 40,
    };

    // Case A (production shape: archive removes Z from zones while KEEPING F in layout.groups;
    // public layout save keeps F and edits unrelated task:t1 -> archive fails -> rollback restores BOTH Z & F)
    {
      const tok0 = hexTokR23(0x2710);
      const tok1 = hexTokR23(0x2711);
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = "t_r27_p22_keep_frame_rollback";
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const baseRaw = makeR22Base({ emptyGroup: true });
      const baseSnap: OpsCanvasSnapshotResponse = {
        ...baseRaw,
        layout: {
          ...baseRaw.layout,
          groups: [...baseRaw.layout.groups, frameF],
        },
        zones: [zoneZ],
      };
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(baseSnap, t0, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      // Production-shaped hide: removes Z from snapshot.zones while KEEPING F in snapshot.layout.groups!
      store.beginOptimisticZoneLifecycleHide(
        qc,
        "pzone_z_r27",
        zoneZ,
        frameF,
        (current) => ({
          ...current,
          zones: (current.zones ?? []).filter(
            (z) => z.zoneId !== "pzone_z_r27",
          ),
        }),
      );
      const cachedHidden = qc.getQueryData<OpsCanvasSnapshotResponse>(key)!;
      expect(
        cachedHidden.layout.groups.some((g) => g.id === "pzone_z_r27"),
      ).toBe(true);

      commitPublicSaveOpsCanvasLayoutAck(qc, tid, {
        baseSnapshot: cachedHidden,
        layout: {
          ...cachedHidden.layout,
          nodes: {
            ...cachedHidden.layout.nodes,
            "task:t1": { height: 144, width: 300, x: 255, y: 80 },
          },
          updatedAt: "2026-12-29T22:49:10Z",
        },
        parsedETag: { kind: "strong", token: tok1 },
      });

      const reverted = store.endOptimisticZoneLifecycleHide(
        "pzone_z_r27",
        "reverted",
      );
      expect(reverted?.authoritativelyDeleted).toBe(false);
      expect(reverted?.frame).toEqual({ kind: "present", value: frameF });
      const restoredFrameA =
        reverted?.frame.kind === "present" ? reverted.frame.value : undefined;
      store.applyLocalCachePatch(qc, (current) => {
        if (!current || !reverted || reverted.authoritativelyDeleted) {
          return current;
        }
        const hasFrame =
          restoredFrameA !== undefined &&
          current.layout.groups.some((g) => g.id === restoredFrameA.id);
        const nextGroups =
          restoredFrameA !== undefined && !hasFrame
            ? [...current.layout.groups, restoredFrameA]
            : current.layout.groups;
        const existingZones = current.zones ?? [];
        const nextZones = existingZones.some(
          (z) => z.zoneId === reverted.zone.zoneId,
        )
          ? existingZones
          : [...existingZones, reverted.zone];
        return {
          ...current,
          layout: { ...current.layout, groups: nextGroups },
          zones: nextZones,
        };
      });
      const restored = qc.getQueryData<OpsCanvasSnapshotResponse>(key)!;
      expect(
        (restored.zones ?? []).filter((z) => z.zoneId === "pzone_z_r27"),
      ).toHaveLength(1);
      expect(
        restored.layout.groups.filter((g) => g.id === "pzone_z_r27"),
      ).toHaveLength(1);

      unsub();
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        "R27 P2-2A evicted",
      );
    }

    // Case B (production shape: archive removes Z from zones while KEEPING F in layout.groups;
    // guarded public layout save explicitly omits F and server returns T1 without F ->
    // intervening store PUT on task:t2 MUST NOT resurrect F under T1, AND archive rollback restores Z without F!)
    {
      const tok0 = hexTokR23(0x2714);
      const tok1 = hexTokR23(0x2715);
      const tok2 = hexTokR23(0x2716);
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = "t_r27_p22_omit_frame_no_resurrect";
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const baseRaw = makeR22Base({ emptyGroup: true });
      const baseSnap: OpsCanvasSnapshotResponse = {
        ...baseRaw,
        layout: {
          ...baseRaw.layout,
          groups: [...baseRaw.layout.groups, frameF],
        },
        zones: [zoneZ],
      };
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(baseSnap, t0, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      store.beginOptimisticZoneLifecycleHide(
        qc,
        "pzone_z_r27",
        zoneZ,
        frameF,
        (current) => ({
          ...current,
          zones: (current.zones ?? []).filter(
            (z) => z.zoneId !== "pzone_z_r27",
          ),
        }),
      );
      const cachedHidden = qc.getQueryData<OpsCanvasSnapshotResponse>(key)!;

      // Public layout save explicitly omits frameF and server commits T1 without frameF!
      commitPublicSaveOpsCanvasLayoutAck(qc, tid, {
        baseSnapshot: cachedHidden,
        layout: {
          ...cachedHidden.layout,
          groups: cachedHidden.layout.groups.filter(
            (g) => g.id !== "pzone_z_r27",
          ),
          updatedAt: "2026-12-29T22:49:20Z",
        },
        parsedETag: { kind: "strong", token: tok1 },
      });

      // Intervening store PUT moving task:t2 BEFORE archive settles MUST NOT resurrect frameF!
      const sentBodies: Array<
        OpsCanvasSnapshotResponse["layout"] & {
          readonly expectedConcurrencyToken?: string;
        }
      > = [];
      const client = {
        api: {
          GET: () =>
            Promise.resolve({
              data: qc.getQueryData<OpsCanvasSnapshotResponse>(key)!,
              response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
            }),
          PUT: (_path: string, opts: { body: unknown }) => {
            const body = opts.body as OpsCanvasSnapshotResponse["layout"] & {
              readonly expectedConcurrencyToken?: string;
            };
            sentBodies.push(body);
            return Promise.resolve({
              data: { ...body, updatedAt: "2026-12-29T22:49:25Z" },
              response: new Response(null, { headers: { ETag: `"${tok2}"` } }),
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];

      store.recordNodePos("task:t2", 610, 80);
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });
      await waitUntil(
        () => sentBodies.length === 1 && !store.isQueueBusy(),
        "R27 P2-2B intervening PUT committed",
      );

      expect(sentBodies[0]!.expectedConcurrencyToken).toBe(tok1);
      expect(sentBodies[0]!.groups.map((g) => g.id)).toEqual(["grp_zone"]);

      // Archive fails -> rollback restores zone Z (`authoritativelyDeleted === false`) WITHOUT resurrecting deleted frameF!
      const reverted = store.endOptimisticZoneLifecycleHide(
        "pzone_z_r27",
        "reverted",
      );
      expect(reverted?.authoritativelyDeleted).toBe(false);
      expect(reverted?.frame).toEqual({ kind: "absent" });
      expect(reverted?.zone.zoneId).toBe("pzone_z_r27");
      const restoredFrameA =
        reverted?.frame.kind === "present" ? reverted.frame.value : undefined;
      store.applyLocalCachePatch(qc, (current) => {
        if (!current || !reverted || reverted.authoritativelyDeleted) {
          return current;
        }
        const hasFrame =
          restoredFrameA !== undefined &&
          current.layout.groups.some((g) => g.id === restoredFrameA.id);
        const nextGroups =
          restoredFrameA !== undefined && !hasFrame
            ? [...current.layout.groups, restoredFrameA]
            : current.layout.groups;
        const existingZones = current.zones ?? [];
        const nextZones = existingZones.some(
          (z) => z.zoneId === reverted.zone.zoneId,
        )
          ? existingZones
          : [...existingZones, reverted.zone];
        return {
          ...current,
          layout: { ...current.layout, groups: nextGroups },
          zones: nextZones,
        };
      });
      const restored = qc.getQueryData<OpsCanvasSnapshotResponse>(key)!;
      expect(
        (restored.zones ?? []).filter((z) => z.zoneId === "pzone_z_r27"),
      ).toHaveLength(1);
      expect(
        restored.layout.groups.filter((g) => g.id === "pzone_z_r27"),
      ).toHaveLength(0);

      unsub();
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        "R27 P2-2B evicted",
      );
      expect(
        (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
          .size,
      ).toBe(0);
    }
  });

  it("[R27 P2-3 & R28 N2] layout-only public ACK whose reconciliation snapshot omits synthesized zone Z still preserves first pos, size, and label edits", async () => {
    const newZone = {
      archived: false,
      createdAt: "2026-12-29T22:50:00Z",
      description: "Synthesized live zone",
      memberAgentIds: [] as string[],
      memberRoomIds: [] as string[],
      mountedSlotCount: 0,
      paused: false,
      sharedWikiRefs: [],
      title: "Synth Zone",
      updatedAt: "2026-12-29T22:50:00Z",
      zoneId: "pzone_new_r27",
    };

    for (const mode of [
      "prev-auth-omits-zone",
      "external-cache-set",
    ] as const) {
      const tok0 = hexTokR23(mode === "prev-auth-omits-zone" ? 0x2720 : 0x2724);
      const tok1 = hexTokR23(mode === "prev-auth-omits-zone" ? 0x2721 : 0x2725);
      const tokOld = hexTokR23(
        mode === "prev-auth-omits-zone" ? 0x2728 : 0x2729,
      );
      const tokFresh = hexTokR23(
        mode === "prev-auth-omits-zone" ? 0x2722 : 0x2726,
      );
      const tokAck = hexTokR23(
        mode === "prev-auth-omits-zone" ? 0x2723 : 0x2727,
      );
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = `t_r27_p23_${mode}`;
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const base = makeR22Base({ emptyGroup: true });
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      const snapWithNewZone: OpsCanvasSnapshotResponse = {
        ...norm0,
        revision: "rev-r27-p23-zone-created",
        zones: [newZone],
      };

      const errors: Array<{ code: string }> = [];
      const sentBodies: Array<
        OpsCanvasSnapshotResponse["layout"] & {
          readonly expectedConcurrencyToken?: string;
        }
      > = [];
      let getCalls = 0;
      let resolveGet1!: (res: {
        data: OpsCanvasSnapshotResponse;
        response: Response;
      }) => void;
      const revalidatedSnap: OpsCanvasSnapshotResponse = {
        ...snapWithNewZone,
        layout: {
          ...norm0.layout,
          nodes: {
            ...norm0.layout.nodes,
            "task:t1": { height: 144, width: 300, x: 230, y: 80 },
          },
          updatedAt: "2026-12-29T22:50:10Z",
        },
        revision: "rev-r27-p23-revalidated",
      };
      const client = {
        api: {
          GET: () => {
            getCalls += 1;
            if (getCalls === 1) {
              return new Promise((resolve) => {
                resolveGet1 = resolve;
              });
            }
            return Promise.resolve({
              data: revalidatedSnap,
              response: new Response(null, {
                headers: { ETag: `"${tokFresh}"` },
              }),
            });
          },
          PUT: (_path: string, opts: { body: unknown }) => {
            const body = opts.body as OpsCanvasSnapshotResponse["layout"] & {
              readonly expectedConcurrencyToken?: string;
            };
            sentBodies.push(body);
            return Promise.resolve({
              data: { ...body, updatedAt: "2026-12-29T22:50:20Z" },
              response: new Response(null, {
                headers: { ETag: `"${tokAck}"` },
              }),
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];

      if (mode === "prev-auth-omits-zone") {
        // Internal patch preserves norm0 (zones: []) as lastAcceptedAuthoritativeEntry
        // so public ACK with canBindAckProvenance=false reconciles against a snapshot
        // that genuinely omits pzone_new_r27 from zones.
        store.applyLocalCachePatch(qc, () => snapWithNewZone);
        store.markPendingResync();
      } else {
        qc.setQueryData(key, snapWithNewZone);
      }

      store.recordGroupPos("pzone_new_r27", 128, 64);
      store.recordGroupSize("pzone_new_r27", 520, 310);
      store.recordGroupLabel("pzone_new_r27", "Renamed Synth Zone");
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });
      await waitUntil(
        () => Boolean(resolveGet1),
        `R27 P2-3 (${mode}) guarded GET started`,
      );

      commitPublicSaveOpsCanvasLayoutAck(qc, tid, {
        baseSnapshot: norm0,
        layout: {
          ...norm0.layout,
          nodes: {
            ...norm0.layout.nodes,
            "task:t1": { height: 144, width: 300, x: 230, y: 80 },
          },
          updatedAt: "2026-12-29T22:50:10Z",
        },
        parsedETag: { kind: "strong", token: tok1 },
      });

      resolveGet1({
        data: revalidatedSnap,
        response: new Response(null, { headers: { ETag: `"${tokOld}"` } }),
      });

      await waitUntil(
        () => sentBodies.length === 1 && !store.isQueueBusy(),
        `R27 P2-3 (${mode}) PUT committed synthesized zone edits`,
      );
      expect(getCalls).toBe(2);
      expect(sentBodies[0]!.expectedConcurrencyToken).toBe(tokFresh);
      const savedZone = sentBodies[0]!.groups.find(
        (g) => g.id === "pzone_new_r27",
      );
      expect(savedZone).toMatchObject({
        height: 310,
        id: "pzone_new_r27",
        label: "Renamed Synth Zone",
        width: 520,
        x: 128,
        y: 64,
      });
      expect(
        errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
      ).toHaveLength(0);

      unsub();
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        `R27 P2-3 (${mode}) evicted`,
      );
      expect(
        (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
          .size,
      ).toBe(0);
    }
  });

  it("[R27 P2-4] delayed precommit retry GET settling after 504 does not erase queued deletion while post-504 forceRebase is unsatisfied", async () => {
    const tok0 = hexTokR23(0x2730);
    const tok1 = hexTokR23(0x2731);
    const tok2 = hexTokR23(0x2732);
    const qc = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const tid = "t_r27_p24_delayed_precommit_retry_get";
    const key = opsCanvasSnapshotQueryKey(tid);
    const store = getOpsCanvasTenantSyncStore(qc, tid);
    const unsub = store.subscribe(() => {});
    const base = makeR22Base({ emptyGroup: true });
    const t0 = store.beginAuthoritativeSnapshotFetch();
    const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
      concurrencyToken: tok0,
    });
    store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
    qc.setQueryData(key, norm0);

    const createdG = {
      height: 240,
      id: "grp_p24_late",
      label: "Created Before 504",
      nodeIds: [] as string[],
      width: 360,
      x: 620,
      y: 60,
    };
    const committedSnap: OpsCanvasSnapshotResponse = {
      ...base,
      layout: {
        ...base.layout,
        groups: [...base.layout.groups, createdG],
      },
      revision: "rev-r27-p24-committed-g",
    };

    const sentBodies: Array<
      OpsCanvasSnapshotResponse["layout"] & {
        readonly expectedConcurrencyToken?: string;
        readonly knownGroupIds?: readonly string[];
      }
    > = [];
    let forcedGetCalls = 0;
    let rejectPutA!: (err: unknown) => void;
    const client = {
      api: {
        GET: () => {
          forcedGetCalls += 1;
          return Promise.resolve({
            data: committedSnap,
            response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
          });
        },
        PUT: (_path: string, opts: { body: unknown }) => {
          const body = opts.body as OpsCanvasSnapshotResponse["layout"] & {
            readonly expectedConcurrencyToken?: string;
            readonly knownGroupIds?: readonly string[];
          };
          sentBodies.push(body);
          if (sentBodies.length === 1) {
            return new Promise((_resolve, reject) => {
              rejectPutA = reject;
            });
          }
          return Promise.resolve({
            data: { ...body, updatedAt: "2026-12-29T22:51:00Z" },
            response: new Response(null, { headers: { ETag: `"${tok2}"` } }),
          });
        },
      },
    } as unknown as Parameters<
      OpsCanvasTenantSyncStore["scheduleLayoutPut"]
    >[0]["client"];
    const ctx = {
      client,
      fallbackLens: "topology" as const,
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    };

    // 1. Dispatch creation A of G and queue deletion B
    store.recordGroupCreate(createdG);
    store.scheduleLayoutPut(ctx);
    await waitUntil(() => sentBodies.length === 1, "R27 P2-4 PUT A sent");
    store.recordGroupDelete("grp_p24_late");
    store.scheduleLayoutPut(ctx);

    // 2. Arm layout resync & fail covering visibility GET -> sets resyncBlockedByFailure (requires epoch e)
    store.markPendingResync();
    const failTok = store.beginAuthoritativeSnapshotFetch();
    store.failAuthoritativeSnapshotFetch(failTok.fetchEpoch, {
      aborted: false,
    });
    store.endAuthoritativeSnapshotFetch(failTok.fetchEpoch);
    expect(store.isBlockedByResyncFailure()).toBe(true);

    // 3. Retry GET `e` starts BEFORE A commits (held, will return precommit T0 without G)
    const precommitRetryTok = store.beginAuthoritativeSnapshotFetch();

    // 4. A commits G at T1 then returns 504 -> clears creation trackers & arms forceRebase `e+1`!
    rejectPutA(
      Object.assign(new Error("Gateway Timeout"), {
        code: "INTERNAL_ERROR",
        status: 504,
      }),
    );
    await waitUntil(() => !store.isPutInFlight(), "R27 P2-4 PUT A settled 504");
    expect(forcedGetCalls).toBe(0);

    // 5. Held precommit retry GET `e` now completes returning T0 without G ->
    //    MUST NOT erase B because post-504 forceRebase `e+1` is still unsatisfied!
    //    Clearing failure guard triggers forced GET `e+1` -> sees G (T1) -> PUT #2 deletes G!
    const precommitSnap = store.ingestAuthoritativeSnapshot(
      { ...base, revision: "rev-r27-p24-precommit-retry-e" },
      precommitRetryTok,
      { concurrencyToken: tok0 },
    );
    store.endAuthoritativeSnapshotFetch(precommitRetryTok.fetchEpoch);
    qc.setQueryData(key, precommitSnap);

    await waitUntil(
      () =>
        forcedGetCalls === 1 && sentBodies.length === 2 && !store.isQueueBusy(),
      "R27 P2-4 forced GET e+1 + PUT #2 delete committed",
    );
    expect(sentBodies[1]!.expectedConcurrencyToken).toBe(tok1);
    expect([...(sentBodies[1]!.knownGroupIds ?? [])].sort()).toEqual([
      "grp_p24_late",
      "grp_zone",
    ]);
    expect(sentBodies[1]!.groups.map((g) => g.id).sort()).toEqual(["grp_zone"]);

    unsub();
    await waitUntil(
      () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
      "R27 P2-4 evicted",
    );
    expect(
      (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
        .size,
    ).toBe(0);
  });

  it("[R27 P2-5] releases abandoned resync guards when older fetch or optimistic lifecycle hold settles last after unmount", async () => {
    // Trace A: Older visibility fetch settles LAST after chained GET #2 fails 500 during unmount
    {
      const tok0 = hexTokR23(0x2740);
      const tok1 = hexTokR23(0x2741);
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = "t_r27_p25_older_fetch_last";
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const base = makeR22Base({ emptyGroup: true });
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      let mounted = true;
      const unregConsumer = registerOpsCanvasErrorConsumer(
        qc,
        tid,
        () => mounted,
      );

      // Start an older visibility fetch that stays open until AFTER GET #2 fails!
      const olderVisFetch = store.beginAuthoritativeSnapshotFetch();

      let getCalls = 0;
      let resolveGet1!: (res: {
        data: OpsCanvasSnapshotResponse;
        response: Response;
      }) => void;
      let rejectGet2!: (err: unknown) => void;
      const client = {
        api: {
          GET: () => {
            getCalls += 1;
            if (getCalls === 1) {
              return new Promise((resolve) => {
                resolveGet1 = resolve;
              });
            }
            return new Promise((_resolve, reject) => {
              rejectGet2 = reject;
            });
          },
          PUT: () => {
            throw new Error("Unexpected PUT in R27 P2-5A");
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];

      store.markPendingResync();
      store.recordGroupDelete("grp_zone");
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: () => mounted,
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });
      await waitUntil(() => getCalls === 1, "R27 P2-5A GET #1 started");

      store.markPendingResync();
      resolveGet1({
        data: {
          ...base,
          layout: {
            ...base.layout,
            groups: base.layout.groups.map((g) =>
              g.id === "grp_zone" ? { ...g, label: "Renamed Remote" } : g,
            ),
          },
          revision: "rev-r27-p25a-renamed",
        },
        response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
      });
      await waitUntil(() => getCalls === 2, "R27 P2-5A GET #2 started");

      mounted = false;
      unregConsumer();
      unsub();

      rejectGet2(
        Object.assign(new Error("Internal Server Error"), {
          code: "INTERNAL_ERROR",
          status: 500,
        }),
      );
      await waitUntil(() => !store.isQueueBusy(), "R27 P2-5A GET #2 failed");

      // Older cancelled visibility fetch settles LAST -> MUST release abandoned resync & evict!
      store.failAuthoritativeSnapshotFetch(olderVisFetch.fetchEpoch, {
        aborted: true,
      });
      store.endAuthoritativeSnapshotFetch(olderVisFetch.fetchEpoch);

      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        "R27 P2-5A store evicted after older fetch settled",
      );
      expect(
        (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
          .size,
      ).toBe(0);
      expect(hasQueryAbandonedRefresh(qc, tid)).toBe(true);

      const remountErrors: Array<{ code: string }> = [];
      const unregRemount = registerOpsCanvasErrorConsumer(qc, tid, (err) => {
        remountErrors.push(err);
        return true;
      });
      expect(remountErrors).toEqual([{ code: "OPS_CANVAS_LAYOUT_CONFLICT" }]);
      unregRemount();
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        "R27 P2-5A store re-evicted",
      );
    }

    // Trace B: Optimistic archive hold settles LAST after idle status invalidation & unmount
    {
      const tok0 = hexTokR23(0x2745);
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = "t_r27_p25_optimistic_hold_last";
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const zoneZ = {
        archived: false,
        createdAt: "2026-12-29T22:52:00Z",
        description: "Hold zone",
        memberAgentIds: [] as string[],
        memberRoomIds: [] as string[],
        mountedSlotCount: 0,
        paused: false,
        sharedWikiRefs: [],
        title: "Hold Zone",
        updatedAt: "2026-12-29T22:52:00Z",
        zoneId: "pzone_hold_r27",
      };
      const baseRaw = makeR22Base({ emptyGroup: true });
      const baseSnap: OpsCanvasSnapshotResponse = {
        ...baseRaw,
        zones: [zoneZ],
      };
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(baseSnap, t0, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      // Start optimistic archive hold + idle status demand, then unmount BEFORE archive finishes!
      store.beginOptimisticZoneLifecycleHide(
        qc,
        "pzone_hold_r27",
        zoneZ,
        undefined,
        (current) => ({
          ...current,
          zones: (current.zones ?? []).filter(
            (z) => z.zoneId !== "pzone_hold_r27",
          ),
        }),
      );
      store.markPendingNonLayoutRefresh();
      unsub();

      // Archive confirms LAST -> MUST release abandoned status demand, mark warm Query, and evict!
      store.endOptimisticZoneLifecycleHide("pzone_hold_r27", "confirmed");
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        "R27 P2-5B store evicted after optimistic hold confirmed",
      );
      expect(
        (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
          .size,
      ).toBe(0);
      expect(hasQueryAbandonedRefresh(qc, tid)).toBe(true);
    }
  });

  it("[R28 F1] same-reference QueryCache success preserves lastAcceptedAuthoritativeEntry so catch replays remote conflict after 504", async () => {
    const tok0 = hexTokR23(0x2801);
    const tok1 = hexTokR23(0x2802);
    const qc = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const tid = "t_r28_f1_same_ref_preserves_replay";
    const key = opsCanvasSnapshotQueryKey(tid);
    const store = getOpsCanvasTenantSyncStore(qc, tid);
    const unsub = store.subscribe(() => {});
    const base = makeR22Base({ emptyGroup: true });
    const t0 = store.beginAuthoritativeSnapshotFetch();
    const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
      concurrencyToken: tok0,
    });
    store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
    qc.setQueryData(key, norm0);

    const errors: Array<{ code: string }> = [];
    const sentBodies: Array<
      OpsCanvasSnapshotResponse["layout"] & {
        readonly expectedConcurrencyToken?: string;
      }
    > = [];
    let putCalls = 0;
    let rejectPut1!: (err: unknown) => void;
    const client = {
      api: {
        GET: () =>
          Promise.resolve({
            data: qc.getQueryData<OpsCanvasSnapshotResponse>(key)!,
            response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
          }),
        PUT: (_path: string, opts: { body: unknown }) => {
          putCalls += 1;
          const body = opts.body as OpsCanvasSnapshotResponse["layout"] & {
            readonly expectedConcurrencyToken?: string;
          };
          sentBodies.push(body);
          if (putCalls === 1) {
            return new Promise((_resolve, reject) => {
              rejectPut1 = reject;
            });
          }
          return Promise.resolve({
            data: { ...body, updatedAt: "2026-12-29T23:12:30Z" },
            response: new Response(null, {
              headers: { ETag: `"${hexTokR23(0x2803)}"` },
            }),
          });
        },
      },
    } as unknown as Parameters<
      OpsCanvasTenantSyncStore["scheduleLayoutPut"]
    >[0]["client"];

    // 1. Dispatch PUT A moving task:t2 (held) and queue B moving task:t1 100 -> 150
    store.recordNodePos("task:t2", 540, 80);
    store.scheduleLayoutPut({
      client,
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      onError: (err: { code: string }) => errors.push(err),
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    });
    await waitUntil(() => Boolean(rejectPut1), "R28 F1 PUT A dispatched");

    store.recordNodePos("task:t1", 150, 80);
    store.scheduleLayoutPut({
      client,
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      onError: (err: { code: string }) => errors.push(err),
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    });

    // 2. Accept visibility GET at tok1 showing remote task:t1 = 220 while PUT A is active
    const remoteSnapT1: OpsCanvasSnapshotResponse = {
      ...norm0,
      layout: {
        ...norm0.layout,
        nodes: {
          ...norm0.layout.nodes,
          "task:t1": { height: 144, width: 300, x: 220, y: 80 },
        },
        updatedAt: "2026-12-29T23:12:00Z",
      },
      revision: "rev-r28-f1-remote-220",
    };
    const tVis = store.beginAuthoritativeSnapshotFetch();
    const normVis = store.ingestAuthoritativeSnapshot(remoteSnapT1, tVis, {
      concurrencyToken: tok1,
    });
    store.endAuthoritativeSnapshotFetch(tVis.fetchEpoch);
    qc.setQueryData(key, normVis);

    // 3. Deliver same-reference QueryCache success (current => current)
    qc.setQueryData<OpsCanvasSnapshotResponse>(key, (current) => current);
    expect(store.getLastAcceptedConcurrencyToken()).toBe(tok1);

    // 4. Reject PUT A with 504 -> catch replays tok1 entry, detects remote 220,
    //    discards stale 150 with conflict, and NEVER overwrites remote 220!
    rejectPut1(
      Object.assign(new Error("Gateway timeout"), {
        code: "GATEWAY_TIMEOUT",
        status: 504,
      }),
    );

    await waitUntil(
      () => putCalls === 2 && !store.isQueueBusy(),
      "R28 F1 queue settled with retried PUT #2",
    );
    await new Promise((r) => setTimeout(r, 40));

    expect(putCalls).toBe(2);
    expect(sentBodies).toHaveLength(2);
    expect(sentBodies[1]!.expectedConcurrencyToken).toBe(tok1);
    expect(sentBodies[1]!.nodes["task:t2"]?.x).toBe(540);
    expect(sentBodies[1]!.nodes["task:t1"]?.x).toBe(220);
    expect(
      errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
    ).toHaveLength(1);
    expect(sentBodies.some((b) => b.nodes["task:t1"]?.x === 150)).toBe(false);
    expect(
      qc.getQueryData<OpsCanvasSnapshotResponse>(key)?.layout.nodes["task:t1"]
        ?.x,
    ).toBe(220);

    unsub();
    await waitUntil(
      () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
      "R28 F1 store evicted",
    );
    expect(
      (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
        .size,
    ).toBe(0);
  });

  it("[R28 F2] layout-only public ACK omitting confirmed ordinary empty group retires pending label, pos, and size edits with 1 conflict", async () => {
    for (const variant of ["label", "pos", "size"] as const) {
      const tok0 = hexTokR23(
        variant === "label" ? 0x2810 : variant === "pos" ? 0x2814 : 0x2818,
      );
      const tok1 = hexTokR23(
        variant === "label" ? 0x2811 : variant === "pos" ? 0x2815 : 0x2819,
      );
      const tok2 = hexTokR23(
        variant === "label" ? 0x2812 : variant === "pos" ? 0x2816 : 0x281a,
      );
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = `t_r28_f2_ordinary_group_delete_${variant}`;
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const conflicts: Array<{ code: string }> = [];
      const unsubErr = store.registerErrorConsumer((err) => {
        conflicts.push(err);
      });

      const base = makeR22Base({ emptyGroup: true });
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      let putCalls = 0;
      const sentBodies: Array<
        OpsCanvasSnapshotResponse["layout"] & {
          readonly expectedConcurrencyToken?: string;
        }
      > = [];
      const client = {
        api: {
          GET: () =>
            Promise.resolve({
              data: qc.getQueryData<OpsCanvasSnapshotResponse>(key)!,
              response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
            }),
          PUT: (_path: string, opts: { body: unknown }) => {
            putCalls += 1;
            const body = opts.body as OpsCanvasSnapshotResponse["layout"] & {
              readonly expectedConcurrencyToken?: string;
            };
            sentBodies.push(body);
            if (putCalls === 1) {
              return Promise.reject(
                Object.assign(new Error("Gateway timeout"), {
                  code: "GATEWAY_TIMEOUT",
                  status: 504,
                }),
              );
            }
            return Promise.resolve({
              data: { ...body, updatedAt: "2026-12-29T23:13:20Z" },
              response: new Response(null, { headers: { ETag: `"${tok2}"` } }),
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];

      // 1. Local edit on confirmed ordinary empty group grp_zone fails 504 (delta survives)
      if (variant === "label") {
        store.recordGroupLabel("grp_zone", "Local Label");
      } else if (variant === "pos") {
        store.recordGroupPos("grp_zone", 260, 220);
      } else {
        store.recordGroupSize("grp_zone", 440, 290);
      }
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });
      await waitUntil(
        () => putCalls === 1 && !store.isQueueBusy(),
        `R28 F2 (${variant}) initial 504 settled`,
      );
      const projectedAfter504 = store.projectLayout(norm0, {
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        forceInit: false,
        includeSpeculative: false,
        stageSize: { height: 800, width: 1200 },
      });
      const grpAfter504 = projectedAfter504.reconciledGroups.find(
        (g) => g.id === "grp_zone",
      );
      if (variant === "label") {
        expect(grpAfter504?.label).toBe("Local Label");
      } else if (variant === "pos") {
        expect(grpAfter504?.x).toBe(260);
      } else {
        expect(grpAfter504?.width).toBe(440);
        expect(grpAfter504?.height).toBe(290);
      }
      conflicts.length = 0;

      // 2. Guarded public layout save explicitly omits grp_zone and commits tok1
      commitPublicSaveOpsCanvasLayoutAck(qc, tid, {
        baseSnapshot: norm0,
        layout: {
          ...norm0.layout,
          groups: norm0.layout.groups.filter((g) => g.id !== "grp_zone"),
          updatedAt: "2026-12-29T23:13:10Z",
        },
        parsedETag: { kind: "strong", token: tok1 },
      });

      const projectedAfterDelete = store.projectLayout(
        qc.getQueryData<OpsCanvasSnapshotResponse>(key)!,
        {
          fallbackLens: "topology",
          fallbackViewport: { x: 0, y: 0, zoom: 1 },
          forceInit: false,
          includeSpeculative: false,
          stageSize: { height: 800, width: 1200 },
        },
      );
      expect(projectedAfterDelete.reconciledGroups.map((g) => g.id)).toEqual(
        [],
      );
      expect(
        conflicts.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
      ).toHaveLength(1);

      // 3. Subsequent unrelated node edit commits cleanly under tok1 and store evicts cleanly
      store.recordNodePos("task:t2", 560, 80);
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });
      await waitUntil(
        () => putCalls === 2 && !store.isQueueBusy(),
        `R28 F2 (${variant}) unrelated PUT settled`,
      );
      expect(sentBodies[1]!.expectedConcurrencyToken).toBe(tok1);
      expect(sentBodies[1]!.groups.map((g) => g.id)).toEqual([]);

      unsubErr();
      unsub();
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        `R28 F2 (${variant}) store evicted`,
      );
      expect(
        (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
          .size,
      ).toBe(0);
    }
  });

  it("[R28 F3] public layout ACK settling after unmount retires final delta, releases abandoned status demand, evicts cleanly, and delivers 1 conflict on remount", async () => {
    const tok0 = hexTokR23(0x2820);
    const tok1 = hexTokR23(0x2821);
    const qc = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const tid = "t_r28_f3_public_ack_after_unmount";
    const key = opsCanvasSnapshotQueryKey(tid);
    const store = getOpsCanvasTenantSyncStore(qc, tid);
    const unsub = store.subscribe(() => {});
    const base = makeR22Base({ emptyGroup: true });
    const t0 = store.beginAuthoritativeSnapshotFetch();
    const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
      concurrencyToken: tok0,
    });
    store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
    qc.setQueryData(key, norm0);

    let putCalls = 0;
    const client = {
      api: {
        GET: () =>
          Promise.resolve({
            data: norm0,
            response: new Response(null, { headers: { ETag: `"${tok0}"` } }),
          }),
        PUT: () => {
          putCalls += 1;
          return Promise.reject(
            Object.assign(new Error("Gateway timeout"), {
              code: "GATEWAY_TIMEOUT",
              status: 504,
            }),
          );
        },
      },
    } as unknown as Parameters<
      OpsCanvasTenantSyncStore["scheduleLayoutPut"]
    >[0]["client"];

    // 1. Retained task:t1=150 delta after 504
    store.recordNodePos("task:t1", 150, 80);
    store.scheduleLayoutPut({
      client,
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    });
    await waitUntil(
      () => putCalls === 1 && !store.isQueueBusy(),
      "R28 F3 504 settled",
    );
    expect(
      store
        .projectLayout(norm0, {
          fallbackLens: "topology",
          fallbackViewport: { x: 0, y: 0, zoom: 1 },
          forceInit: false,
          includeSpeculative: false,
          stageSize: { height: 800, width: 1200 },
        })
        .merged.get("task:t1")?.x,
    ).toBe(150);

    // 2. Idle status demand arrives, then final view unmounts while delta still survives
    store.markPendingNonLayoutRefresh();
    unsub();

    // 3. Public layout ACK commits task:t1=220 after unmount -> retires final delta,
    //    releases abandoned status demand, marks warm Query, and evicts store!
    commitPublicSaveOpsCanvasLayoutAck(qc, tid, {
      baseSnapshot: norm0,
      layout: {
        ...norm0.layout,
        nodes: {
          ...norm0.layout.nodes,
          "task:t1": { height: 144, width: 300, x: 220, y: 80 },
        },
        updatedAt: "2026-12-29T23:14:10Z",
      },
      parsedETag: { kind: "strong", token: tok1 },
    });

    await waitUntil(
      () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
      "R28 F3 abandoned store evicted after public ACK",
    );
    expect(
      (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
        .size,
    ).toBe(0);
    expect(hasQueryAbandonedRefresh(qc, tid)).toBe(true);

    // 4. Remount delivers exact 1 stashed conflict and evicts cleanly
    const remounted = getOpsCanvasTenantSyncStore(qc, tid);
    const remountConflicts: Array<{ code: string }> = [];
    const unsubErr = remounted.registerErrorConsumer((err) => {
      remountConflicts.push(err);
    });
    expect(
      remountConflicts.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
    ).toHaveLength(1);
    unsubErr();
    await waitUntil(
      () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
      "R28 F3 remounted store evicted",
    );
    expect(
      (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
        .size,
    ).toBe(0);
  });

  it("[R29 P2-1] terminal 413 rejection and intervening public ACK + 504 both reconcile surviving queued fields before any follow-up PUT", async () => {
    // Variant A: Terminal 413 after visibility GET T1/220 + same-reference cache success
    {
      const tok0 = hexTokR23(0x2901);
      const tok1 = hexTokR23(0x2902);
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = "t_r29_p21_terminal_413_reconciles_queued";
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const base = makeR22Base({ emptyGroup: true });
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      const errors: Array<{ code: string }> = [];
      const sentBodies: OpsCanvasSnapshotResponse["layout"][] = [];
      let putCalls = 0;
      let rejectPut1!: (err: unknown) => void;
      const client = {
        api: {
          GET: () =>
            Promise.resolve({
              data: qc.getQueryData<OpsCanvasSnapshotResponse>(key)!,
              response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
            }),
          PUT: (_path: string, opts: { body: unknown }) => {
            putCalls += 1;
            const body = opts.body as OpsCanvasSnapshotResponse["layout"];
            sentBodies.push(body);
            return new Promise((_resolve, reject) => {
              rejectPut1 = reject;
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];

      store.recordNodePos("task:t2", 540, 80);
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });
      await waitUntil(() => Boolean(rejectPut1), "R29 P2-1A PUT A dispatched");

      store.recordNodePos("task:t1", 150, 80);
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });

      const remoteSnapT1: OpsCanvasSnapshotResponse = {
        ...norm0,
        layout: {
          ...norm0.layout,
          nodes: {
            ...norm0.layout.nodes,
            "task:t1": { height: 144, width: 300, x: 220, y: 80 },
          },
          updatedAt: "2026-12-29T23:44:00Z",
        },
        revision: "rev-r29-p21a-remote-220",
      };
      const tVis = store.beginAuthoritativeSnapshotFetch();
      const normVis = store.ingestAuthoritativeSnapshot(remoteSnapT1, tVis, {
        concurrencyToken: tok1,
      });
      store.endAuthoritativeSnapshotFetch(tVis.fetchEpoch);
      qc.setQueryData(key, normVis);
      qc.setQueryData<OpsCanvasSnapshotResponse>(key, (current) => current);

      rejectPut1(
        Object.assign(new Error("Payload too large"), {
          code: "OPS_CANVAS_PAYLOAD_TOO_LARGE",
          status: 413,
        }),
      );

      await waitUntil(() => !store.isQueueBusy(), "R29 P2-1A settled");
      await new Promise((r) => setTimeout(r, 40));

      expect(putCalls).toBe(1);
      expect(sentBodies.some((b) => b.nodes["task:t1"]?.x === 150)).toBe(false);
      expect(
        errors.filter((e) => e.code === "OPS_CANVAS_PAYLOAD_TOO_LARGE"),
      ).toHaveLength(1);
      expect(
        errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
      ).toHaveLength(1);
      expect(
        qc.getQueryData<OpsCanvasSnapshotResponse>(key)?.layout.nodes["task:t1"]
          ?.x,
      ).toBe(220);

      unsub();
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        "R29 P2-1A store evicted",
      );
    }

    // Variant B: Intervening public ACK commits T1/220 during A, then A fails 504
    {
      const tok0 = hexTokR23(0x2904);
      const tok1 = hexTokR23(0x2905);
      const tok2 = hexTokR23(0x2906);
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = "t_r29_p21_public_ack_then_504";
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const base = makeR22Base({ emptyGroup: true });
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      const errors: Array<{ code: string }> = [];
      const sentBodies: Array<
        OpsCanvasSnapshotResponse["layout"] & {
          readonly expectedConcurrencyToken?: string;
        }
      > = [];
      let putCalls = 0;
      let rejectPut1!: (err: unknown) => void;
      const client = {
        api: {
          GET: () =>
            Promise.resolve({
              data: qc.getQueryData<OpsCanvasSnapshotResponse>(key)!,
              response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
            }),
          PUT: (_path: string, opts: { body: unknown }) => {
            putCalls += 1;
            const body = opts.body as OpsCanvasSnapshotResponse["layout"] & {
              readonly expectedConcurrencyToken?: string;
            };
            sentBodies.push(body);
            if (putCalls === 1) {
              return new Promise((_resolve, reject) => {
                rejectPut1 = reject;
              });
            }
            return Promise.resolve({
              data: { ...body, updatedAt: "2026-12-29T23:44:30Z" },
              response: new Response(null, { headers: { ETag: `"${tok2}"` } }),
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];

      store.recordNodePos("task:t2", 540, 80);
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });
      await waitUntil(() => Boolean(rejectPut1), "R29 P2-1B PUT A dispatched");

      store.recordNodePos("task:t1", 150, 80);
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });

      // Public layout ACK commits task:t1=220 with tok1 while PUT A is active
      commitPublicSaveOpsCanvasLayoutAck(qc, tid, {
        baseSnapshot: norm0,
        layout: {
          ...norm0.layout,
          nodes: {
            ...norm0.layout.nodes,
            "task:t1": { height: 144, width: 300, x: 220, y: 80 },
          },
          updatedAt: "2026-12-29T23:44:15Z",
        },
        parsedETag: { kind: "strong", token: tok1 },
      });

      rejectPut1(
        Object.assign(new Error("Gateway timeout"), {
          code: "GATEWAY_TIMEOUT",
          status: 504,
        }),
      );

      await waitUntil(
        () => putCalls === 2 && !store.isQueueBusy(),
        "R29 P2-1B PUT #2 settled",
      );
      expect(sentBodies[1]!.expectedConcurrencyToken).toBe(tok1);
      expect(sentBodies[1]!.nodes["task:t2"]?.x).toBe(540);
      expect(sentBodies[1]!.nodes["task:t1"]?.x).toBe(220);
      expect(sentBodies.some((b) => b.nodes["task:t1"]?.x === 150)).toBe(false);
      expect(
        errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
      ).toHaveLength(1);

      unsub();
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        "R29 P2-1B store evicted",
      );
      expect(
        (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
          .size,
      ).toBe(0);
    }
  });

  it("[R29 P2-2] writeEpoch-superseded guarded GET does not satisfy queued-write resync when intervening bindable public ACK arrives", async () => {
    const tok0 = hexTokR23(0x2910);
    const tok1 = hexTokR23(0x2911);
    const tok2 = hexTokR23(0x2912);
    const qc = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const tid = "t_r29_p22_superseded_guarded_resync_deleted_zone";
    const key = opsCanvasSnapshotQueryKey(tid);
    const store = getOpsCanvasTenantSyncStore(qc, tid);
    const unsub = store.subscribe(() => {});
    const conflicts: Array<{ code: string }> = [];
    const unsubErr = store.registerErrorConsumer((err) => {
      conflicts.push(err);
    });

    const liveZone = {
      archived: false,
      createdAt: "2026-12-29T23:45:00Z",
      description: "Live zone without frame",
      memberAgentIds: [] as string[],
      memberRoomIds: [] as string[],
      mountedSlotCount: 0,
      paused: false,
      sharedWikiRefs: [],
      title: "Synth Zone Z",
      updatedAt: "2026-12-29T23:45:00Z",
      zoneId: "pzone_z_r29",
    };
    const baseRaw = makeR22Base({ emptyGroup: true });
    const baseSnap: OpsCanvasSnapshotResponse = {
      ...baseRaw,
      zones: [liveZone],
    };
    const t0 = store.beginAuthoritativeSnapshotFetch();
    const norm0 = store.ingestAuthoritativeSnapshot(baseSnap, t0, {
      concurrencyToken: tok0,
    });
    store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
    qc.setQueryData(key, norm0);

    const publicAckLayout = {
      ...norm0.layout,
      nodes: {
        ...norm0.layout.nodes,
        "task:t1": { height: 144, width: 300, x: 240, y: 80 },
      },
      updatedAt: "2026-12-29T23:45:10Z",
    };
    const serverDeletedZoneSnap: OpsCanvasSnapshotResponse = {
      ...norm0,
      layout: publicAckLayout,
      revision: "rev-r29-p22-zone-deleted",
      zones: [],
    };

    let getCalls = 0;
    let putCalls = 0;
    let resolveGet1!: (res: {
      data: OpsCanvasSnapshotResponse;
      response: Response;
    }) => void;
    let resolveGet2!: (res: {
      data: OpsCanvasSnapshotResponse;
      response: Response;
    }) => void;
    const client = {
      api: {
        GET: () => {
          getCalls += 1;
          if (getCalls === 1) {
            return new Promise((resolve) => {
              resolveGet1 = resolve;
            });
          }
          return new Promise((resolve) => {
            resolveGet2 = resolve;
          });
        },
        PUT: () => {
          putCalls += 1;
          return Promise.resolve({
            data: publicAckLayout,
            response: new Response(null, { headers: { ETag: `"${tok2}"` } }),
          });
        },
      },
    } as unknown as Parameters<
      OpsCanvasTenantSyncStore["scheduleLayoutPut"]
    >[0]["client"];

    // 1. Record first position edit on synthesized zone Z and start pre-PUT resync GET #1
    store.markPendingResync();
    store.recordGroupPos("pzone_z_r29", 140, 90);
    store.scheduleLayoutPut({
      client,
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    });
    await waitUntil(() => Boolean(resolveGet1), "R29 P2-2 GET #1 started");

    // 2. Commit unrelated bindable public layout ACK (canBindAckProvenance = true, tok1, bumps writeEpoch)
    commitPublicSaveOpsCanvasLayoutAck(qc, tid, {
      baseSnapshot: norm0,
      layout: publicAckLayout,
      parsedETag: { kind: "strong", token: tok1 },
    });
    expect(readQuerySnapshotTokenProvenance(qc, tid).provenance).toEqual({
      kind: "tokenized",
      token: tok1,
    });

    // 3. Resolve earlier GET #1 omitting server-deleted zone Z -> MUST preserve tok1 while
    //    starting current-epoch GET #2 (not binding stale GET #1 provenance)!
    resolveGet1({
      data: { ...norm0, revision: "rev-r29-p22-old-epoch", zones: [] },
      response: new Response(null, { headers: { ETag: `"${tok0}"` } }),
    });
    await waitUntil(
      () => Boolean(resolveGet2),
      "R29 P2-2 fresh GET #2 started",
    );
    expect(readQuerySnapshotTokenProvenance(qc, tid).provenance).toEqual({
      kind: "tokenized",
      token: tok1,
    });

    // 4. Resolve current-epoch GET #2 -> binds tok2, reconciles full topology, retires orphaned groupPos[Z]
    resolveGet2({
      data: serverDeletedZoneSnap,
      response: new Response(null, { headers: { ETag: `"${tok2}"` } }),
    });

    await waitUntil(
      () => getCalls === 2 && !store.isQueueBusy(),
      "R29 P2-2 fresh GET #2 settled",
    );
    expect(getCalls).toBe(2);
    expect(putCalls).toBe(0);
    expect(readQuerySnapshotTokenProvenance(qc, tid).provenance).toEqual({
      kind: "tokenized",
      token: tok2,
    });
    expect(
      conflicts.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
    ).toHaveLength(1);

    unsubErr();
    unsub();
    await waitUntil(
      () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
      "R29 P2-2 store evicted cleanly",
    );
    expect(
      (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
        .size,
    ).toBe(0);
  });

  it("[R29 P2-3] public ACK clearing final queued edit after failed resync immediately delivers latched conflict to mounted consumer", async () => {
    const tok0 = hexTokR23(0x2920);
    const tok1 = hexTokR23(0x2921);
    const qc = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const tid = "t_r29_p23_mounted_conflict_after_failed_resync";
    const key = opsCanvasSnapshotQueryKey(tid);
    const store = getOpsCanvasTenantSyncStore(qc, tid);
    const unsub = store.subscribe(() => {});
    const conflicts: Array<{ code: string }> = [];
    const unsubErr = store.registerErrorConsumer((err) => {
      conflicts.push(err);
    });

    const base = makeR22Base({ emptyGroup: true });
    const t0 = store.beginAuthoritativeSnapshotFetch();
    const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
      concurrencyToken: tok0,
    });
    store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
    qc.setQueryData(key, norm0);

    const client = {
      api: {
        GET: () =>
          Promise.reject(
            Object.assign(new Error("Internal error"), {
              code: "INTERNAL_ERROR",
              status: 500,
            }),
          ),
        PUT: () => Promise.reject(new Error("unexpected PUT")),
      },
    } as unknown as Parameters<
      OpsCanvasTenantSyncStore["scheduleLayoutPut"]
    >[0]["client"];

    // 1. Queue label edit on confirmed ordinary group grp_zone behind failing pre-PUT resync
    store.markPendingResync();
    store.recordGroupLabel("grp_zone", "Queued Label");
    store.scheduleLayoutPut({
      client,
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    });
    await waitUntil(
      () => store.isBlockedByResyncFailure() && !store.isQueueBusy(),
      "R29 P2-3 failed resync armed",
    );
    expect(store.hasPendingPut()).toBe(true);
    expect(conflicts).toHaveLength(0);

    // 2. Public ACK deletes grp_zone -> retires final delta and MUST immediately deliver conflict!
    commitPublicSaveOpsCanvasLayoutAck(qc, tid, {
      baseSnapshot: norm0,
      layout: {
        ...norm0.layout,
        groups: norm0.layout.groups.filter((g) => g.id !== "grp_zone"),
        updatedAt: "2026-12-29T23:46:10Z",
      },
      parsedETag: { kind: "strong", token: tok1 },
    });

    expect(store.hasPendingPut()).toBe(false);
    expect(
      conflicts.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
    ).toHaveLength(1);

    unsubErr();
    unsub();
    await waitUntil(
      () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
      "R29 P2-3 store evicted",
    );
    expect(
      (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
        .size,
    ).toBe(0);
  });

  it("[R29 P2-4] late retryable 409 after competing public ACK cleared sole delta does not recreate phantom pendingPut or pin unmounted store", async () => {
    const tok0 = hexTokR23(0x2930);
    const tok1 = hexTokR23(0x2931);
    const qc = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const tid = "t_r29_p24_late_409_after_public_ack_unmount";
    const key = opsCanvasSnapshotQueryKey(tid);
    const store = getOpsCanvasTenantSyncStore(qc, tid);
    const unsub = store.subscribe(() => {});

    const base = makeR22Base({ emptyGroup: true });
    const t0 = store.beginAuthoritativeSnapshotFetch();
    const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
      concurrencyToken: tok0,
    });
    store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
    qc.setQueryData(key, norm0);

    let rejectPut1!: (err: unknown) => void;
    const client = {
      api: {
        GET: () =>
          Promise.resolve({
            data: qc.getQueryData<OpsCanvasSnapshotResponse>(key)!,
            response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
          }),
        PUT: () =>
          new Promise((_resolve, reject) => {
            rejectPut1 = reject;
          }),
      },
    } as unknown as Parameters<
      OpsCanvasTenantSyncStore["scheduleLayoutPut"]
    >[0]["client"];

    // 1. Dispatch PUT A with sole local delta task:t1=150 (held)
    store.recordNodePos("task:t1", 150, 80);
    store.scheduleLayoutPut({
      client,
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    });
    await waitUntil(() => Boolean(rejectPut1), "R29 P2-4 PUT A dispatched");

    // 2. Arm resync and fail covering visibility GET (resyncBlockedByFailure = true)
    store.markPendingResync();
    const tVis = store.beginAuthoritativeSnapshotFetch();
    store.failAuthoritativeSnapshotFetch(tVis.fetchEpoch);
    store.endAuthoritativeSnapshotFetch(tVis.fetchEpoch);
    expect(store.isBlockedByResyncFailure()).toBe(true);

    // 3. Unmount final view while PUT A is active
    unsub();

    // 4. Competing public save commits task:t1=220 (tok1), reconciling away A's sole delta
    commitPublicSaveOpsCanvasLayoutAck(qc, tid, {
      baseSnapshot: norm0,
      layout: {
        ...norm0.layout,
        nodes: {
          ...norm0.layout.nodes,
          "task:t1": { height: 144, width: 300, x: 220, y: 80 },
        },
        updatedAt: "2026-12-29T23:47:10Z",
      },
      parsedETag: { kind: "strong", token: tok1 },
    });

    // 5. PUT A receives retryable 409 -> MUST NOT re-arm phantom pendingPut;
    //    unmounted store MUST release abandoned demand and evict cleanly!
    rejectPut1(new OpsCanvasLayoutConflictError("stale layout"));

    await waitUntil(
      () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
      "R29 P2-4 unmounted store evicted after late 409",
    );
    expect(
      (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
        .size,
    ).toBe(0);
    expect(hasQueryAbandonedRefresh(qc, tid)).toBe(true);
  });

  it("[R30 F1] delayed successful PUT 200 retires unrelated queued scalar overridden remotely while still advancing baselines for own echoed edits", async () => {
    // Case A: Delayed 200 on A (task:t2=540) after remote saved task:t1=220 (T2) retires queued B (task:t1=150)
    {
      const tok0 = hexTokR23(0x3001);
      const tok1 = hexTokR23(0x3002);
      const tok2 = hexTokR23(0x3003);
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = "t_r30_f1_delayed_200_remote_conflict";
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const base = makeR22Base({ emptyGroup: true });
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      const errors: Array<{ code: string }> = [];
      const sentBodies: OpsCanvasSnapshotResponse["layout"][] = [];
      let putCalls = 0;
      let resolvePut1!: (res: {
        data: OpsCanvasSnapshotResponse["layout"];
        response: Response;
      }) => void;
      const client = {
        api: {
          GET: () =>
            Promise.resolve({
              data: qc.getQueryData<OpsCanvasSnapshotResponse>(key)!,
              response: new Response(null, { headers: { ETag: `"${tok2}"` } }),
            }),
          PUT: (_path: string, opts: { body: unknown }) => {
            putCalls += 1;
            const body = opts.body as OpsCanvasSnapshotResponse["layout"];
            sentBodies.push(body);
            if (putCalls === 1) {
              return new Promise((resolve) => {
                resolvePut1 = resolve;
              });
            }
            return Promise.resolve({
              data: body,
              response: new Response(null, { headers: { ETag: `"${tok2}"` } }),
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];

      // 1. Dispatch PUT A moving ONLY task:t2=540 (held)
      store.recordNodePos("task:t2", 540, 80);
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });
      await waitUntil(() => Boolean(resolvePut1), "R30 F1A PUT A dispatched");

      // 2. Queue B moving task:t1=150 (based on 100) while PUT A is in flight
      store.recordNodePos("task:t1", 150, 80);
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });

      // 3. Remote client saves task:t1=220 alongside task:t2=540; visibility GET accepts T2
      const remoteSnapT2: OpsCanvasSnapshotResponse = {
        ...norm0,
        layout: {
          ...norm0.layout,
          nodes: {
            ...norm0.layout.nodes,
            "task:t1": { height: 144, width: 300, x: 220, y: 80 },
            "task:t2": { height: 144, width: 300, x: 540, y: 80 },
          },
          updatedAt: "2026-12-30T00:10:00Z",
        },
        revision: "rev-r30-f1a-remote-t2",
      };
      const tVis = store.beginAuthoritativeSnapshotFetch();
      const normVis = store.ingestAuthoritativeSnapshot(remoteSnapT2, tVis, {
        concurrencyToken: tok2,
      });
      store.endAuthoritativeSnapshotFetch(tVis.fetchEpoch);
      qc.setQueryData(key, normVis);

      // 4. Delayed 200 for PUT A resolves -> MUST retire queued B (150) with conflict and send 0 follow-up PUT!
      resolvePut1({
        data: {
          ...sentBodies[0]!,
          updatedAt: "2026-12-30T00:09:50Z",
        },
        response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
      });

      await waitUntil(() => !store.isQueueBusy(), "R30 F1A settled");
      await new Promise((r) => setTimeout(r, 40));

      expect(putCalls).toBe(1);
      expect(sentBodies.some((b) => b.nodes["task:t1"]?.x === 150)).toBe(false);
      expect(
        errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
      ).toHaveLength(1);
      expect(
        qc.getQueryData<OpsCanvasSnapshotResponse>(key)?.layout.nodes["task:t1"]
          ?.x,
      ).toBe(220);

      unsub();
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        "R30 F1A evicted",
      );
    }

    // Case B: Sequential local edits on the SAME node (A sends 140, B queues 170 -> A 200 advances base to 140 and commits 170)
    {
      const tok0 = hexTokR23(0x3004);
      const tok1 = hexTokR23(0x3005);
      const tok2 = hexTokR23(0x3006);
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = "t_r30_f1_sequential_same_node_echo";
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const base = makeR22Base({ emptyGroup: true });
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      const errors: Array<{ code: string }> = [];
      const sentBodies: Array<
        OpsCanvasSnapshotResponse["layout"] & {
          readonly expectedConcurrencyToken?: string;
        }
      > = [];
      let putCalls = 0;
      let resolvePut1!: (res: {
        data: OpsCanvasSnapshotResponse["layout"];
        response: Response;
      }) => void;
      const client = {
        api: {
          GET: () =>
            Promise.resolve({
              data: qc.getQueryData<OpsCanvasSnapshotResponse>(key)!,
              response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
            }),
          PUT: (_path: string, opts: { body: unknown }) => {
            putCalls += 1;
            const body = opts.body as OpsCanvasSnapshotResponse["layout"] & {
              readonly expectedConcurrencyToken?: string;
            };
            sentBodies.push(body);
            if (putCalls === 1) {
              return new Promise((resolve) => {
                resolvePut1 = resolve;
              });
            }
            return Promise.resolve({
              data: { ...body, updatedAt: "2026-12-30T00:10:30Z" },
              response: new Response(null, { headers: { ETag: `"${tok2}"` } }),
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];

      store.recordNodePos("task:t1", 140, 80);
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });
      await waitUntil(() => Boolean(resolvePut1), "R30 F1B PUT A dispatched");

      store.recordNodePos("task:t1", 170, 80);
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });

      resolvePut1({
        data: { ...sentBodies[0]!, updatedAt: "2026-12-30T00:10:15Z" },
        response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
      });

      await waitUntil(
        () => putCalls === 2 && !store.isQueueBusy(),
        "R30 F1B PUT #2 settled",
      );
      expect(sentBodies[1]!.expectedConcurrencyToken).toBe(tok1);
      expect(sentBodies[1]!.nodes["task:t1"]?.x).toBe(170);
      expect(errors).toHaveLength(0);

      unsub();
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        "R30 F1B evicted",
      );
    }
  });

  it("[R30 F2] advancing scalar delta baseline on matching authoritative echo preserves fresh 170 edit across 504 replay in both edit-after-echo and edit-before-echo orderings", async () => {
    for (const ordering of ["edit-after-echo", "edit-before-echo"] as const) {
      const tok0 = hexTokR23(ordering === "edit-after-echo" ? 0x3010 : 0x3014);
      const tok1 = hexTokR23(ordering === "edit-after-echo" ? 0x3011 : 0x3015);
      const tok2 = hexTokR23(ordering === "edit-after-echo" ? 0x3012 : 0x3016);
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = `t_r30_f2_${ordering}`;
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const base = makeR22Base({ emptyGroup: true });
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      const errors: Array<{ code: string }> = [];
      const sentBodies: Array<
        OpsCanvasSnapshotResponse["layout"] & {
          readonly expectedConcurrencyToken?: string;
        }
      > = [];
      let putCalls = 0;
      let rejectPut1!: (err: unknown) => void;
      const client = {
        api: {
          GET: () =>
            Promise.resolve({
              data: qc.getQueryData<OpsCanvasSnapshotResponse>(key)!,
              response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
            }),
          PUT: (_path: string, opts: { body: unknown }) => {
            putCalls += 1;
            const body = opts.body as OpsCanvasSnapshotResponse["layout"] & {
              readonly expectedConcurrencyToken?: string;
            };
            sentBodies.push(body);
            if (putCalls === 1) {
              return new Promise((_resolve, reject) => {
                rejectPut1 = reject;
              });
            }
            return Promise.resolve({
              data: { ...body, updatedAt: "2026-12-30T00:11:30Z" },
              response: new Response(null, { headers: { ETag: `"${tok2}"` } }),
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];

      // 1. Dispatch PUT A moving task:t1=150 (held)
      store.recordNodePos("task:t1", 150, 80);
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });
      await waitUntil(
        () => Boolean(rejectPut1),
        `R30 F2 (${ordering}) PUT A dispatched`,
      );

      const applyPublicEcho = () => {
        commitPublicSaveOpsCanvasLayoutAck(qc, tid, {
          baseSnapshot: norm0,
          layout: {
            ...norm0.layout,
            nodes: {
              ...norm0.layout.nodes,
              "task:t1": { height: 144, width: 300, x: 150, y: 80 },
            },
            updatedAt: "2026-12-30T00:11:10Z",
          },
          parsedETag: { kind: "strong", token: tok1 },
        });
      };

      const applyUserEdit170 = () => {
        store.recordNodePos("task:t1", 170, 80);
        store.scheduleLayoutPut({
          client,
          fallbackLens: "topology",
          fallbackViewport: { x: 0, y: 0, zoom: 1 },
          onError: (err: { code: string }) => errors.push(err),
          queryClient: qc,
          stageSize: { height: 800, width: 1200 },
        });
      };

      if (ordering === "edit-after-echo") {
        applyPublicEcho();
        applyUserEdit170();
      } else {
        applyUserEdit170();
        applyPublicEcho();
      }

      // 3. PUT A fails 504 -> fresh 170 edit MUST survive replay with 0 false conflicts and commit with tok1!
      rejectPut1(
        Object.assign(new Error("Gateway timeout"), {
          code: "GATEWAY_TIMEOUT",
          status: 504,
        }),
      );

      await waitUntil(
        () => putCalls === 2 && !store.isQueueBusy(),
        `R30 F2 (${ordering}) PUT #2 committed 170`,
      );
      expect(sentBodies[1]!.expectedConcurrencyToken).toBe(tok1);
      expect(sentBodies[1]!.nodes["task:t1"]?.x).toBe(170);
      expect(
        errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
      ).toHaveLength(0);

      unsub();
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        `R30 F2 (${ordering}) evicted`,
      );
      expect(
        (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
          .size,
      ).toBe(0);
    }
  });

  it("[R30 F3] mounted consumer immediately receives latched conflict after late retryable 409 leaves zero local deltas behind resyncBlockedByFailure", async () => {
    const tok0 = hexTokR23(0x3020);
    const tok1 = hexTokR23(0x3021);
    const qc = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const tid = "t_r30_f3_mounted_late_409_conflict_delivery";
    const key = opsCanvasSnapshotQueryKey(tid);
    const store = getOpsCanvasTenantSyncStore(qc, tid);
    const unsub = store.subscribe(() => {});
    const conflicts: Array<{ code: string }> = [];
    const unsubErr = store.registerErrorConsumer((err) => {
      conflicts.push(err);
    });

    const base = makeR22Base({ emptyGroup: true });
    const t0 = store.beginAuthoritativeSnapshotFetch();
    const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
      concurrencyToken: tok0,
    });
    store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
    qc.setQueryData(key, norm0);

    let rejectPut1!: (err: unknown) => void;
    const client = {
      api: {
        GET: () =>
          Promise.resolve({
            data: qc.getQueryData<OpsCanvasSnapshotResponse>(key)!,
            response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
          }),
        PUT: () =>
          new Promise((_resolve, reject) => {
            rejectPut1 = reject;
          }),
      },
    } as unknown as Parameters<
      OpsCanvasTenantSyncStore["scheduleLayoutPut"]
    >[0]["client"];

    // 1. Dispatch PUT A requesting task:t1=150 (held) while consumer stays mounted
    store.recordNodePos("task:t1", 150, 80);
    store.scheduleLayoutPut({
      client,
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    });
    await waitUntil(() => Boolean(rejectPut1), "R30 F3 PUT A dispatched");

    // 2. Visibility GET fails 500 -> arms resyncBlockedByFailure = true
    store.markPendingResync();
    const tVis = store.beginAuthoritativeSnapshotFetch();
    store.failAuthoritativeSnapshotFetch(tVis.fetchEpoch);
    store.endAuthoritativeSnapshotFetch(tVis.fetchEpoch);
    expect(store.isBlockedByResyncFailure()).toBe(true);

    // 3. Competing public ACK confirms task:t1=220 (retiring sole delta & latching conflict)
    commitPublicSaveOpsCanvasLayoutAck(qc, tid, {
      baseSnapshot: norm0,
      layout: {
        ...norm0.layout,
        nodes: {
          ...norm0.layout.nodes,
          "task:t1": { height: 144, width: 300, x: 220, y: 80 },
        },
        updatedAt: "2026-12-30T00:12:10Z",
      },
      parsedETag: { kind: "strong", token: tok1 },
    });
    expect(conflicts).toHaveLength(0);

    // 4. PUT A returns retryable 409 -> mounted consumer MUST immediately receive exact 1 conflict!
    rejectPut1(new OpsCanvasLayoutConflictError("stale layout"));

    await waitUntil(() => !store.isQueueBusy(), "R30 F3 PUT settled");
    expect(store.hasPendingPut()).toBe(false);
    expect(
      conflicts.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
    ).toHaveLength(1);

    unsubErr();
    unsub();
    await waitUntil(
      () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
      "R30 F3 store evicted",
    );
    expect(
      (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
        .size,
    ).toBe(0);
  });

  it("[R31 P2-1] remotely overridden scalar and member trackers retire stale queued edits on delayed 200 while preserving fresh post-override edits", async () => {
    // Case A: Scalar tracker remoteOverridden (A=140, queued B=170, remote=220/T2 -> B retired, 0 follow-up PUT)
    {
      const tok0 = hexTokR23(0x3101);
      const tok1 = hexTokR23(0x3102);
      const tok2 = hexTokR23(0x3103);
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = "t_r31_p21_scalar_overridden_retires_stale";
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const base = makeR22Base({ emptyGroup: true });
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      const errors: Array<{ code: string }> = [];
      const sentBodies: OpsCanvasSnapshotResponse["layout"][] = [];
      let putCalls = 0;
      let resolvePut1!: (res: {
        data: OpsCanvasSnapshotResponse["layout"];
        response: Response;
      }) => void;
      const client = {
        api: {
          GET: () =>
            Promise.resolve({
              data: qc.getQueryData<OpsCanvasSnapshotResponse>(key)!,
              response: new Response(null, { headers: { ETag: `"${tok2}"` } }),
            }),
          PUT: (_path: string, opts: { body: unknown }) => {
            putCalls += 1;
            const body = opts.body as OpsCanvasSnapshotResponse["layout"];
            sentBodies.push(body);
            if (putCalls === 1) {
              return new Promise((resolve) => {
                resolvePut1 = resolve;
              });
            }
            return Promise.resolve({
              data: body,
              response: new Response(null, { headers: { ETag: `"${tok2}"` } }),
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];

      store.recordNodePos("task:t1", 140, 80);
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });
      await waitUntil(() => Boolean(resolvePut1), "R31 P2-1A PUT A dispatched");

      // Queue B (170) BEFORE remote 220 arrives -> base is still 100
      store.recordNodePos("task:t1", 170, 80);
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });

      const remoteSnap220: OpsCanvasSnapshotResponse = {
        ...norm0,
        layout: {
          ...norm0.layout,
          nodes: {
            ...norm0.layout.nodes,
            "task:t1": { height: 144, width: 300, x: 220, y: 80 },
          },
          updatedAt: "2026-12-30T00:51:00Z",
        },
        revision: "rev-r31-p21a-remote-220",
      };
      const tVis = store.beginAuthoritativeSnapshotFetch();
      const normVis = store.ingestAuthoritativeSnapshot(remoteSnap220, tVis, {
        concurrencyToken: tok2,
      });
      store.endAuthoritativeSnapshotFetch(tVis.fetchEpoch);
      qc.setQueryData(key, normVis);

      resolvePut1({
        data: { ...sentBodies[0]!, updatedAt: "2026-12-30T00:50:55Z" },
        response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
      });

      await waitUntil(() => !store.isQueueBusy(), "R31 P2-1A settled");
      await new Promise((r) => setTimeout(r, 40));

      expect(putCalls).toBe(1);
      expect(sentBodies.some((b) => b.nodes["task:t1"]?.x === 170)).toBe(false);
      expect(
        errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
      ).toHaveLength(1);
      expect(
        qc.getQueryData<OpsCanvasSnapshotResponse>(key)?.layout.nodes["task:t1"]
          ?.x,
      ).toBe(220);

      unsub();
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        "R31 P2-1A evicted",
      );
    }

    // Case B: Fresh edit AFTER observing remote 220 (220 -> 260) survives delayed 200 and commits under tok2
    {
      const tok0 = hexTokR23(0x3104);
      const tok1 = hexTokR23(0x3105);
      const tok2 = hexTokR23(0x3106);
      const tok3 = hexTokR23(0x3107);
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = "t_r31_p21_fresh_post_220_survives";
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const base = makeR22Base({ emptyGroup: true });
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      const sentBodies: Array<
        OpsCanvasSnapshotResponse["layout"] & {
          readonly expectedConcurrencyToken?: string;
        }
      > = [];
      let putCalls = 0;
      let resolvePut1!: (res: {
        data: OpsCanvasSnapshotResponse["layout"];
        response: Response;
      }) => void;
      const client = {
        api: {
          GET: () =>
            Promise.resolve({
              data: qc.getQueryData<OpsCanvasSnapshotResponse>(key)!,
              response: new Response(null, { headers: { ETag: `"${tok2}"` } }),
            }),
          PUT: (_path: string, opts: { body: unknown }) => {
            putCalls += 1;
            const body = opts.body as OpsCanvasSnapshotResponse["layout"] & {
              readonly expectedConcurrencyToken?: string;
            };
            sentBodies.push(body);
            if (putCalls === 1) {
              return new Promise((resolve) => {
                resolvePut1 = resolve;
              });
            }
            return Promise.resolve({
              data: { ...body, updatedAt: "2026-12-30T00:51:30Z" },
              response: new Response(null, { headers: { ETag: `"${tok3}"` } }),
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];

      store.recordNodePos("task:t1", 140, 80);
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });
      await waitUntil(() => Boolean(resolvePut1), "R31 P2-1B PUT A dispatched");

      const remoteSnap220: OpsCanvasSnapshotResponse = {
        ...norm0,
        layout: {
          ...norm0.layout,
          nodes: {
            ...norm0.layout.nodes,
            "task:t1": { height: 144, width: 300, x: 220, y: 80 },
          },
          updatedAt: "2026-12-30T00:51:10Z",
        },
        revision: "rev-r31-p21b-remote-220",
      };
      const tVis = store.beginAuthoritativeSnapshotFetch();
      const normVis = store.ingestAuthoritativeSnapshot(remoteSnap220, tVis, {
        concurrencyToken: tok2,
      });
      store.endAuthoritativeSnapshotFetch(tVis.fetchEpoch);
      qc.setQueryData(key, normVis);

      // Fresh edit made AFTER observing remote 220 -> base is 220!
      store.recordNodePos("task:t1", 260, 80);
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });

      resolvePut1({
        data: { ...sentBodies[0]!, updatedAt: "2026-12-30T00:51:05Z" },
        response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
      });

      await waitUntil(
        () => putCalls === 2 && !store.isQueueBusy(),
        "R31 P2-1B PUT #2 committed 260",
      );
      expect(sentBodies[1]!.expectedConcurrencyToken).toBe(tok2);
      expect(sentBodies[1]!.nodes["task:t1"]?.x).toBe(260);

      unsub();
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        "R31 P2-1B evicted",
      );
    }

    // Case C: Member tracker remoteOverridden retires stale queued member reversal on delayed 200
    {
      const tok0 = hexTokR23(0x3108);
      const tok1 = hexTokR23(0x3109);
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = "t_r31_p21_member_overridden_retires";
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const base = makeR22Base({ emptyGroup: true });
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      const errors: Array<{ code: string }> = [];
      const sentBodies: OpsCanvasSnapshotResponse["layout"][] = [];
      let putCalls = 0;
      let resolvePut1!: (res: {
        data: OpsCanvasSnapshotResponse["layout"];
        response: Response;
      }) => void;
      const client = {
        api: {
          GET: () =>
            Promise.resolve({
              data: qc.getQueryData<OpsCanvasSnapshotResponse>(key)!,
              response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
            }),
          PUT: (_path: string, opts: { body: unknown }) => {
            putCalls += 1;
            const body = opts.body as OpsCanvasSnapshotResponse["layout"];
            sentBodies.push(body);
            if (putCalls === 1) {
              return new Promise((resolve) => {
                resolvePut1 = resolve;
              });
            }
            return Promise.resolve({
              data: body,
              response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];

      // PUT A adds task:t1 to grp_zone (held), then user queues remove task:t1 (basePresent=false)
      store.recordOrdinaryGroupMemberChange("grp_zone", "task:t1", "add");
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });
      await waitUntil(() => Boolean(resolvePut1), "R31 P2-1C PUT A dispatched");

      // Remote first echoes add, then removes, then another client re-adds (remoteOverridden=true, confirmedHas=true)
      store.recordOrdinaryGroupMemberChange("grp_zone", "task:t1", "remove");
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });

      const snapEcho: OpsCanvasSnapshotResponse = {
        ...norm0,
        layout: {
          ...norm0.layout,
          groups: norm0.layout.groups.map((g) =>
            g.id === "grp_zone" ? { ...g, nodeIds: ["task:t1"] } : g,
          ),
        },
        revision: "rev-r31-p21c-echo",
      };
      const tE1 = store.beginAuthoritativeSnapshotFetch();
      const normE1 = store.ingestAuthoritativeSnapshot(snapEcho, tE1, {
        concurrencyToken: tok1,
      });
      store.endAuthoritativeSnapshotFetch(tE1.fetchEpoch);
      qc.setQueryData(key, normE1);

      const snapRemoved: OpsCanvasSnapshotResponse = {
        ...norm0,
        layout: {
          ...norm0.layout,
          groups: norm0.layout.groups.map((g) =>
            g.id === "grp_zone" ? { ...g, nodeIds: [] } : g,
          ),
        },
        revision: "rev-r31-p21c-removed",
      };
      const tE2 = store.beginAuthoritativeSnapshotFetch();
      const normE2 = store.ingestAuthoritativeSnapshot(snapRemoved, tE2, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(tE2.fetchEpoch);
      qc.setQueryData(key, normE2);

      // Now remote re-adds task:t1 -> tracker.remoteOverridden=true AND confirmedHas=true != basePresent(false)
      const snapReAdded: OpsCanvasSnapshotResponse = {
        ...norm0,
        layout: {
          ...norm0.layout,
          groups: norm0.layout.groups.map((g) =>
            g.id === "grp_zone" ? { ...g, nodeIds: ["task:t1"] } : g,
          ),
        },
        revision: "rev-r31-p21c-readded",
      };
      const tE3 = store.beginAuthoritativeSnapshotFetch();
      const normE3 = store.ingestAuthoritativeSnapshot(snapReAdded, tE3, {
        concurrencyToken: tok1,
      });
      store.endAuthoritativeSnapshotFetch(tE3.fetchEpoch);
      qc.setQueryData(key, normE3);

      resolvePut1({
        data: { ...sentBodies[0]!, updatedAt: "2026-12-30T00:51:45Z" },
        response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
      });

      await waitUntil(() => !store.isQueueBusy(), "R31 P2-1C settled");
      await new Promise((r) => setTimeout(r, 40));

      expect(putCalls).toBe(1);
      expect(
        errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
      ).toHaveLength(1);
      expect(
        qc
          .getQueryData<OpsCanvasSnapshotResponse>(key)
          ?.layout.groups.find((g) => g.id === "grp_zone")?.nodeIds,
      ).toEqual(["task:t1"]);

      unsub();
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        "R31 P2-1C evicted",
      );
    }
  });

  it("[R31 P2-2] first-time fallback viewport materialization advances absent baseline cleanly while competing remote viewport materialization still conflicts", async () => {
    for (const hasCompetingRemote of [false, true] as const) {
      const tok0 = hexTokR23(hasCompetingRemote ? 0x3114 : 0x3110);
      const tok1 = hexTokR23(hasCompetingRemote ? 0x3115 : 0x3111);
      const tok2 = hexTokR23(hasCompetingRemote ? 0x3116 : 0x3112);
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = `t_r31_p22_viewport_materialize_${String(hasCompetingRemote)}`;
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const baseRaw = makeR22Base({ emptyGroup: true });
      const baseNoVp: OpsCanvasSnapshotResponse = {
        ...baseRaw,
        layout: {
          ...baseRaw.layout,
          viewport: undefined,
        },
      };
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(baseNoVp, t0, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      const errors: Array<{ code: string }> = [];
      const sentBodies: OpsCanvasSnapshotResponse["layout"][] = [];
      let putCalls = 0;
      let resolvePut1!: (res: {
        data: OpsCanvasSnapshotResponse["layout"];
        response: Response;
      }) => void;
      const client = {
        api: {
          GET: () =>
            Promise.resolve({
              data: qc.getQueryData<OpsCanvasSnapshotResponse>(key)!,
              response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
            }),
          PUT: (_path: string, opts: { body: unknown }) => {
            putCalls += 1;
            const body = opts.body as OpsCanvasSnapshotResponse["layout"];
            sentBodies.push(body);
            if (putCalls === 1) {
              return new Promise((resolve) => {
                resolvePut1 = resolve;
              });
            }
            return Promise.resolve({
              data: { ...body, updatedAt: "2026-12-30T00:52:20Z" },
              response: new Response(null, { headers: { ETag: `"${tok2}"` } }),
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];

      // 1. Node-only PUT A materializes fallback viewport {x:0,y:0,zoom:1}
      store.recordNodePos("task:t1", 160, 80);
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });
      await waitUntil(() => Boolean(resolvePut1), "R31 P2-2 PUT A dispatched");

      // 2. Queue pan {x:40,y:0,zoom:1} (base=absent) while PUT A is in flight
      store.recordViewport({ x: 40, y: 0, zoom: 1 }, { x: 0, y: 0, zoom: 1 });
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });

      if (hasCompetingRemote) {
        const remoteVpSnap: OpsCanvasSnapshotResponse = {
          ...norm0,
          layout: {
            ...norm0.layout,
            viewport: { x: 99, y: 0, zoom: 1 },
          },
          revision: "rev-r31-p22-competing-vp",
        };
        const tVis = store.beginAuthoritativeSnapshotFetch();
        const normVis = store.ingestAuthoritativeSnapshot(remoteVpSnap, tVis, {
          concurrencyToken: tok2,
        });
        store.endAuthoritativeSnapshotFetch(tVis.fetchEpoch);
        qc.setQueryData(key, normVis);
      }

      resolvePut1({
        data: { ...sentBodies[0]!, updatedAt: "2026-12-30T00:52:10Z" },
        response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
      });

      if (hasCompetingRemote) {
        await waitUntil(() => !store.isQueueBusy(), "R31 P2-2 remote settled");
        await new Promise((r) => setTimeout(r, 40));
        expect(putCalls).toBe(1);
        expect(
          errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
        ).toHaveLength(1);
        expect(
          qc.getQueryData<OpsCanvasSnapshotResponse>(key)?.layout.viewport,
        ).toEqual({ x: 99, y: 0, zoom: 1 });
      } else {
        await waitUntil(
          () => putCalls === 2 && !store.isQueueBusy(),
          "R31 P2-2 PUT #2 committed pan",
        );
        expect(errors).toHaveLength(0);
        expect(sentBodies[1]!.viewport).toEqual({ x: 40, y: 0, zoom: 1 });
      }

      unsub();
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        "R31 P2-2 evicted",
      );
    }
  });

  it("[R31 P2-3] unrelated PUT 200 preserves queued local group creation along with its queued membership, label, pos, and size edits", async () => {
    const tok0 = hexTokR23(0x3120);
    const tok1 = hexTokR23(0x3121);
    const tok2 = hexTokR23(0x3122);
    const qc = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const tid = "t_r31_p23_unrelated_put_preserves_queued_create_members";
    const key = opsCanvasSnapshotQueryKey(tid);
    const store = getOpsCanvasTenantSyncStore(qc, tid);
    const unsub = store.subscribe(() => {});
    const base = makeR22Base({ emptyGroup: true });
    const t0 = store.beginAuthoritativeSnapshotFetch();
    const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
      concurrencyToken: tok0,
    });
    store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
    qc.setQueryData(key, norm0);

    const errors: Array<{ code: string }> = [];
    const sentBodies: OpsCanvasSnapshotResponse["layout"][] = [];
    let putCalls = 0;
    let resolvePut1!: (res: {
      data: OpsCanvasSnapshotResponse["layout"];
      response: Response;
    }) => void;
    const client = {
      api: {
        GET: () =>
          Promise.resolve({
            data: qc.getQueryData<OpsCanvasSnapshotResponse>(key)!,
            response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
          }),
        PUT: (_path: string, opts: { body: unknown }) => {
          putCalls += 1;
          const body = opts.body as OpsCanvasSnapshotResponse["layout"];
          sentBodies.push(body);
          if (putCalls === 1) {
            return new Promise((resolve) => {
              resolvePut1 = resolve;
            });
          }
          return Promise.resolve({
            data: { ...body, updatedAt: "2026-12-30T00:53:20Z" },
            response: new Response(null, { headers: { ETag: `"${tok2}"` } }),
          });
        },
      },
    } as unknown as Parameters<
      OpsCanvasTenantSyncStore["scheduleLayoutPut"]
    >[0]["client"];

    // 1. Hold unrelated PUT A in flight
    store.recordNodePos("task:t2", 550, 80);
    store.scheduleLayoutPut({
      client,
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      onError: (err: { code: string }) => errors.push(err),
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    });
    await waitUntil(() => Boolean(resolvePut1), "R31 P2-3 PUT A dispatched");

    // 2. Queue creation of ordinary group G + membership + label + pos + size edits
    store.recordGroupCreate({
      height: 280,
      id: "grp_new_r31",
      label: "Initial Group",
      nodeIds: [],
      width: 420,
      x: 40,
      y: 40,
    });
    store.recordOrdinaryGroupMemberChange("grp_new_r31", "task:t1", "add");
    store.recordGroupLabel("grp_new_r31", "Updated Group");
    store.recordGroupPos("grp_new_r31", 72, 96);
    store.recordGroupSize("grp_new_r31", 480, 320);
    store.scheduleLayoutPut({
      client,
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      onError: (err: { code: string }) => errors.push(err),
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    });

    // 3. Unrelated PUT A returns 200 (layout predates grp_new_r31) -> 0 conflicts, PUT #2 creates G with task:t1!
    resolvePut1({
      data: { ...sentBodies[0]!, updatedAt: "2026-12-30T00:53:10Z" },
      response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
    });

    await waitUntil(
      () => putCalls === 2 && !store.isQueueBusy(),
      "R31 P2-3 PUT #2 committed created group with members",
    );
    expect(errors).toHaveLength(0);
    const createdGroup = sentBodies[1]!.groups.find(
      (g) => g.id === "grp_new_r31",
    );
    expect(createdGroup).toMatchObject({
      height: 320,
      id: "grp_new_r31",
      label: "Updated Group",
      nodeIds: ["task:t1"],
      width: 480,
      x: 72,
      y: 96,
    });

    unsub();
    await waitUntil(
      () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
      "R31 P2-3 evicted",
    );
  });

  it("[R31 P2-4] remote color-only change on newly created group preserves independent queued rename/pos/size edits while remote label change still conflicts", async () => {
    for (const remoteChangedLabel of [false, true] as const) {
      const tok0 = hexTokR23(remoteChangedLabel ? 0x3134 : 0x3130);
      const tok1 = hexTokR23(remoteChangedLabel ? 0x3135 : 0x3131);
      const tok2 = hexTokR23(remoteChangedLabel ? 0x3136 : 0x3132);
      const tok3 = hexTokR23(remoteChangedLabel ? 0x3137 : 0x3133);
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = `t_r31_p24_color_diverge_${String(remoteChangedLabel)}`;
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const base = makeR22Base({ emptyGroup: true });
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      const errors: Array<{ code: string }> = [];
      const sentBodies: OpsCanvasSnapshotResponse["layout"][] = [];
      let putCalls = 0;
      let resolvePut1!: (res: {
        data: OpsCanvasSnapshotResponse["layout"];
        response: Response;
      }) => void;
      const client = {
        api: {
          GET: () =>
            Promise.resolve({
              data: qc.getQueryData<OpsCanvasSnapshotResponse>(key)!,
              response: new Response(null, { headers: { ETag: `"${tok2}"` } }),
            }),
          PUT: (_path: string, opts: { body: unknown }) => {
            putCalls += 1;
            const body = opts.body as OpsCanvasSnapshotResponse["layout"];
            sentBodies.push(body);
            if (putCalls === 1) {
              return new Promise((resolve) => {
                resolvePut1 = resolve;
              });
            }
            return Promise.resolve({
              data: { ...body, updatedAt: "2026-12-30T00:54:20Z" },
              response: new Response(null, { headers: { ETag: `"${tok3}"` } }),
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];

      // 1. PUT A creates grp_c_r31 (label: "Old", color: "#2563EB") — delayed
      const createdG = {
        color: "#2563EB",
        height: 260,
        id: "grp_c_r31",
        label: "Old",
        nodeIds: [] as string[],
        width: 400,
        x: 50,
        y: 60,
      };
      store.recordGroupCreate(createdG);
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });
      await waitUntil(() => Boolean(resolvePut1), "R31 P2-4 PUT A dispatched");

      // 2. Queue rename/pos/size edits on grp_c_r31
      store.recordGroupLabel("grp_c_r31", "New");
      store.recordGroupPos("grp_c_r31", 110, 120);
      store.recordGroupSize("grp_c_r31", 460, 310);
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });

      // 3. Remote changes color to "#DC2626" (and optionally label to "Remote") -> createTracker.remoteDiverged = true
      const remoteSnap: OpsCanvasSnapshotResponse = {
        ...norm0,
        layout: {
          ...norm0.layout,
          groups: [
            ...norm0.layout.groups,
            {
              ...createdG,
              color: "#DC2626",
              label: remoteChangedLabel ? "Remote" : "Old",
            },
          ],
          updatedAt: "2026-12-30T00:54:10Z",
        },
        revision: "rev-r31-p24-remote-color",
      };
      const tVis = store.beginAuthoritativeSnapshotFetch();
      const normVis = store.ingestAuthoritativeSnapshot(remoteSnap, tVis, {
        concurrencyToken: tok2,
      });
      store.endAuthoritativeSnapshotFetch(tVis.fetchEpoch);
      qc.setQueryData(key, normVis);

      // 4. Delayed PUT A 200 settles
      resolvePut1({
        data: { ...sentBodies[0]!, updatedAt: "2026-12-30T00:54:05Z" },
        response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
      });

      await waitUntil(
        () => putCalls === 2 && !store.isQueueBusy(),
        "R31 P2-4 PUT #2 settled",
      );
      const savedG = sentBodies[1]!.groups.find((g) => g.id === "grp_c_r31");
      expect(savedG?.color).toBe("#DC2626");
      expect(savedG?.x).toBe(110);
      expect(savedG?.y).toBe(120);
      expect(savedG?.width).toBe(460);
      expect(savedG?.height).toBe(310);
      if (remoteChangedLabel) {
        expect(savedG?.label).toBe("Remote");
        expect(
          errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
        ).toHaveLength(1);
      } else {
        expect(savedG?.label).toBe("New");
        expect(errors).toHaveLength(0);
      }

      unsub();
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        "R31 P2-4 evicted",
      );
    }
  });

  it("[R31 P2-5] matching public ACK for untracked queued field advances baseline so subsequent edit survives 504 replay", async () => {
    const tok0 = hexTokR23(0x3140);
    const tok1 = hexTokR23(0x3141);
    const tok2 = hexTokR23(0x3142);
    const qc = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const tid = "t_r31_p25_untracked_queued_echo_baseline";
    const key = opsCanvasSnapshotQueryKey(tid);
    const store = getOpsCanvasTenantSyncStore(qc, tid);
    const unsub = store.subscribe(() => {});
    const base = makeR22Base({ emptyGroup: true });
    const t0 = store.beginAuthoritativeSnapshotFetch();
    const norm0 = store.ingestAuthoritativeSnapshot(base, t0, {
      concurrencyToken: tok0,
    });
    store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
    qc.setQueryData(key, norm0);

    const errors: Array<{ code: string }> = [];
    const sentBodies: Array<
      OpsCanvasSnapshotResponse["layout"] & {
        readonly expectedConcurrencyToken?: string;
      }
    > = [];
    let putCalls = 0;
    let rejectPut1!: (err: unknown) => void;
    const client = {
      api: {
        GET: () =>
          Promise.resolve({
            data: qc.getQueryData<OpsCanvasSnapshotResponse>(key)!,
            response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
          }),
        PUT: (_path: string, opts: { body: unknown }) => {
          putCalls += 1;
          const body = opts.body as OpsCanvasSnapshotResponse["layout"] & {
            readonly expectedConcurrencyToken?: string;
          };
          sentBodies.push(body);
          if (putCalls === 1) {
            return new Promise((_resolve, reject) => {
              rejectPut1 = reject;
            });
          }
          return Promise.resolve({
            data: { ...body, updatedAt: "2026-12-30T00:55:20Z" },
            response: new Response(null, { headers: { ETag: `"${tok2}"` } }),
          });
        },
      },
    } as unknown as Parameters<
      OpsCanvasTenantSyncStore["scheduleLayoutPut"]
    >[0]["client"];

    // 1. PUT A moves task:t2=540 (no task:t1 tracker); queue B moving task:t1=150
    store.recordNodePos("task:t2", 540, 80);
    store.scheduleLayoutPut({
      client,
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      onError: (err: { code: string }) => errors.push(err),
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    });
    await waitUntil(() => Boolean(rejectPut1), "R31 P2-5 PUT A dispatched");

    store.recordNodePos("task:t1", 150, 80);
    store.scheduleLayoutPut({
      client,
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      onError: (err: { code: string }) => errors.push(err),
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    });

    // 2. Bindable public save confirms task:t1=150 (T1) -> advances untracked B.base from 100 to 150!
    commitPublicSaveOpsCanvasLayoutAck(qc, tid, {
      baseSnapshot: norm0,
      layout: {
        ...norm0.layout,
        nodes: {
          ...norm0.layout.nodes,
          "task:t1": { height: 144, width: 300, x: 150, y: 80 },
        },
        updatedAt: "2026-12-30T00:55:10Z",
      },
      parsedETag: { kind: "strong", token: tok1 },
    });

    // 3. User moves task:t1 -> 170, then PUT A fails 504 -> 170 MUST survive with 0 false conflicts!
    store.recordNodePos("task:t1", 170, 80);
    store.scheduleLayoutPut({
      client,
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      onError: (err: { code: string }) => errors.push(err),
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    });

    rejectPut1(
      Object.assign(new Error("Gateway timeout"), {
        code: "GATEWAY_TIMEOUT",
        status: 504,
      }),
    );

    await waitUntil(
      () => putCalls === 2 && !store.isQueueBusy(),
      "R31 P2-5 PUT #2 committed 170",
    );
    expect(sentBodies[1]!.expectedConcurrencyToken).toBe(tok1);
    expect(sentBodies[1]!.nodes["task:t1"]?.x).toBe(170);
    expect(sentBodies[1]!.nodes["task:t2"]?.x).toBe(540);
    expect(
      errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
    ).toHaveLength(0);

    unsub();
    await waitUntil(
      () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
      "R31 P2-5 evicted",
    );
  });

  it("[R31 P3-2] directional viewport precision comparison detects remote 0.254 -> 0.254032 change as conflict on delayed PUT 200", async () => {
    const tok0 = hexTokR23(0x3150);
    const tok1 = hexTokR23(0x3151);
    const tok2 = hexTokR23(0x3152);
    const qc = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const tid = "t_r31_p32_directional_viewport_precision";
    const key = opsCanvasSnapshotQueryKey(tid);
    const store = getOpsCanvasTenantSyncStore(qc, tid);
    const unsub = store.subscribe(() => {});
    const baseRaw = makeR22Base({ emptyGroup: true });
    const baseVp: OpsCanvasSnapshotResponse = {
      ...baseRaw,
      layout: {
        ...baseRaw.layout,
        viewport: { x: 0, y: 0, zoom: 0.254 },
      },
    };
    const t0 = store.beginAuthoritativeSnapshotFetch();
    const norm0 = store.ingestAuthoritativeSnapshot(baseVp, t0, {
      concurrencyToken: tok0,
    });
    store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
    qc.setQueryData(key, norm0);

    const errors: Array<{ code: string }> = [];
    const sentBodies: OpsCanvasSnapshotResponse["layout"][] = [];
    let putCalls = 0;
    let resolvePut1!: (res: {
      data: OpsCanvasSnapshotResponse["layout"];
      response: Response;
    }) => void;
    const client = {
      api: {
        GET: () =>
          Promise.resolve({
            data: qc.getQueryData<OpsCanvasSnapshotResponse>(key)!,
            response: new Response(null, { headers: { ETag: `"${tok2}"` } }),
          }),
        PUT: (_path: string, opts: { body: unknown }) => {
          putCalls += 1;
          const body = opts.body as OpsCanvasSnapshotResponse["layout"];
          sentBodies.push(body);
          if (putCalls === 1) {
            return new Promise((resolve) => {
              resolvePut1 = resolve;
            });
          }
          return Promise.resolve({
            data: body,
            response: new Response(null, { headers: { ETag: `"${tok2}"` } }),
          });
        },
      },
    } as unknown as Parameters<
      OpsCanvasTenantSyncStore["scheduleLayoutPut"]
    >[0]["client"];

    // 1. Node-only PUT A (untracked viewport at baseline zoom=0.254)
    store.recordNodePos("task:t1", 180, 80);
    store.scheduleLayoutPut({
      client,
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 0.254 },
      onError: (err: { code: string }) => errors.push(err),
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    });
    await waitUntil(() => Boolean(resolvePut1), "R31 P3-2 PUT A dispatched");

    // 2. Queue local zoom=0.5 (base=0.254)
    store.recordViewport(
      { x: 0, y: 0, zoom: 0.5 },
      { x: 0, y: 0, zoom: 0.254 },
    );
    store.scheduleLayoutPut({
      client,
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 0.254 },
      onError: (err: { code: string }) => errors.push(err),
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    });

    // 3. Intervening authoritative GET delivers remote precision edit zoom=0.254032 (T2)
    const remotePreciseSnap: OpsCanvasSnapshotResponse = {
      ...norm0,
      layout: {
        ...norm0.layout,
        viewport: { x: 0, y: 0, zoom: 0.254032 },
      },
      revision: "rev-r31-p32-precise-vp",
    };
    const tVis = store.beginAuthoritativeSnapshotFetch();
    const normVis = store.ingestAuthoritativeSnapshot(remotePreciseSnap, tVis, {
      concurrencyToken: tok2,
    });
    store.endAuthoritativeSnapshotFetch(tVis.fetchEpoch);
    qc.setQueryData(key, normVis);

    // 4. Delayed PUT A 200 settles -> MUST detect conflict on 0.254 vs 0.254032 (NOT absorbed!)
    resolvePut1({
      data: { ...sentBodies[0]!, updatedAt: "2026-12-30T00:56:10Z" },
      response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
    });

    await waitUntil(() => !store.isQueueBusy(), "R31 P3-2 settled");
    await new Promise((r) => setTimeout(r, 40));

    expect(putCalls).toBe(1);
    expect(
      errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
    ).toHaveLength(1);
    expect(
      qc.getQueryData<OpsCanvasSnapshotResponse>(key)?.layout.viewport?.zoom,
    ).toBe(0.254032);

    unsub();
    await waitUntil(
      () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
      "R31 P3-2 evicted",
    );
  });

  it("[R32 F1] creation fallback never re-authorizes an overridden member tracker across delayed 200 ACK and 504 replay", async () => {
    const tok0 = "f100".repeat(16);
    const tok1 = "f111".repeat(16);
    const tok2 = "f122".repeat(16);
    const tok3 = "f133".repeat(16);

    for (const outcome of ["ack200", "timeout504"] as const) {
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = `t_r32_f1_${outcome}`;
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const baseSnap = makeR22Base({ emptyGroup: true });
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(baseSnap, t0, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      const errors: Array<{ code: string }> = [];
      const sentBodies: OpsCanvasSnapshotResponse["layout"][] = [];
      let putCalls = 0;
      let resolvePut1!: (res: {
        data: OpsCanvasSnapshotResponse["layout"];
        response: Response;
      }) => void;
      let rejectPut1!: (err: unknown) => void;
      const client = {
        api: {
          GET: () =>
            Promise.resolve({
              data: qc.getQueryData<OpsCanvasSnapshotResponse>(key)!,
              response: new Response(null, { headers: { ETag: `"${tok3}"` } }),
            }),
          PUT: (_path: string, opts: { body: unknown }) => {
            putCalls += 1;
            const body = opts.body as OpsCanvasSnapshotResponse["layout"];
            sentBodies.push(body);
            if (putCalls === 1) {
              return new Promise((resolve, reject) => {
                resolvePut1 = resolve;
                rejectPut1 = reject;
              });
            }
            return Promise.resolve({
              data: body,
              response: new Response(null, { headers: { ETag: `"${tok3}"` } }),
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];

      const newGroup = {
        color: "#2563EB",
        height: 220,
        id: "grp_r32_f1",
        label: "Created Group",
        nodeIds: [] as string[],
        width: 300,
        x: 60,
        y: 60,
      };
      store.recordGroupCreate(newGroup);
      store.recordOrdinaryGroupMemberChange("grp_r32_f1", "task:t1", "add");
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });
      await waitUntil(() => Boolean(resolvePut1), `R32 F1 ${outcome} PUT A`);

      // Queue removal while PUT A is delayed
      store.recordOrdinaryGroupMemberChange("grp_r32_f1", "task:t1", "remove");
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });

      // Authoritative GETs: [t1] -> [] -> [t1] + remote color change
      const withGroup = (
        nodeIds: string[],
        color: string,
        rev: string,
      ): OpsCanvasSnapshotResponse => ({
        ...norm0,
        layout: {
          ...norm0.layout,
          groups: [...norm0.layout.groups, { ...newGroup, color, nodeIds }],
        },
        revision: rev,
      });

      const t1 = store.beginAuthoritativeSnapshotFetch();
      const norm1 = store.ingestAuthoritativeSnapshot(
        withGroup(["task:t1"], "#2563EB", "rev-r32-f1-echo"),
        t1,
        { concurrencyToken: tok1 },
      );
      store.endAuthoritativeSnapshotFetch(t1.fetchEpoch);
      qc.setQueryData(key, norm1);

      const t2 = store.beginAuthoritativeSnapshotFetch();
      const norm2 = store.ingestAuthoritativeSnapshot(
        withGroup([], "#2563EB", "rev-r32-f1-removed"),
        t2,
        { concurrencyToken: tok2 },
      );
      store.endAuthoritativeSnapshotFetch(t2.fetchEpoch);
      qc.setQueryData(key, norm2);

      const t3 = store.beginAuthoritativeSnapshotFetch();
      const norm3 = store.ingestAuthoritativeSnapshot(
        withGroup(["task:t1"], "#EF4444", "rev-r32-f1-readded"),
        t3,
        { concurrencyToken: tok3 },
      );
      store.endAuthoritativeSnapshotFetch(t3.fetchEpoch);
      qc.setQueryData(key, norm3);

      if (outcome === "ack200") {
        resolvePut1({
          data: { ...sentBodies[0]!, updatedAt: "2026-12-30T01:25:00Z" },
          response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
        });
      } else {
        rejectPut1({
          code: "GATEWAY_TIMEOUT",
          message: "504 timeout",
          status: 504,
        });
      }

      await waitUntil(() => !store.isQueueBusy(), `R32 F1 ${outcome} settled`);
      await new Promise((r) => setTimeout(r, 40));

      if (outcome === "ack200") {
        expect(putCalls).toBe(1);
      } else if (sentBodies.length > 1) {
        const retriedG = sentBodies[1]!.groups.find(
          (g) => g.id === "grp_r32_f1",
        );
        expect(retriedG?.nodeIds).toEqual(["task:t1"]);
        expect(retriedG?.color).toBe("#EF4444");
      }
      expect(
        errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
      ).toHaveLength(1);
      const cachedG = qc
        .getQueryData<OpsCanvasSnapshotResponse>(key)
        ?.layout.groups.find((g) => g.id === "grp_r32_f1");
      expect(cachedG?.nodeIds).toEqual(["task:t1"]);
      expect(cachedG?.color).toBe("#EF4444");

      unsub();
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        `R32 F1 ${outcome} evicted`,
      );
    }
  });

  it("[R32 F2] creation payload fallback never overrides an established present baseline for group label, position, or size", async () => {
    const tok0 = "f200".repeat(16);
    const tok1 = "f211".repeat(16);
    const tok2 = "f222".repeat(16);
    const tok3 = "f233".repeat(16);
    const qc = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const tid = "t_r32_f2_present_baseline";
    const key = opsCanvasSnapshotQueryKey(tid);
    const store = getOpsCanvasTenantSyncStore(qc, tid);
    const unsub = store.subscribe(() => {});
    const baseSnap = makeR22Base({ emptyGroup: true });
    const t0 = store.beginAuthoritativeSnapshotFetch();
    const norm0 = store.ingestAuthoritativeSnapshot(baseSnap, t0, {
      concurrencyToken: tok0,
    });
    store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
    qc.setQueryData(key, norm0);

    const errors: Array<{ code: string }> = [];
    const sentBodies: OpsCanvasSnapshotResponse["layout"][] = [];
    let putCalls = 0;
    let resolvePut1!: (res: {
      data: OpsCanvasSnapshotResponse["layout"];
      response: Response;
    }) => void;
    const client = {
      api: {
        GET: () =>
          Promise.resolve({
            data: qc.getQueryData<OpsCanvasSnapshotResponse>(key)!,
            response: new Response(null, { headers: { ETag: `"${tok3}"` } }),
          }),
        PUT: (_path: string, opts: { body: unknown }) => {
          putCalls += 1;
          const body = opts.body as OpsCanvasSnapshotResponse["layout"];
          sentBodies.push(body);
          if (putCalls === 1) {
            return new Promise((resolve) => {
              resolvePut1 = resolve;
            });
          }
          return Promise.resolve({
            data: body,
            response: new Response(null, { headers: { ETag: `"${tok3}"` } }),
          });
        },
      },
    } as unknown as Parameters<
      OpsCanvasTenantSyncStore["scheduleLayoutPut"]
    >[0]["client"];

    const createdGroup = {
      color: "#2563EB",
      height: 220,
      id: "grp_r32_f2",
      label: "Old",
      nodeIds: [] as string[],
      width: 320,
      x: 60,
      y: 70,
    };
    store.recordGroupCreate(createdGroup);
    store.scheduleLayoutPut({
      client,
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      onError: (err: { code: string }) => errors.push(err),
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    });
    await waitUntil(() => Boolean(resolvePut1), "R32 F2 PUT A dispatched");

    // Remote edits label/x/width + color -> authoritative GET confirms present baselines
    const remoteChanged: OpsCanvasSnapshotResponse = {
      ...norm0,
      layout: {
        ...norm0.layout,
        groups: [
          ...norm0.layout.groups,
          {
            ...createdGroup,
            color: "#EF4444",
            height: 260,
            label: "Remote",
            width: 400,
            x: 140,
            y: 150,
          },
        ],
      },
      revision: "rev-r32-f2-remote",
    };
    const t1 = store.beginAuthoritativeSnapshotFetch();
    const norm1 = store.ingestAuthoritativeSnapshot(remoteChanged, t1, {
      concurrencyToken: tok2,
    });
    store.endAuthoritativeSnapshotFetch(t1.fetchEpoch);
    qc.setQueryData(key, norm1);

    // User edits label/pos/size from present baselines ("Remote" / 140,150 / 400,260)
    store.recordGroupLabel("grp_r32_f2", "New");
    store.recordGroupPos("grp_r32_f2", 220, 230);
    store.recordGroupSize("grp_r32_f2", 480, 310);
    store.scheduleLayoutPut({
      client,
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      onError: (err: { code: string }) => errors.push(err),
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    });

    // Remote reverts label/pos/size back to creation values ("Old" / 60,70 / 320,220) keeping red color
    const remoteReverted: OpsCanvasSnapshotResponse = {
      ...norm0,
      layout: {
        ...norm0.layout,
        groups: [...norm0.layout.groups, { ...createdGroup, color: "#EF4444" }],
      },
      revision: "rev-r32-f2-reverted",
    };
    const t2 = store.beginAuthoritativeSnapshotFetch();
    const norm2 = store.ingestAuthoritativeSnapshot(remoteReverted, t2, {
      concurrencyToken: tok3,
    });
    store.endAuthoritativeSnapshotFetch(t2.fetchEpoch);
    qc.setQueryData(key, norm2);

    // Delayed PUT A 200 settles -> MUST retire New/220/480 with conflict (never use Old creation fallback over present Remote baseline!)
    resolvePut1({
      data: { ...sentBodies[0]!, updatedAt: "2026-12-30T01:26:00Z" },
      response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
    });

    await waitUntil(() => !store.isQueueBusy(), "R32 F2 settled");
    await new Promise((r) => setTimeout(r, 40));

    expect(putCalls).toBe(1);
    expect(
      errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
    ).toHaveLength(1);
    const finalG = qc
      .getQueryData<OpsCanvasSnapshotResponse>(key)
      ?.layout.groups.find((g) => g.id === "grp_r32_f2");
    expect(finalG?.label).toBe("Old");
    expect(finalG?.x).toBe(60);
    expect(finalG?.y).toBe(70);
    expect(finalG?.width).toBe(320);
    expect(finalG?.height).toBe(220);
    expect(finalG?.color).toBe("#EF4444");

    unsub();
    await waitUntil(
      () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
      "R32 F2 evicted",
    );
  });

  it("[R32 F3] viewport tracker keeps remoteOverridden sticky when remote restores sent viewport before delayed ACK", async () => {
    const tok0 = "f300".repeat(16);
    const tok1 = "f311".repeat(16);
    const tok2 = "f322".repeat(16);
    const qc = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const tid = "t_r32_f3_sticky_vp";
    const key = opsCanvasSnapshotQueryKey(tid);
    const store = getOpsCanvasTenantSyncStore(qc, tid);
    const unsub = store.subscribe(() => {});
    const baseSnap = makeR22Base({ emptyGroup: true });
    const t0 = store.beginAuthoritativeSnapshotFetch();
    const norm0 = store.ingestAuthoritativeSnapshot(baseSnap, t0, {
      concurrencyToken: tok0,
    });
    store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
    qc.setQueryData(key, norm0);

    const errors: Array<{ code: string }> = [];
    const sentBodies: OpsCanvasSnapshotResponse["layout"][] = [];
    let putCalls = 0;
    let resolvePut1!: (res: {
      data: OpsCanvasSnapshotResponse["layout"];
      response: Response;
    }) => void;
    const client = {
      api: {
        GET: () =>
          Promise.resolve({
            data: qc.getQueryData<OpsCanvasSnapshotResponse>(key)!,
            response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
          }),
        PUT: (_path: string, opts: { body: unknown }) => {
          putCalls += 1;
          const body = opts.body as OpsCanvasSnapshotResponse["layout"];
          sentBodies.push(body);
          if (putCalls === 1) {
            return new Promise((resolve) => {
              resolvePut1 = resolve;
            });
          }
          return Promise.resolve({
            data: body,
            response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
          });
        },
      },
    } as unknown as Parameters<
      OpsCanvasTenantSyncStore["scheduleLayoutPut"]
    >[0]["client"];

    // A sends x=40, queue B (x=80, base=0)
    store.recordViewport({ x: 40, y: 0, zoom: 1 }, { x: 0, y: 0, zoom: 1 });
    store.scheduleLayoutPut({
      client,
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      onError: (err: { code: string }) => errors.push(err),
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    });
    await waitUntil(() => Boolean(resolvePut1), "R32 F3 PUT A dispatched");

    store.recordViewport({ x: 80, y: 0, zoom: 1 }, { x: 40, y: 0, zoom: 1 });
    store.scheduleLayoutPut({
      client,
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      onError: (err: { code: string }) => errors.push(err),
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    });

    // GET observes remote x=99 (remoteOverridden=true), then remote restores x=40 before A ACKs
    const snap99: OpsCanvasSnapshotResponse = {
      ...norm0,
      layout: { ...norm0.layout, viewport: { x: 99, y: 0, zoom: 1 } },
      revision: "rev-r32-f3-remote-99",
    };
    const t1 = store.beginAuthoritativeSnapshotFetch();
    const norm1 = store.ingestAuthoritativeSnapshot(snap99, t1, {
      concurrencyToken: tok2,
    });
    store.endAuthoritativeSnapshotFetch(t1.fetchEpoch);
    qc.setQueryData(key, norm1);

    const snap40: OpsCanvasSnapshotResponse = {
      ...norm0,
      layout: { ...norm0.layout, viewport: { x: 40, y: 0, zoom: 1 } },
      revision: "rev-r32-f3-restored-40",
    };
    const t2 = store.beginAuthoritativeSnapshotFetch();
    const norm2 = store.ingestAuthoritativeSnapshot(snap40, t2, {
      concurrencyToken: tok1,
    });
    store.endAuthoritativeSnapshotFetch(t2.fetchEpoch);
    qc.setQueryData(key, norm2);

    resolvePut1({
      data: { ...sentBodies[0]!, updatedAt: "2026-12-30T01:27:00Z" },
      response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
    });

    await waitUntil(() => !store.isQueueBusy(), "R32 F3 settled");
    await new Promise((r) => setTimeout(r, 40));

    expect(putCalls).toBe(1);
    expect(
      errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
    ).toHaveLength(1);
    expect(
      qc.getQueryData<OpsCanvasSnapshotResponse>(key)?.layout.viewport?.x,
    ).toBe(40);

    unsub();
    await waitUntil(
      () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
      "R32 F3 evicted",
    );
  });

  it("[R32 F4] remote geometry clear retires pre-clear queued successor with conflict while fresh post-clear move persists cleanly", async () => {
    const tok0 = "f400".repeat(16);
    const tok1 = "f411".repeat(16);
    const tok2 = "f422".repeat(16);
    const tok3 = "f433".repeat(16);
    const qc = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const tid = "t_r32_f4_clear_absent";
    const key = opsCanvasSnapshotQueryKey(tid);
    const store = getOpsCanvasTenantSyncStore(qc, tid);
    const unsub = store.subscribe(() => {});
    const baseSnap = makeR22Base({ emptyGroup: true });
    const t0 = store.beginAuthoritativeSnapshotFetch();
    const norm0 = store.ingestAuthoritativeSnapshot(baseSnap, t0, {
      concurrencyToken: tok0,
    });
    store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
    qc.setQueryData(key, norm0);

    const errors: Array<{ code: string }> = [];
    const sentBodies: Array<
      OpsCanvasSnapshotResponse["layout"] & {
        readonly expectedConcurrencyToken?: string;
      }
    > = [];
    let putCalls = 0;
    let resolvePut1!: (res: {
      data: OpsCanvasSnapshotResponse["layout"];
      response: Response;
    }) => void;
    const client = {
      api: {
        GET: () =>
          Promise.resolve({
            data: qc.getQueryData<OpsCanvasSnapshotResponse>(key)!,
            response: new Response(null, { headers: { ETag: `"${tok2}"` } }),
          }),
        PUT: (_path: string, opts: { body: unknown }) => {
          putCalls += 1;
          const body = opts.body as OpsCanvasSnapshotResponse["layout"] & {
            readonly expectedConcurrencyToken?: string;
          };
          sentBodies.push(body);
          if (putCalls === 1) {
            return new Promise((resolve) => {
              resolvePut1 = resolve;
            });
          }
          return Promise.resolve({
            data: { ...body, updatedAt: "2026-12-30T01:28:10Z" },
            response: new Response(null, { headers: { ETag: `"${tok3}"` } }),
          });
        },
      },
    } as unknown as Parameters<
      OpsCanvasTenantSyncStore["scheduleLayoutPut"]
    >[0]["client"];

    // A sends task:t1=900, queue B (950)
    store.recordNodePos("task:t1", 900, 80);
    store.scheduleLayoutPut({
      client,
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      onError: (err: { code: string }) => errors.push(err),
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    });
    await waitUntil(() => Boolean(resolvePut1), "R32 F4 PUT A dispatched");

    store.recordNodePos("task:t1", 950, 80);
    store.scheduleLayoutPut({
      client,
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      onError: (err: { code: string }) => errors.push(err),
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    });

    // GET echoes 900 (B.base=present(900)), then another writer clears saved geometry of task:t1
    const snap900: OpsCanvasSnapshotResponse = {
      ...norm0,
      layout: {
        ...norm0.layout,
        nodes: {
          ...norm0.layout.nodes,
          "task:t1": { height: 144, width: 300, x: 900, y: 80 },
        },
      },
      revision: "rev-r32-f4-echo-900",
    };
    const t1 = store.beginAuthoritativeSnapshotFetch();
    const norm1 = store.ingestAuthoritativeSnapshot(snap900, t1, {
      concurrencyToken: tok1,
    });
    store.endAuthoritativeSnapshotFetch(t1.fetchEpoch);
    qc.setQueryData(key, norm1);

    const nodesWithoutT1 = { ...norm0.layout.nodes };
    delete nodesWithoutT1["task:t1"];
    const snapCleared: OpsCanvasSnapshotResponse = {
      ...norm0,
      layout: { ...norm0.layout, nodes: nodesWithoutT1 },
      revision: "rev-r32-f4-cleared",
    };
    const t2 = store.beginAuthoritativeSnapshotFetch();
    const norm2 = store.ingestAuthoritativeSnapshot(snapCleared, t2, {
      concurrencyToken: tok2,
    });
    store.endAuthoritativeSnapshotFetch(t2.fetchEpoch);
    qc.setQueryData(key, norm2);

    resolvePut1({
      data: { ...sentBodies[0]!, updatedAt: "2026-12-30T01:28:00Z" },
      response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
    });

    await waitUntil(() => !store.isQueueBusy(), "R32 F4 part 1 settled");
    await new Promise((r) => setTimeout(r, 40));

    expect(putCalls).toBe(1);
    expect(
      errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
    ).toHaveLength(1);
    expect(
      qc.getQueryData<OpsCanvasSnapshotResponse>(key)?.layout.nodes["task:t1"],
    ).toBeUndefined();

    // Fresh edit recorded AFTER the clear starts from absent and persists cleanly under tok2
    store.recordNodePos("task:t1", 720, 80);
    store.scheduleLayoutPut({
      client,
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      onError: (err: { code: string }) => errors.push(err),
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    });

    await waitUntil(() => !store.isQueueBusy(), "R32 F4 part 2 settled");
    expect(putCalls).toBe(2);
    expect(sentBodies[1]!.expectedConcurrencyToken).toBe(tok2);
    expect(sentBodies[1]!.nodes["task:t1"]?.x).toBe(720);
    expect(
      errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
    ).toHaveLength(1);
    expect(
      qc.getQueryData<OpsCanvasSnapshotResponse>(key)?.layout.nodes["task:t1"]
        ?.x,
    ).toBe(720);

    unsub();
    await waitUntil(
      () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
      "R32 F4 evicted",
    );
  });

  it("[R32 F5] matching authoritative value for a tracked queued successor advances its baseline across both delayed 200 ACK and 504 replay", async () => {
    const tok0 = "f500".repeat(16);
    const tok1 = "f511".repeat(16);
    const tok2 = "f522".repeat(16);
    const tok3 = "f533".repeat(16);

    for (const outcome of ["ack200", "timeout504"] as const) {
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = `t_r32_f5_${outcome}`;
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const baseSnap = makeR22Base({ emptyGroup: true });
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(baseSnap, t0, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      const errors: Array<{ code: string }> = [];
      const sentBodies: Array<
        OpsCanvasSnapshotResponse["layout"] & {
          readonly expectedConcurrencyToken?: string;
        }
      > = [];
      let putCalls = 0;
      let resolvePut1!: (res: {
        data: OpsCanvasSnapshotResponse["layout"];
        response: Response;
      }) => void;
      let rejectPut1!: (err: unknown) => void;
      const client = {
        api: {
          GET: () =>
            Promise.resolve({
              data: qc.getQueryData<OpsCanvasSnapshotResponse>(key)!,
              response: new Response(null, { headers: { ETag: `"${tok2}"` } }),
            }),
          PUT: (_path: string, opts: { body: unknown }) => {
            putCalls += 1;
            const body = opts.body as OpsCanvasSnapshotResponse["layout"] & {
              readonly expectedConcurrencyToken?: string;
            };
            sentBodies.push(body);
            if (putCalls === 1) {
              return new Promise((resolve, reject) => {
                resolvePut1 = resolve;
                rejectPut1 = reject;
              });
            }
            return Promise.resolve({
              data: { ...body, updatedAt: "2026-12-30T01:29:10Z" },
              response: new Response(null, { headers: { ETag: `"${tok3}"` } }),
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];

      // t1=100 -> A sends 140, queue B (170)
      store.recordNodePos("task:t1", 140, 80);
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });
      await waitUntil(() => Boolean(resolvePut1), `R32 F5 ${outcome} PUT A`);

      store.recordNodePos("task:t1", 170, 80);
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });

      // Remote commits 170 (matches queued B!), authoritative GET accepts 170 while A is in flight
      const snap170: OpsCanvasSnapshotResponse = {
        ...norm0,
        layout: {
          ...norm0.layout,
          nodes: {
            ...norm0.layout.nodes,
            "task:t1": { height: 144, width: 300, x: 170, y: 80 },
          },
        },
        revision: "rev-r32-f5-remote-170",
      };
      const t1 = store.beginAuthoritativeSnapshotFetch();
      const norm1 = store.ingestAuthoritativeSnapshot(snap170, t1, {
        concurrencyToken: tok2,
      });
      store.endAuthoritativeSnapshotFetch(t1.fetchEpoch);
      qc.setQueryData(key, norm1);

      // User moves 170 -> 200 (inherits advanced baseline 170!)
      store.recordNodePos("task:t1", 200, 80);
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });

      if (outcome === "ack200") {
        resolvePut1({
          data: { ...sentBodies[0]!, updatedAt: "2026-12-30T01:29:00Z" },
          response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
        });
      } else {
        rejectPut1({
          code: "GATEWAY_TIMEOUT",
          message: "504 timeout",
          status: 504,
        });
      }

      await waitUntil(() => !store.isQueueBusy(), `R32 F5 ${outcome} settled`);
      expect(
        errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
      ).toHaveLength(0);
      expect(putCalls).toBe(2);
      expect(sentBodies[1]!.expectedConcurrencyToken).toBe(tok2);
      expect(sentBodies[1]!.nodes["task:t1"]?.x).toBe(200);
      expect(
        qc.getQueryData<OpsCanvasSnapshotResponse>(key)?.layout.nodes["task:t1"]
          ?.x,
      ).toBe(200);

      unsub();
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        `R32 F5 ${outcome} evicted`,
      );
    }
  });

  it("[R32 F6] lost-response 504 replay retires an overridden existing-group member removal with conflict", async () => {
    const tok0 = "f600".repeat(16);
    const tok1 = "f611".repeat(16);
    const qc = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const tid = "t_r32_f6_member_504";
    const key = opsCanvasSnapshotQueryKey(tid);
    const store = getOpsCanvasTenantSyncStore(qc, tid);
    const unsub = store.subscribe(() => {});
    const baseSnap = makeR22Base({ emptyGroup: true });
    const t0 = store.beginAuthoritativeSnapshotFetch();
    const norm0 = store.ingestAuthoritativeSnapshot(baseSnap, t0, {
      concurrencyToken: tok0,
    });
    store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
    qc.setQueryData(key, norm0);

    const errors: Array<{ code: string }> = [];
    let putCalls = 0;
    let rejectPut1!: (err: unknown) => void;
    const client = {
      api: {
        GET: () =>
          Promise.resolve({
            data: qc.getQueryData<OpsCanvasSnapshotResponse>(key)!,
            response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
          }),
        PUT: (_path: string, opts: { body: unknown }) => {
          putCalls += 1;
          if (putCalls === 1) {
            return new Promise((_resolve, reject) => {
              rejectPut1 = reject;
            });
          }
          return Promise.resolve({
            data: opts.body as OpsCanvasSnapshotResponse["layout"],
            response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
          });
        },
      },
    } as unknown as Parameters<
      OpsCanvasTenantSyncStore["scheduleLayoutPut"]
    >[0]["client"];

    store.recordOrdinaryGroupMemberChange("grp_zone", "task:t1", "add");
    store.scheduleLayoutPut({
      client,
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      onError: (err: { code: string }) => errors.push(err),
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    });
    await waitUntil(() => Boolean(rejectPut1), "R32 F6 PUT A dispatched");

    store.recordOrdinaryGroupMemberChange("grp_zone", "task:t1", "remove");
    store.scheduleLayoutPut({
      client,
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      onError: (err: { code: string }) => errors.push(err),
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    });

    const withMembers = (
      nodeIds: string[],
      rev: string,
    ): OpsCanvasSnapshotResponse => ({
      ...norm0,
      layout: {
        ...norm0.layout,
        groups: norm0.layout.groups.map((g) =>
          g.id === "grp_zone" ? { ...g, nodeIds } : g,
        ),
      },
      revision: rev,
    });

    const t1 = store.beginAuthoritativeSnapshotFetch();
    const norm1 = store.ingestAuthoritativeSnapshot(
      withMembers(["task:t1"], "rev-r32-f6-echo"),
      t1,
      { concurrencyToken: tok1 },
    );
    store.endAuthoritativeSnapshotFetch(t1.fetchEpoch);
    qc.setQueryData(key, norm1);

    const t2 = store.beginAuthoritativeSnapshotFetch();
    const norm2 = store.ingestAuthoritativeSnapshot(
      withMembers([], "rev-r32-f6-removed"),
      t2,
      { concurrencyToken: tok0 },
    );
    store.endAuthoritativeSnapshotFetch(t2.fetchEpoch);
    qc.setQueryData(key, norm2);

    const t3 = store.beginAuthoritativeSnapshotFetch();
    const norm3 = store.ingestAuthoritativeSnapshot(
      withMembers(["task:t1"], "rev-r32-f6-readded"),
      t3,
      { concurrencyToken: tok1 },
    );
    store.endAuthoritativeSnapshotFetch(t3.fetchEpoch);
    qc.setQueryData(key, norm3);

    rejectPut1({
      code: "GATEWAY_TIMEOUT",
      message: "504 timeout",
      status: 504,
    });

    await waitUntil(() => !store.isQueueBusy(), "R32 F6 settled");
    await new Promise((r) => setTimeout(r, 40));

    expect(putCalls).toBe(1);
    expect(
      errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
    ).toHaveLength(1);
    expect(
      qc
        .getQueryData<OpsCanvasSnapshotResponse>(key)
        ?.layout.groups.find((g) => g.id === "grp_zone")?.nodeIds,
    ).toEqual(["task:t1"]);

    unsub();
    await waitUntil(
      () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
      "R32 F6 evicted",
    );
  });

  it("[R32 F7] 504 replay advances absent fallback viewport baseline when authoritative GET confirms own materialization while rejecting competing remote viewport", async () => {
    const tok0 = "f700".repeat(16);
    const tok1 = "f711".repeat(16);
    const tok2 = "f722".repeat(16);
    const tok3 = "f733".repeat(16);

    for (const hasCompetingRemote of [false, true]) {
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = `t_r32_f7_${String(hasCompetingRemote)}`;
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const baseRaw = makeR22Base({ emptyGroup: true });
      const baseNoVp: OpsCanvasSnapshotResponse = {
        ...baseRaw,
        layout: { ...baseRaw.layout, viewport: undefined },
      };
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(baseNoVp, t0, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      const errors: Array<{ code: string }> = [];
      const sentBodies: Array<
        OpsCanvasSnapshotResponse["layout"] & {
          readonly expectedConcurrencyToken?: string;
        }
      > = [];
      let putCalls = 0;
      let rejectPut1!: (err: unknown) => void;
      const client = {
        api: {
          GET: () =>
            Promise.resolve({
              data: qc.getQueryData<OpsCanvasSnapshotResponse>(key)!,
              response: new Response(null, {
                headers: { ETag: `"${hasCompetingRemote ? tok2 : tok1}"` },
              }),
            }),
          PUT: (_path: string, opts: { body: unknown }) => {
            putCalls += 1;
            const body = opts.body as OpsCanvasSnapshotResponse["layout"] & {
              readonly expectedConcurrencyToken?: string;
            };
            sentBodies.push(body);
            if (putCalls === 1) {
              return new Promise((_resolve, reject) => {
                rejectPut1 = reject;
              });
            }
            return Promise.resolve({
              data: { ...body, updatedAt: "2026-12-30T01:30:10Z" },
              response: new Response(null, {
                headers: {
                  ETag: `"${hasCompetingRemote ? tok2 : tok3}"`,
                },
              }),
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];

      // Node-only PUT A materializes fallback viewport x=0
      store.recordNodePos("task:t1", 160, 80);
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });
      await waitUntil(
        () => Boolean(rejectPut1),
        `R32 F7 ${String(hasCompetingRemote)} PUT A`,
      );

      // Queue pan B (x=40, base=absent)
      store.recordViewport({ x: 40, y: 0, zoom: 1 }, { x: 0, y: 0, zoom: 1 });
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });

      // Visibility GET observes A's committed layout (x=0) or competing remote viewport (x=99)
      const visSnap: OpsCanvasSnapshotResponse = {
        ...norm0,
        layout: {
          ...norm0.layout,
          nodes: {
            ...norm0.layout.nodes,
            "task:t1": { height: 144, width: 300, x: 160, y: 80 },
          },
          viewport: { x: hasCompetingRemote ? 99 : 0, y: 0, zoom: 1 },
        },
        revision: hasCompetingRemote
          ? "rev-r32-f7-remote-99"
          : "rev-r32-f7-own-0",
      };
      const tVis = store.beginAuthoritativeSnapshotFetch();
      const normVis = store.ingestAuthoritativeSnapshot(visSnap, tVis, {
        concurrencyToken: hasCompetingRemote ? tok2 : tok1,
      });
      store.endAuthoritativeSnapshotFetch(tVis.fetchEpoch);
      qc.setQueryData(key, normVis);

      // PUT A fails with lost-response 504
      rejectPut1({
        code: "GATEWAY_TIMEOUT",
        message: "504 timeout",
        status: 504,
      });

      await waitUntil(
        () => !store.isQueueBusy(),
        `R32 F7 ${String(hasCompetingRemote)} settled`,
      );
      await new Promise((r) => setTimeout(r, 40));

      if (!hasCompetingRemote) {
        expect(
          errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
        ).toHaveLength(0);
        expect(putCalls).toBe(2);
        expect(sentBodies[1]!.expectedConcurrencyToken).toBe(tok1);
        expect(sentBodies[1]!.viewport?.x).toBe(40);
        expect(
          qc.getQueryData<OpsCanvasSnapshotResponse>(key)?.layout.viewport?.x,
        ).toBe(40);
      } else {
        expect(
          errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
        ).toHaveLength(1);
        expect(sentBodies.every((b) => b.viewport?.x !== 40)).toBe(true);
        if (sentBodies.length >= 2) {
          expect(sentBodies[1]!.nodes?.["task:t1"]?.x).toBe(160);
          expect(sentBodies[1]!.viewport?.x).toBe(99);
        }
        expect(
          qc.getQueryData<OpsCanvasSnapshotResponse>(key)?.layout.nodes?.[
            "task:t1"
          ]?.x,
        ).toBe(160);
        expect(
          qc.getQueryData<OpsCanvasSnapshotResponse>(key)?.layout.viewport?.x,
        ).toBe(99);
      }

      unsub();
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        `R32 F7 ${String(hasCompetingRemote)} evicted`,
      );
    }
  });

  it("[R32 F8] untracked PUT accepts directional rounded viewport echo (0.254032 -> 0.254) across both delayed 200 ACK and 504 replay", async () => {
    const tok0 = "f800".repeat(16);
    const tok1 = "f811".repeat(16);
    const tok2 = "f822".repeat(16);

    for (const outcome of ["ack200", "timeout504"] as const) {
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = `t_r32_f8_${outcome}`;
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const baseRaw = makeR22Base({ emptyGroup: true });
      const basePrecise: OpsCanvasSnapshotResponse = {
        ...baseRaw,
        layout: {
          ...baseRaw.layout,
          viewport: { x: 0, y: 0, zoom: 0.254032 },
        },
      };
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(basePrecise, t0, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      const errors: Array<{ code: string }> = [];
      const sentBodies: Array<
        OpsCanvasSnapshotResponse["layout"] & {
          readonly expectedConcurrencyToken?: string;
        }
      > = [];
      let putCalls = 0;
      let resolvePut1!: (res: {
        data: OpsCanvasSnapshotResponse["layout"];
        response: Response;
      }) => void;
      let rejectPut1!: (err: unknown) => void;
      const client = {
        api: {
          GET: () =>
            Promise.resolve({
              data: qc.getQueryData<OpsCanvasSnapshotResponse>(key)!,
              response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
            }),
          PUT: (_path: string, opts: { body: unknown }) => {
            putCalls += 1;
            const body = opts.body as OpsCanvasSnapshotResponse["layout"] & {
              readonly expectedConcurrencyToken?: string;
            };
            sentBodies.push(body);
            if (putCalls === 1) {
              return new Promise((resolve, reject) => {
                resolvePut1 = resolve;
                rejectPut1 = reject;
              });
            }
            return Promise.resolve({
              data: { ...body, updatedAt: "2026-12-30T01:31:10Z" },
              response: new Response(null, { headers: { ETag: `"${tok2}"` } }),
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];

      // Node-only PUT A preserves untouched remote zoom 0.254032 on wire (R34 F10),
      // while server/proxy still rounds zoom to 0.254 in GET/ACK responses
      store.recordNodePos("task:t1", 160, 80);
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });
      await waitUntil(() => Boolean(resolvePut1), `R32 F8 ${outcome} PUT A`);
      expect(sentBodies[0]!.viewport?.zoom).toBe(0.254032);

      // Queue zoom B (0.5, base = 0.254032)
      store.recordViewport(
        { x: 0, y: 0, zoom: 0.5 },
        { x: 0, y: 0, zoom: 0.254032 },
      );
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });

      // Visibility GET observes A's rounded 0.254 before settlement
      const snapRounded: OpsCanvasSnapshotResponse = {
        ...norm0,
        layout: {
          ...norm0.layout,
          nodes: {
            ...norm0.layout.nodes,
            "task:t1": { height: 144, width: 300, x: 160, y: 80 },
          },
          viewport: { x: 0, y: 0, zoom: 0.254 },
        },
        revision: "rev-r32-f8-rounded-254",
      };
      const tVis = store.beginAuthoritativeSnapshotFetch();
      const normVis = store.ingestAuthoritativeSnapshot(snapRounded, tVis, {
        concurrencyToken: tok1,
      });
      store.endAuthoritativeSnapshotFetch(tVis.fetchEpoch);
      qc.setQueryData(key, normVis);

      if (outcome === "ack200") {
        resolvePut1({
          data: {
            ...sentBodies[0]!,
            updatedAt: "2026-12-30T01:31:00Z",
            viewport: { x: 0, y: 0, zoom: 0.254 },
          },
          response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
        });
      } else {
        rejectPut1({
          code: "GATEWAY_TIMEOUT",
          message: "504 timeout",
          status: 504,
        });
      }

      await waitUntil(() => !store.isQueueBusy(), `R32 F8 ${outcome} settled`);
      expect(
        errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
      ).toHaveLength(0);
      expect(putCalls).toBe(2);
      expect(sentBodies[1]!.expectedConcurrencyToken).toBe(tok1);
      expect(sentBodies[1]!.viewport?.zoom).toBe(0.5);
      expect(
        qc.getQueryData<OpsCanvasSnapshotResponse>(key)?.layout.viewport?.zoom,
      ).toBe(0.5);

      unsub();
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        `R32 F8 ${outcome} evicted`,
      );
    }
  });

  it("[R33 P2-1] newly created group observed without member (skipping initial echo GET) marks member tracker overridden across inline-nodeIds and explicit-add creation for both 200 ACK and 504 replay", async () => {
    const tok0 = "d100".repeat(16);
    const tokA = "d10a".repeat(16);
    const tok1 = "d111".repeat(16);
    const tok2 = "d122".repeat(16);
    const tok3 = "d133".repeat(16);

    for (const createMode of ["inline-nodeIds", "explicit-add"] as const) {
      for (const outcome of ["ack200", "timeout504"] as const) {
        const qc = new QueryClient({
          defaultOptions: { queries: { gcTime: 60_000, retry: false } },
        });
        const tid = `t_r33_p2_1_${createMode}_${outcome}`;
        const key = opsCanvasSnapshotQueryKey(tid);
        const store = getOpsCanvasTenantSyncStore(qc, tid);
        const unsub = store.subscribe(() => {});
        const baseRaw = makeR22Base({ emptyGroup: true });
        const baseNoNew: OpsCanvasSnapshotResponse = {
          ...baseRaw,
          layout: {
            ...baseRaw.layout,
            groups: [],
          },
        };
        const t0 = store.beginAuthoritativeSnapshotFetch();
        const norm0 = store.ingestAuthoritativeSnapshot(baseNoNew, t0, {
          concurrencyToken: tok0,
        });
        store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
        qc.setQueryData(key, norm0);

        const errors: Array<{ code: string }> = [];
        const sentBodies: Array<
          OpsCanvasSnapshotResponse["layout"] & {
            readonly expectedConcurrencyToken?: string;
          }
        > = [];
        let putCalls = 0;
        let resolvePut1!: (v: unknown) => void;
        let rejectPut1!: (err: unknown) => void;
        const client = {
          api: {
            GET: () =>
              Promise.resolve({
                data: qc.getQueryData<OpsCanvasSnapshotResponse>(key)!,
                response: new Response(null, {
                  headers: { ETag: `"${tok2}"` },
                }),
              }),
            PUT: (_path: string, opts: { body: unknown }) => {
              putCalls += 1;
              const body = opts.body as OpsCanvasSnapshotResponse["layout"] & {
                readonly expectedConcurrencyToken?: string;
              };
              sentBodies.push(body);
              if (putCalls === 1) {
                return new Promise((resolve, reject) => {
                  resolvePut1 = resolve;
                  rejectPut1 = reject;
                });
              }
              return Promise.resolve({
                data: { ...body, updatedAt: "2026-12-30T02:10:00Z" },
                response: new Response(null, {
                  headers: { ETag: `"${tok3}"` },
                }),
              });
            },
          },
        } as unknown as Parameters<
          OpsCanvasTenantSyncStore["scheduleLayoutPut"]
        >[0]["client"];

        const baseGroup = {
          color: "#3B82F6",
          height: 180,
          id: "grp_new",
          label: "New Group",
          nodeIds: createMode === "inline-nodeIds" ? ["task:t1"] : [],
          width: 280,
          x: 10,
          y: 20,
        };
        store.recordGroupCreate(baseGroup);
        if (createMode === "explicit-add") {
          store.recordOrdinaryGroupMemberChange("grp_new", "task:t1", "add");
        }
        store.scheduleLayoutPut({
          client,
          fallbackLens: "topology",
          fallbackViewport: { x: 0, y: 0, zoom: 1 },
          onError: (err: { code: string }) => errors.push(err),
          queryClient: qc,
          stageSize: { height: 800, width: 1200 },
        });
        await waitUntil(
          () => Boolean(resolvePut1),
          `R33 P2-1 ${createMode} ${outcome} PUT A`,
        );

        // Queue removal B of task:t1 while PUT A is in flight
        store.recordOrdinaryGroupMemberChange("grp_new", "task:t1", "remove");
        store.scheduleLayoutPut({
          client,
          fallbackLens: "topology",
          fallbackViewport: { x: 0, y: 0, zoom: 1 },
          onError: (err: { code: string }) => errors.push(err),
          queryClient: qc,
          stageSize: { height: 800, width: 1200 },
        });

        // First visibility GET skips initial echo and sees grp_new already with nodeIds: []
        const snapGet1: OpsCanvasSnapshotResponse = {
          ...norm0,
          layout: {
            ...norm0.layout,
            groups: [{ ...baseGroup, nodeIds: [] }],
          },
          revision: "rev-r33-p2-1-get1",
        };
        const t1 = store.beginAuthoritativeSnapshotFetch();
        const norm1 = store.ingestAuthoritativeSnapshot(snapGet1, t1, {
          concurrencyToken: tok1,
        });
        store.endAuthoritativeSnapshotFetch(t1.fetchEpoch);
        qc.setQueryData(key, norm1);

        // Second visibility GET sees remote re-add task:t1 + color change
        const snapGet2: OpsCanvasSnapshotResponse = {
          ...norm0,
          layout: {
            ...norm0.layout,
            groups: [{ ...baseGroup, color: "#EF4444", nodeIds: ["task:t1"] }],
          },
          revision: "rev-r33-p2-1-get2",
        };
        const t2 = store.beginAuthoritativeSnapshotFetch();
        const norm2 = store.ingestAuthoritativeSnapshot(snapGet2, t2, {
          concurrencyToken: tok2,
        });
        store.endAuthoritativeSnapshotFetch(t2.fetchEpoch);
        qc.setQueryData(key, norm2);

        if (outcome === "ack200") {
          resolvePut1({
            data: { ...sentBodies[0]!, updatedAt: "2026-12-30T02:09:50Z" },
            response: new Response(null, { headers: { ETag: `"${tokA}"` } }),
          });
        } else {
          rejectPut1({
            code: "GATEWAY_TIMEOUT",
            message: "504 timeout",
            status: 504,
          });
        }

        await waitUntil(
          () => !store.isQueueBusy(),
          `R33 P2-1 ${createMode} ${outcome} settled`,
        );
        await new Promise((r) => setTimeout(r, 40));

        expect(
          errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
        ).toHaveLength(1);
        for (const body of sentBodies.slice(1)) {
          const g = body.groups?.find((x) => x.id === "grp_new");
          expect(g?.nodeIds ?? []).toContain("task:t1");
        }
        const finalGroup = qc
          .getQueryData<OpsCanvasSnapshotResponse>(key)
          ?.layout.groups?.find((g) => g.id === "grp_new");
        expect(finalGroup?.nodeIds).toContain("task:t1");
        expect(finalGroup?.color).toBe("#EF4444");

        unsub();
        await waitUntil(
          () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
          `R33 P2-1 ${createMode} ${outcome} evicted`,
        );
      }
    }
  });

  it("[R33 P2-2] authoritative remote clear retires pre-clear present-baseline successor immediately so fresh post-clear drag or pan recorded before PUT settlement commits cleanly", async () => {
    const tok0 = "d200".repeat(16);
    const tok1 = "d211".repeat(16);
    const tok2 = "d222".repeat(16);
    const tok3 = "d233".repeat(16);

    for (const outcome of ["ack200", "timeout504"] as const) {
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = `t_r33_p2_2_${outcome}`;
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const baseRaw = makeR22Base({ emptyGroup: true });
      const baseSnap: OpsCanvasSnapshotResponse = {
        ...baseRaw,
        layout: {
          ...baseRaw.layout,
          nodes: {
            ...baseRaw.layout.nodes,
            "task:t1": { height: 144, width: 300, x: 100, y: 100 },
          },
          viewport: { x: 10, y: 10, zoom: 1 },
        },
      };
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(baseSnap, t0, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      const errors: Array<{ code: string }> = [];
      const sentBodies: Array<
        OpsCanvasSnapshotResponse["layout"] & {
          readonly expectedConcurrencyToken?: string;
        }
      > = [];
      let putCalls = 0;
      let resolvePut1!: (v: unknown) => void;
      let rejectPut1!: (err: unknown) => void;
      const client = {
        api: {
          GET: () =>
            Promise.resolve({
              data: qc.getQueryData<OpsCanvasSnapshotResponse>(key)!,
              response: new Response(null, { headers: { ETag: `"${tok2}"` } }),
            }),
          PUT: (_path: string, opts: { body: unknown }) => {
            putCalls += 1;
            const body = opts.body as OpsCanvasSnapshotResponse["layout"] & {
              readonly expectedConcurrencyToken?: string;
            };
            sentBodies.push(body);
            if (putCalls === 1) {
              return new Promise((resolve, reject) => {
                resolvePut1 = resolve;
                rejectPut1 = reject;
              });
            }
            return Promise.resolve({
              data: { ...body, updatedAt: "2026-12-30T02:11:00Z" },
              response: new Response(null, { headers: { ETag: `"${tok3}"` } }),
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];

      // PUT A drags task:t1 -> 900 and pans viewport -> 200
      store.recordNodePos("task:t1", 900, 100);
      store.recordViewport(
        { x: 200, y: 10, zoom: 1 },
        { x: 10, y: 10, zoom: 1 },
      );
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });
      await waitUntil(() => Boolean(resolvePut1), `R33 P2-2 ${outcome} PUT A`);

      // Queue pre-clear B(950) and viewport B(250)
      store.recordNodePos("task:t1", 950, 100);
      store.recordViewport(
        { x: 250, y: 10, zoom: 1 },
        { x: 200, y: 10, zoom: 1 },
      );
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });

      // GET #1 echoes A(900) and viewport(200)
      const snapEcho: OpsCanvasSnapshotResponse = {
        ...norm0,
        layout: {
          ...norm0.layout,
          nodes: {
            ...norm0.layout.nodes,
            "task:t1": { height: 144, width: 300, x: 900, y: 100 },
          },
          viewport: { x: 200, y: 10, zoom: 1 },
        },
        revision: "rev-r33-p2-2-echo",
      };
      const t1 = store.beginAuthoritativeSnapshotFetch();
      const norm1 = store.ingestAuthoritativeSnapshot(snapEcho, t1, {
        concurrencyToken: tok1,
      });
      store.endAuthoritativeSnapshotFetch(t1.fetchEpoch);
      qc.setQueryData(key, norm1);

      // GET #2 clears saved geometry for task:t1 and viewport while keeping live node
      const nodesWithoutT1 = { ...norm0.layout.nodes };
      delete nodesWithoutT1["task:t1"];
      const snapCleared: OpsCanvasSnapshotResponse = {
        ...norm0,
        layout: {
          ...norm0.layout,
          nodes: nodesWithoutT1,
          viewport: undefined,
        },
        revision: "rev-r33-p2-2-cleared",
      };
      const t2 = store.beginAuthoritativeSnapshotFetch();
      const norm2 = store.ingestAuthoritativeSnapshot(snapCleared, t2, {
        concurrencyToken: tok2,
      });
      store.endAuthoritativeSnapshotFetch(t2.fetchEpoch);
      qc.setQueryData(key, norm2);

      // User records fresh post-clear drag C(720) and pan C(320) BEFORE A settles!
      store.recordNodePos("task:t1", 720, 100);
      store.recordViewport({ x: 320, y: 10, zoom: 1 }, { x: 0, y: 0, zoom: 1 });
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });

      if (outcome === "ack200") {
        resolvePut1({
          data: { ...sentBodies[0]!, updatedAt: "2026-12-30T02:10:50Z" },
          response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
        });
      } else {
        rejectPut1({
          code: "GATEWAY_TIMEOUT",
          message: "504 timeout",
          status: 504,
        });
      }

      await waitUntil(
        () => !store.isQueueBusy(),
        `R33 P2-2 ${outcome} settled`,
      );
      await new Promise((r) => setTimeout(r, 40));

      expect(
        errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
      ).toHaveLength(1);
      expect(putCalls).toBe(2);
      expect(sentBodies[1]!.expectedConcurrencyToken).toBe(tok2);
      expect(sentBodies[1]!.nodes?.["task:t1"]?.x).toBe(720);
      expect(sentBodies[1]!.viewport?.x).toBe(320);
      const finalLayout =
        qc.getQueryData<OpsCanvasSnapshotResponse>(key)?.layout;
      expect(finalLayout?.nodes?.["task:t1"]?.x).toBe(720);
      expect(finalLayout?.viewport?.x).toBe(320);

      unsub();
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        `R33 P2-2 ${outcome} evicted`,
      );
    }
  });

  it("[R33 P2-3] cleared live-zone persisted frame retires pre-clear present-baseline groupPos/groupSize/groupLabel on 504 replay without resurrecting frame while preserving absent-baseline first edits", async () => {
    const tok0 = "d300".repeat(16);
    const tok1 = "d311".repeat(16);
    const tok2 = "d322".repeat(16);
    const tok3 = "d333".repeat(16);

    for (const mode of [
      "tracked-504",
      "untracked-504",
      "absent-first-edit",
    ] as const) {
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = `t_r33_p2_3_${mode}`;
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const baseRaw = makeR22Base({ emptyGroup: true });
      const now = "2026-12-30T02:12:00Z";
      const liveZone = {
        color: "#2563EB",
        createdAt: now,
        memberAgentIds: ["a1"],
        memberRoomIds: ["r1"],
        mountedSlotCount: 2,
        paused: false,
        sharedWikiRefs: [],
        title: "Alpha Zone",
        updatedAt: now,
        zoneId: "pzone_alpha",
      };
      const savedZoneFrame = {
        height: 400,
        id: "pzone_alpha",
        label: "Alpha Zone",
        nodeIds: [] as string[],
        width: 720,
        x: 40,
        y: 60,
      };
      const baseSnap: OpsCanvasSnapshotResponse = {
        ...baseRaw,
        layout: {
          ...baseRaw.layout,
          groups: mode === "absent-first-edit" ? [] : [savedZoneFrame],
        },
        zones: [liveZone],
      };
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(baseSnap, t0, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      const errors: Array<{ code: string }> = [];
      const sentBodies: Array<
        OpsCanvasSnapshotResponse["layout"] & {
          readonly expectedConcurrencyToken?: string;
        }
      > = [];
      let putCalls = 0;
      let rejectPut1!: (err: unknown) => void;
      const client = {
        api: {
          GET: () =>
            Promise.resolve({
              data: qc.getQueryData<OpsCanvasSnapshotResponse>(key)!,
              response: new Response(null, { headers: { ETag: `"${tok2}"` } }),
            }),
          PUT: (_path: string, opts: { body: unknown }) => {
            putCalls += 1;
            const body = opts.body as OpsCanvasSnapshotResponse["layout"] & {
              readonly expectedConcurrencyToken?: string;
            };
            sentBodies.push(body);
            if (putCalls === 1) {
              return new Promise((_resolve, reject) => {
                rejectPut1 = reject;
              });
            }
            return Promise.resolve({
              data: { ...body, updatedAt: "2026-12-30T02:12:00Z" },
              response: new Response(null, { headers: { ETag: `"${tok3}"` } }),
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];

      if (mode === "tracked-504") {
        store.recordGroupSize("pzone_alpha", 800, 400);
        store.recordGroupPos("pzone_alpha", 80, 60);
        store.recordGroupLabel("pzone_alpha", "Alpha A");
      } else {
        store.recordNodePos("task:t1", 160, 80);
      }
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });
      await waitUntil(() => Boolean(rejectPut1), `R33 P2-3 ${mode} PUT A`);

      // Queue B's zone frame edits (including axes not touched by A: height & y)
      store.recordGroupSize("pzone_alpha", 850, 480);
      store.recordGroupPos("pzone_alpha", 120, 90);
      store.recordGroupLabel("pzone_alpha", "Alpha B");
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });

      if (mode === "tracked-504") {
        const snapEcho: OpsCanvasSnapshotResponse = {
          ...norm0,
          layout: {
            ...norm0.layout,
            groups: [
              {
                ...savedZoneFrame,
                label: "Alpha A",
                width: 800,
                x: 80,
              },
            ],
          },
          revision: "rev-r33-p2-3-echo",
        };
        const t1 = store.beginAuthoritativeSnapshotFetch();
        const norm1 = store.ingestAuthoritativeSnapshot(snapEcho, t1, {
          concurrencyToken: tok1,
        });
        store.endAuthoritativeSnapshotFetch(t1.fetchEpoch);
        qc.setQueryData(key, norm1);
      }

      // Authoritative GET keeps live zone pzone_alpha while removing its layout.groups entry
      const snapCleared: OpsCanvasSnapshotResponse = {
        ...norm0,
        layout: {
          ...norm0.layout,
          groups: [],
          nodes:
            mode === "tracked-504"
              ? norm0.layout.nodes
              : {
                  ...norm0.layout.nodes,
                  "task:t1": { height: 144, width: 300, x: 160, y: 80 },
                },
        },
        revision: "rev-r33-p2-3-cleared",
        zones: [liveZone],
      };
      const t2 = store.beginAuthoritativeSnapshotFetch();
      const norm2 = store.ingestAuthoritativeSnapshot(snapCleared, t2, {
        concurrencyToken: tok2,
      });
      store.endAuthoritativeSnapshotFetch(t2.fetchEpoch);
      qc.setQueryData(key, norm2);

      rejectPut1({
        code: "GATEWAY_TIMEOUT",
        message: "504 timeout",
        status: 504,
      });

      await waitUntil(() => !store.isQueueBusy(), `R33 P2-3 ${mode} settled`);
      await new Promise((r) => setTimeout(r, 40));

      if (mode === "absent-first-edit") {
        expect(
          errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
        ).toHaveLength(0);
        expect(putCalls).toBe(2);
        const committedZone = qc
          .getQueryData<OpsCanvasSnapshotResponse>(key)
          ?.layout.groups?.find((g) => g.id === "pzone_alpha");
        expect(committedZone?.width).toBe(850);
        expect(committedZone?.x).toBe(120);
        expect(committedZone?.label).toBe("Alpha B");
      } else if (mode === "tracked-504") {
        expect(
          errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
        ).toHaveLength(1);
        expect(putCalls).toBe(1);
        expect(
          qc
            .getQueryData<OpsCanvasSnapshotResponse>(key)
            ?.layout.groups?.some((g) => g.id === "pzone_alpha"),
        ).toBe(false);
      } else {
        expect(
          errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
        ).toHaveLength(1);
        for (const body of sentBodies.slice(1)) {
          const z = body.groups?.find((g) => g.id === "pzone_alpha");
          if (z) {
            expect(z.width).not.toBe(850);
            expect(z.height).not.toBe(480);
            expect(z.x).not.toBe(120);
            expect(z.y).not.toBe(90);
            expect(z.label).not.toBe("Alpha B");
          }
        }
        const finalZ = qc
          .getQueryData<OpsCanvasSnapshotResponse>(key)
          ?.layout.groups?.find((g) => g.id === "pzone_alpha");
        if (finalZ) {
          expect(finalZ.width).not.toBe(850);
          expect(finalZ.height).not.toBe(480);
          expect(finalZ.x).not.toBe(120);
          expect(finalZ.y).not.toBe(90);
          expect(finalZ.label).not.toBe("Alpha B");
        }
      }

      unsub();
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        `R33 P2-3 ${mode} evicted`,
      );
    }
  });

  it("[R33 P2-4] deferred resync GET after uncertain 504 advances reverse member baseline when group geometry matches own PUT while rejecting competing remote group edits", async () => {
    const tok0 = "d400".repeat(16);
    const tok1 = "d411".repeat(16);
    const tok2 = "d422".repeat(16);
    const tok3 = "d433".repeat(16);

    for (const hasCompetingRemoteGroupChange of [false, true]) {
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = `t_r33_p2_4_${String(hasCompetingRemoteGroupChange)}`;
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const baseRaw = makeR22Base({ emptyGroup: true });
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(baseRaw, t0, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      const errors: Array<{ code: string }> = [];
      const sentBodies: Array<
        OpsCanvasSnapshotResponse["layout"] & {
          readonly expectedConcurrencyToken?: string;
        }
      > = [];
      let putCalls = 0;
      let getCalls = 0;
      let rejectPut1!: (err: unknown) => void;
      const baseGrp = norm0.layout.groups[0]!;
      const client = {
        api: {
          GET: () => {
            getCalls += 1;
            const resyncSnap: OpsCanvasSnapshotResponse = {
              ...norm0,
              layout: {
                ...norm0.layout,
                groups: [
                  {
                    ...baseGrp,
                    color: hasCompetingRemoteGroupChange
                      ? "#EF4444"
                      : baseGrp.color,
                    nodeIds: ["task:t1"],
                  },
                ],
              },
              revision: hasCompetingRemoteGroupChange
                ? "rev-r33-p2-4-competing"
                : "rev-r33-p2-4-own",
            };
            return Promise.resolve({
              data: resyncSnap,
              response: new Response(null, {
                headers: {
                  ETag: `"${hasCompetingRemoteGroupChange ? tok2 : tok1}"`,
                },
              }),
            });
          },
          PUT: (_path: string, opts: { body: unknown }) => {
            putCalls += 1;
            const body = opts.body as OpsCanvasSnapshotResponse["layout"] & {
              readonly expectedConcurrencyToken?: string;
            };
            sentBodies.push(body);
            if (putCalls === 1) {
              return new Promise((_resolve, reject) => {
                rejectPut1 = reject;
              });
            }
            return Promise.resolve({
              data: { ...body, updatedAt: "2026-12-30T02:13:00Z" },
              response: new Response(null, { headers: { ETag: `"${tok3}"` } }),
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];

      // PUT A adds task:t1 to existing empty group grp_zone
      store.recordOrdinaryGroupMemberChange(baseGrp.id, "task:t1", "add");
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });
      await waitUntil(
        () => Boolean(rejectPut1),
        `R33 P2-4 ${String(hasCompetingRemoteGroupChange)} PUT A`,
      );

      // Queue reverse removal B (basePresent=false) while busy SSE defers GET
      store.recordOrdinaryGroupMemberChange(baseGrp.id, "task:t1", "remove");
      store.markPendingResync();
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });

      // PUT A fails 504 with NO GET during PUT A; deferred resync GET runs next
      rejectPut1({
        code: "GATEWAY_TIMEOUT",
        message: "504 timeout",
        status: 504,
      });

      await waitUntil(
        () => !store.isQueueBusy(),
        `R33 P2-4 ${String(hasCompetingRemoteGroupChange)} settled`,
      );
      await new Promise((r) => setTimeout(r, 40));

      expect(getCalls).toBeGreaterThanOrEqual(1);
      if (!hasCompetingRemoteGroupChange) {
        expect(
          errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
        ).toHaveLength(0);
        expect(putCalls).toBe(2);
        expect(sentBodies[1]!.expectedConcurrencyToken).toBe(tok1);
        const sentGrp = sentBodies[1]!.groups?.find((g) => g.id === baseGrp.id);
        expect(sentGrp?.nodeIds ?? []).not.toContain("task:t1");
        const finalGrp = qc
          .getQueryData<OpsCanvasSnapshotResponse>(key)
          ?.layout.groups?.find((g) => g.id === baseGrp.id);
        expect(finalGrp?.nodeIds ?? []).not.toContain("task:t1");
      } else {
        expect(
          errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
        ).toHaveLength(1);
        for (const body of sentBodies.slice(1)) {
          const sentGrp = body.groups?.find((g) => g.id === baseGrp.id);
          expect(sentGrp?.nodeIds ?? []).toContain("task:t1");
        }
        const finalGrp = qc
          .getQueryData<OpsCanvasSnapshotResponse>(key)
          ?.layout.groups?.find((g) => g.id === baseGrp.id);
        expect(finalGrp?.nodeIds ?? []).toContain("task:t1");
        expect(finalGrp?.color).toBe("#EF4444");
      }

      unsub();
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        `R33 P2-4 ${String(hasCompetingRemoteGroupChange)} evicted`,
      );
    }
  });

  it("[R33 P2-5] deferred SSE resync GET and forced-rebase GET after uncertain 504 advance fallback and rounded viewport baselines single-shot while rejecting competing remote viewports and evicting cleanly", async () => {
    const tok0 = "d500".repeat(16);
    const tok1 = "d511".repeat(16);
    const tok2 = "d522".repeat(16);
    const tok3 = "d533".repeat(16);

    const scenarios = [
      "deferred-fallback-own",
      "deferred-rounded-own",
      "force-rebase-fallback-own",
      "force-rebase-rounded-own",
      "deferred-fallback-competing",
      "pure-504-no-confirm-then-remote",
    ] as const;

    for (const scenario of scenarios) {
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = `t_r33_p2_5_${scenario}`;
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const isRounded =
        scenario === "deferred-rounded-own" ||
        scenario === "force-rebase-rounded-own";
      const isForceRebase =
        scenario === "force-rebase-fallback-own" ||
        scenario === "force-rebase-rounded-own";
      const isCompeting = scenario === "deferred-fallback-competing";
      const isPureNoConfirm = scenario === "pure-504-no-confirm-then-remote";

      const baseRaw = makeR22Base({ emptyGroup: true });
      const baseSnap: OpsCanvasSnapshotResponse = {
        ...baseRaw,
        layout: {
          ...baseRaw.layout,
          viewport: isRounded ? { x: 0, y: 0, zoom: 0.254032 } : undefined,
        },
      };
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(baseSnap, t0, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      const errors: Array<{ code: string }> = [];
      const sentBodies: Array<
        OpsCanvasSnapshotResponse["layout"] & {
          readonly expectedConcurrencyToken?: string;
        }
      > = [];
      let putCalls = 0;
      let getCalls = 0;
      let rejectPut1!: (err: unknown) => void;
      const client = {
        api: {
          GET: () => {
            getCalls += 1;
            const vp = isPureNoConfirm
              ? getCalls === 1
                ? undefined
                : { x: 0, y: 0, zoom: 1 }
              : isCompeting
                ? { x: 99, y: 0, zoom: 1 }
                : isRounded
                  ? { x: 0, y: 0, zoom: 0.254 }
                  : { x: 0, y: 0, zoom: 1 };
            const resyncSnap: OpsCanvasSnapshotResponse = {
              ...norm0,
              layout: {
                ...norm0.layout,
                nodes: {
                  ...norm0.layout.nodes,
                  "task:t1": { height: 144, width: 300, x: 160, y: 80 },
                },
                viewport: vp,
              },
              revision: `rev-r33-p2-5-${scenario}-${String(getCalls)}`,
            };
            const responseTok = isPureNoConfirm
              ? getCalls === 1
                ? tok1
                : tok2
              : isCompeting
                ? tok2
                : tok1;
            return Promise.resolve({
              data: resyncSnap,
              response: new Response(null, {
                headers: {
                  ETag: `"${responseTok}"`,
                },
              }),
            });
          },
          PUT: (_path: string, opts: { body: unknown }) => {
            putCalls += 1;
            const body = opts.body as OpsCanvasSnapshotResponse["layout"] & {
              readonly expectedConcurrencyToken?: string;
            };
            sentBodies.push(body);
            if (putCalls === 1) {
              return new Promise((_resolve, reject) => {
                rejectPut1 = reject;
              });
            }
            if (isPureNoConfirm && putCalls === 2) {
              // Simulate a 409 on retry because remote wrote viewport x=99
              return Promise.reject(
                Object.assign(new Error("conflict"), {
                  code: "OPS_CANVAS_LAYOUT_CONFLICT",
                  status: 409,
                }),
              );
            }
            return Promise.resolve({
              data: { ...body, updatedAt: "2026-12-30T02:14:00Z" },
              response: new Response(null, { headers: { ETag: `"${tok3}"` } }),
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];

      // PUT A: node move (+ optional grp_tmp creation to arm genuine forceRebase on 504)
      store.recordNodePos("task:t1", 160, 80);
      if (isForceRebase) {
        store.recordGroupCreate({
          height: 160,
          id: "grp_tmp_r33",
          label: "Tmp",
          nodeIds: [],
          width: 240,
          x: 20,
          y: 20,
        });
      }
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });
      await waitUntil(() => Boolean(rejectPut1), `R33 P2-5 ${scenario} PUT A`);

      // Queue pan/zoom B while PUT A is in flight; arm deferred SSE or forceRebase
      if (isForceRebase) {
        store.recordGroupDelete("grp_tmp_r33");
      } else {
        store.markPendingResync();
      }
      if (isRounded) {
        store.recordViewport(
          { x: 0, y: 0, zoom: 0.5 },
          { x: 0, y: 0, zoom: 0.254032 },
        );
      } else {
        store.recordViewport({ x: 40, y: 0, zoom: 1 }, { x: 0, y: 0, zoom: 1 });
      }
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });

      rejectPut1({
        code: "GATEWAY_TIMEOUT",
        message: "504 timeout",
        status: 504,
      });

      await waitUntil(
        () => !store.isQueueBusy(),
        `R33 P2-5 ${scenario} settled`,
      );
      await new Promise((r) => setTimeout(r, 40));

      expect(getCalls).toBeGreaterThanOrEqual(1);
      if (isCompeting) {
        expect(
          errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
        ).toHaveLength(1);
        expect(sentBodies.every((b) => b.viewport?.x !== 40)).toBe(true);
        expect(
          qc.getQueryData<OpsCanvasSnapshotResponse>(key)?.layout.viewport?.x,
        ).toBe(99);
      } else if (isPureNoConfirm) {
        // R34 [N1]: GET #1 (tok1) had absent viewport and consumed the single-
        // shot context without advancing `absent`; GET #2 (distinct tok2) then
        // delivered fallback-matching x=0, proving single-shot consumption by
        // STILL retiring B(x=40) with 1 conflict!
        expect(
          errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
        ).toHaveLength(1);
        expect(
          qc.getQueryData<OpsCanvasSnapshotResponse>(key)?.layout.viewport?.x,
        ).toBe(0);
      } else {
        expect(
          errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
        ).toHaveLength(0);
        expect(putCalls).toBe(2);
        expect(sentBodies[1]!.expectedConcurrencyToken).toBe(tok1);
        if (isRounded) {
          expect(sentBodies[1]!.viewport?.zoom).toBe(0.5);
          expect(
            qc.getQueryData<OpsCanvasSnapshotResponse>(key)?.layout.viewport
              ?.zoom,
          ).toBe(0.5);
        } else {
          expect(sentBodies[1]!.viewport?.x).toBe(40);
          expect(
            qc.getQueryData<OpsCanvasSnapshotResponse>(key)?.layout.viewport?.x,
          ).toBe(40);
        }
      }

      unsub();
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        `R33 P2-5 ${scenario} evicted`,
      );
    }
  });

  it("[R33 P2-6] absent-baseline viewport materialization compares strictly against serialized wire viewport (0.254) so remote precision edit (0.254032) retires queued zoom with conflict across 200 ACK and 504 replay", async () => {
    const tok0 = "d600".repeat(16);
    const tok1 = "d611".repeat(16);
    const tok2 = "d622".repeat(16);
    const tok3 = "d633".repeat(16);

    for (const outcome of ["ack200", "timeout504"] as const) {
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = `t_r33_p2_6_${outcome}`;
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const baseRaw = makeR22Base({ emptyGroup: true });
      const baseNoVp: OpsCanvasSnapshotResponse = {
        ...baseRaw,
        layout: {
          ...baseRaw.layout,
          viewport: undefined,
        },
      };
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(baseNoVp, t0, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      const errors: Array<{ code: string }> = [];
      const sentBodies: Array<
        OpsCanvasSnapshotResponse["layout"] & {
          readonly expectedConcurrencyToken?: string;
        }
      > = [];
      let putCalls = 0;
      let resolvePut1!: (v: unknown) => void;
      let rejectPut1!: (err: unknown) => void;
      const client = {
        api: {
          GET: () =>
            Promise.resolve({
              data: qc.getQueryData<OpsCanvasSnapshotResponse>(key)!,
              response: new Response(null, { headers: { ETag: `"${tok2}"` } }),
            }),
          PUT: (_path: string, opts: { body: unknown }) => {
            putCalls += 1;
            const body = opts.body as OpsCanvasSnapshotResponse["layout"] & {
              readonly expectedConcurrencyToken?: string;
            };
            sentBodies.push(body);
            if (putCalls === 1) {
              return new Promise((resolve, reject) => {
                resolvePut1 = resolve;
                rejectPut1 = reject;
              });
            }
            return Promise.resolve({
              data: { ...body, updatedAt: "2026-12-30T02:15:00Z" },
              response: new Response(null, { headers: { ETag: `"${tok3}"` } }),
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];

      // Node-only PUT A materializes fallback zoom 0.254032 -> serialized wire 0.254
      store.recordNodePos("task:t1", 160, 80);
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 0.254032 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });
      await waitUntil(() => Boolean(resolvePut1), `R33 P2-6 ${outcome} PUT A`);
      expect(sentBodies[0]!.viewport?.zoom).toBe(0.254);

      // Queue zoom B (0.5, base=absent)
      store.recordViewport(
        { x: 0, y: 0, zoom: 0.5 },
        { x: 0, y: 0, zoom: 0.254032 },
      );
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 0.254032 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });

      // GET #1 confirms PUT A's serialized wire viewport 0.254
      const snapWire: OpsCanvasSnapshotResponse = {
        ...norm0,
        layout: {
          ...norm0.layout,
          nodes: {
            ...norm0.layout.nodes,
            "task:t1": { height: 144, width: 300, x: 160, y: 80 },
          },
          viewport: { x: 0, y: 0, zoom: 0.254 },
        },
        revision: "rev-r33-p2-6-wire-0254",
      };
      const t1 = store.beginAuthoritativeSnapshotFetch();
      const norm1 = store.ingestAuthoritativeSnapshot(snapWire, t1, {
        concurrencyToken: tok1,
      });
      store.endAuthoritativeSnapshotFetch(t1.fetchEpoch);
      qc.setQueryData(key, norm1);

      // GET #2 observes remote precision edit setting 0.254032 (new token)
      const snapRemotePrecision: OpsCanvasSnapshotResponse = {
        ...norm0,
        layout: {
          ...norm0.layout,
          nodes: {
            ...norm0.layout.nodes,
            "task:t1": { height: 144, width: 300, x: 160, y: 80 },
          },
          viewport: { x: 0, y: 0, zoom: 0.254032 },
        },
        revision: "rev-r33-p2-6-remote-0254032",
      };
      const t2 = store.beginAuthoritativeSnapshotFetch();
      const norm2 = store.ingestAuthoritativeSnapshot(snapRemotePrecision, t2, {
        concurrencyToken: tok2,
      });
      store.endAuthoritativeSnapshotFetch(t2.fetchEpoch);
      qc.setQueryData(key, norm2);

      if (outcome === "ack200") {
        resolvePut1({
          data: { ...sentBodies[0]!, updatedAt: "2026-12-30T02:14:50Z" },
          response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
        });
      } else {
        rejectPut1({
          code: "GATEWAY_TIMEOUT",
          message: "504 timeout",
          status: 504,
        });
      }

      await waitUntil(
        () => !store.isQueueBusy(),
        `R33 P2-6 ${outcome} settled`,
      );
      await new Promise((r) => setTimeout(r, 40));

      expect(
        errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
      ).toHaveLength(1);
      if (outcome === "timeout504") {
        // R34 [F10]: Already-confirmed nodePos delta is retired on 504 replay,
        // so 0 redundant follow-up PUTs run over remote 0.254032!
        expect(putCalls).toBe(1);
      }
      expect(sentBodies.every((b) => b.viewport?.zoom !== 0.5)).toBe(true);
      expect(
        qc.getQueryData<OpsCanvasSnapshotResponse>(key)?.layout.viewport?.zoom,
      ).toBe(0.254032);

      unsub();
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        `R33 P2-6 ${outcome} evicted`,
      );
    }
  });

  it("[R34 F1] synchronous dispatch seal prevents unconditional PUT when strong ETag capability arrives during resync or dispatch turn", async () => {
    const tok1 = "e111".repeat(16);
    const tok2 = "e122".repeat(16);
    const qc = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const tid = "t_r34_f1_sync_seal";
    const key = opsCanvasSnapshotQueryKey(tid);
    const store = getOpsCanvasTenantSyncStore(qc, tid);
    const unsub = store.subscribe(() => {});
    const baseRaw = makeR22Base({ emptyGroup: true });
    // Hydrate with legacy tokenless provenance (no ETag observed yet)
    const t0 = store.beginAuthoritativeSnapshotFetch();
    const norm0 = store.ingestAuthoritativeSnapshot(baseRaw, t0, {
      concurrencyToken: null,
      etagState: { kind: "absent" },
    });
    store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
    qc.setQueryData(key, norm0);

    const errors: Array<{ code: string }> = [];
    const sentBodies: Array<
      OpsCanvasSnapshotResponse["layout"] & {
        readonly expectedConcurrencyToken?: string;
      }
    > = [];
    let getCalls = 0;
    let resolveResyncGet!: (v: unknown) => void;
    const client = {
      api: {
        GET: () => {
          getCalls += 1;
          if (getCalls === 1) {
            // First resync GET resolves without ETag (still legacy tokenless),
            // then right before returning, a concurrent public PUT observes the
            // first strong ETag (`recordObservedStrongTokenCapability()`).
            return new Promise((resolve) => {
              resolveResyncGet = resolve;
            });
          }
          // Guarded refresh GET returns strong ETag tok1
          return Promise.resolve({
            data: { ...norm0, revision: "rev-r34-f1-guarded-strong" },
            response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
          });
        },
        PUT: (_path: string, opts: { body: unknown }) => {
          const body = opts.body as OpsCanvasSnapshotResponse["layout"] & {
            readonly expectedConcurrencyToken?: string;
          };
          sentBodies.push(body);
          return Promise.resolve({
            data: { ...body, updatedAt: "2026-12-30T02:45:00Z" },
            response: new Response(null, { headers: { ETag: `"${tok2}"` } }),
          });
        },
      },
    } as unknown as Parameters<
      OpsCanvasTenantSyncStore["scheduleLayoutPut"]
    >[0]["client"];

    // Arm resync + queue node move under legacy tokenless provenance
    store.markPendingResync();
    store.recordNodePos("task:t1", 180, 90);
    store.scheduleLayoutPut({
      client,
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      onError: (err: { code: string }) => errors.push(err),
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    });
    await waitUntil(() => Boolean(resolveResyncGet), "R34 F1 GET 1 started");

    // Public PUT observes first strong ETag right as GET 1 resolves tokenless
    resolveResyncGet({
      data: { ...norm0, revision: "rev-r34-f1-tokenless" },
      response: new Response(null),
    });
    store.recordObservedStrongTokenCapability();

    await waitUntil(() => !store.isQueueBusy(), "R34 F1 settled");
    await new Promise((r) => setTimeout(r, 30));

    expect(errors).toHaveLength(0);
    expect(getCalls).toBe(2);
    expect(sentBodies).toHaveLength(1);
    // Zero unconditional PUTs emitted; guarded GET fetched tok1 first!
    expect(sentBodies[0]!.expectedConcurrencyToken).toBe(tok1);
    expect(sentBodies[0]!.nodes["task:t1"]?.x).toBe(180);

    unsub();
    await waitUntil(
      () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
      "R34 F1 evicted",
    );
  });

  it("[R34 F2] authoritative remote clear retires untracked present-baseline axes immediately so fresh post-clear 2D drag and live-zone edits commit cleanly across 200 ACK and 504 replay", async () => {
    const tok0 = "e200".repeat(16);
    const tok1 = "e211".repeat(16);
    const tok2 = "e222".repeat(16);
    const tok3 = "e233".repeat(16);

    for (const outcome of ["ack200", "timeout504"] as const) {
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = `t_r34_f2_${outcome}`;
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const now = "2026-12-30T02:46:00Z";
      const liveZone = {
        color: "#2563EB",
        createdAt: now,
        memberAgentIds: ["a1"],
        memberRoomIds: ["r1"],
        mountedSlotCount: 2,
        paused: false,
        sharedWikiRefs: [],
        title: "Alpha Zone",
        updatedAt: now,
        zoneId: "pzone_alpha",
      };
      const savedZoneFrame = {
        height: 400,
        id: "pzone_alpha",
        label: "Alpha Zone",
        nodeIds: [] as string[],
        width: 720,
        x: 40,
        y: 60,
      };
      const baseRaw = makeR22Base({ emptyGroup: true });
      const baseSnap: OpsCanvasSnapshotResponse = {
        ...baseRaw,
        layout: {
          ...baseRaw.layout,
          groups: [savedZoneFrame],
          nodes: {
            ...baseRaw.layout.nodes,
            "task:t1": { height: 144, width: 300, x: 100, y: 100 },
          },
        },
        zones: [liveZone],
      };
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(baseSnap, t0, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      const errors: Array<{ code: string }> = [];
      const sentBodies: Array<
        OpsCanvasSnapshotResponse["layout"] & {
          readonly expectedConcurrencyToken?: string;
        }
      > = [];
      let putCalls = 0;
      let resolvePut1!: (v: unknown) => void;
      let rejectPut1!: (err: unknown) => void;
      const client = {
        api: {
          GET: () =>
            Promise.resolve({
              data: qc.getQueryData<OpsCanvasSnapshotResponse>(key)!,
              response: new Response(null, { headers: { ETag: `"${tok2}"` } }),
            }),
          PUT: (_path: string, opts: { body: unknown }) => {
            putCalls += 1;
            const body = opts.body as OpsCanvasSnapshotResponse["layout"] & {
              readonly expectedConcurrencyToken?: string;
            };
            sentBodies.push(body);
            if (putCalls === 1) {
              return new Promise((resolve, reject) => {
                resolvePut1 = resolve;
                rejectPut1 = reject;
              });
            }
            return Promise.resolve({
              data: { ...body, updatedAt: "2026-12-30T02:46:10Z" },
              response: new Response(null, { headers: { ETag: `"${tok3}"` } }),
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];

      // PUT A moves ONLY x (900, 100) and zone x (80, 60) -> y and label untracked!
      store.recordNodePos("task:t1", 900, 100);
      store.recordGroupPos("pzone_alpha", 80, 60);
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });
      await waitUntil(() => Boolean(resolvePut1), `R34 F2 ${outcome} PUT A`);

      // Queue B changing BOTH tracked x AND untracked y/label
      store.recordNodePos("task:t1", 950, 150);
      store.recordGroupPos("pzone_alpha", 120, 90);
      store.recordGroupLabel("pzone_alpha", "Alpha B");
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });

      // GET #1 echoes A
      const snapEcho: OpsCanvasSnapshotResponse = {
        ...norm0,
        layout: {
          ...norm0.layout,
          groups: [{ ...savedZoneFrame, x: 80 }],
          nodes: {
            ...norm0.layout.nodes,
            "task:t1": { height: 144, width: 300, x: 900, y: 100 },
          },
        },
        revision: "rev-r34-f2-echo",
      };
      const t1 = store.beginAuthoritativeSnapshotFetch();
      const norm1 = store.ingestAuthoritativeSnapshot(snapEcho, t1, {
        concurrencyToken: tok1,
      });
      store.endAuthoritativeSnapshotFetch(t1.fetchEpoch);
      qc.setQueryData(key, norm1);

      // GET #2 clears saved geometry for task:t1 and pzone_alpha
      const nodesWithoutT1 = { ...norm0.layout.nodes };
      delete nodesWithoutT1["task:t1"];
      const snapCleared: OpsCanvasSnapshotResponse = {
        ...norm0,
        layout: {
          ...norm0.layout,
          groups: [],
          nodes: nodesWithoutT1,
        },
        revision: "rev-r34-f2-cleared",
        zones: [liveZone],
      };
      const t2 = store.beginAuthoritativeSnapshotFetch();
      const norm2 = store.ingestAuthoritativeSnapshot(snapCleared, t2, {
        concurrencyToken: tok2,
      });
      store.endAuthoritativeSnapshotFetch(t2.fetchEpoch);
      qc.setQueryData(key, norm2);

      // Fresh 2D drag C (720, 240) and fresh zone move/label C recorded BEFORE A settles!
      store.recordNodePos("task:t1", 720, 240);
      store.recordGroupPos("pzone_alpha", 200, 180);
      store.recordGroupLabel("pzone_alpha", "Alpha C");
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });

      if (outcome === "ack200") {
        resolvePut1({
          data: { ...sentBodies[0]!, updatedAt: "2026-12-30T02:46:05Z" },
          response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
        });
      } else {
        rejectPut1({
          code: "GATEWAY_TIMEOUT",
          message: "504 timeout",
          status: 504,
        });
      }

      await waitUntil(() => !store.isQueueBusy(), `R34 F2 ${outcome} settled`);
      await new Promise((r) => setTimeout(r, 40));

      expect(
        errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
      ).toHaveLength(1);
      expect(putCalls).toBe(2);
      expect(sentBodies[1]!.expectedConcurrencyToken).toBe(tok2);
      expect(sentBodies[1]!.nodes["task:t1"]?.x).toBe(720);
      expect(sentBodies[1]!.nodes["task:t1"]?.y).toBe(240);
      const sentZ = sentBodies[1]!.groups?.find((g) => g.id === "pzone_alpha");
      expect(sentZ?.x).toBe(200);
      expect(sentZ?.y).toBe(180);
      expect(sentZ?.label).toBe("Alpha C");

      unsub();
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        `R34 F2 ${outcome} evicted`,
      );
    }
  });

  it("[R34 F3] untracked viewport and materialized live-zone frame clears retire pre-clear edits and never resurrect cleared fields on delayed 200 ACK or 504 replay", async () => {
    const tok0 = "e300".repeat(16);
    const tok1 = "e311".repeat(16);
    const tok2 = "e322".repeat(16);
    const tok3 = "e333".repeat(16);

    const modes = [
      "ack200-with-B",
      "ack200-without-B",
      "timeout504-with-B",
      "materialized-zone-ack200",
    ] as const;

    for (const mode of modes) {
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = `t_r34_f3_${mode}`;
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const now = "2026-12-30T02:47:00Z";
      const liveZone = {
        color: "#2563EB",
        createdAt: now,
        memberAgentIds: ["a1"],
        memberRoomIds: ["r1"],
        mountedSlotCount: 2,
        paused: false,
        sharedWikiRefs: [],
        title: "Alpha Zone",
        updatedAt: now,
        zoneId: "pzone_alpha",
      };
      const baseRaw = makeR22Base({ emptyGroup: true });
      const isMaterializedZone = mode === "materialized-zone-ack200";
      const baseSnap: OpsCanvasSnapshotResponse = {
        ...baseRaw,
        layout: {
          ...baseRaw.layout,
          groups: [],
          viewport: isMaterializedZone ? undefined : { x: 10, y: 10, zoom: 1 },
        },
        zones: isMaterializedZone ? [liveZone] : [],
      };
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(baseSnap, t0, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      const errors: Array<{ code: string }> = [];
      const sentBodies: Array<
        OpsCanvasSnapshotResponse["layout"] & {
          readonly expectedConcurrencyToken?: string;
        }
      > = [];
      let putCalls = 0;
      let resolvePut1!: (v: unknown) => void;
      let rejectPut1!: (err: unknown) => void;
      const client = {
        api: {
          GET: () =>
            Promise.resolve({
              data: qc.getQueryData<OpsCanvasSnapshotResponse>(key)!,
              response: new Response(null, { headers: { ETag: `"${tok2}"` } }),
            }),
          PUT: (_path: string, opts: { body: unknown }) => {
            putCalls += 1;
            const body = opts.body as OpsCanvasSnapshotResponse["layout"] & {
              readonly expectedConcurrencyToken?: string;
            };
            sentBodies.push(body);
            if (putCalls === 1) {
              return new Promise((resolve, reject) => {
                resolvePut1 = resolve;
                rejectPut1 = reject;
              });
            }
            return Promise.resolve({
              data: { ...body, updatedAt: "2026-12-30T02:47:10Z" },
              response: new Response(null, { headers: { ETag: `"${tok3}"` } }),
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];

      // Node-only PUT A (NO viewport tracker and NO zone frame tracker)
      store.recordNodePos("task:t1", 160, 80);
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });
      await waitUntil(() => Boolean(resolvePut1), `R34 F3 ${mode} PUT A`);

      if (mode === "ack200-with-B" || mode === "timeout504-with-B") {
        store.recordViewport(
          { x: 250, y: 10, zoom: 1 },
          { x: 10, y: 10, zoom: 1 },
        );
        store.scheduleLayoutPut({
          client,
          fallbackLens: "topology",
          fallbackViewport: { x: 0, y: 0, zoom: 1 },
          onError: (err: { code: string }) => errors.push(err),
          queryClient: qc,
          stageSize: { height: 800, width: 1200 },
        });
      }

      if (isMaterializedZone) {
        // GET #1 echoes A's materialized zone frame + fallback viewport
        const snapEcho: OpsCanvasSnapshotResponse = {
          ...norm0,
          layout: {
            ...norm0.layout,
            groups: sentBodies[0]!.groups ?? [],
            nodes: {
              ...norm0.layout.nodes,
              "task:t1": { height: 144, width: 300, x: 160, y: 80 },
            },
            viewport: { x: 0, y: 0, zoom: 1 },
          },
          revision: "rev-r34-f3-mat-echo",
          zones: [liveZone],
        };
        const t1 = store.beginAuthoritativeSnapshotFetch();
        const norm1 = store.ingestAuthoritativeSnapshot(snapEcho, t1, {
          concurrencyToken: tok1,
        });
        store.endAuthoritativeSnapshotFetch(t1.fetchEpoch);
        qc.setQueryData(key, norm1);
      }

      // Authoritative GET confirms A's node move + clears viewport & zone frame
      const snapCleared: OpsCanvasSnapshotResponse = {
        ...norm0,
        layout: {
          ...norm0.layout,
          groups: [],
          nodes: {
            ...norm0.layout.nodes,
            "task:t1": { height: 144, width: 300, x: 160, y: 80 },
          },
          viewport: undefined,
        },
        revision: "rev-r34-f3-cleared",
        zones: isMaterializedZone ? [liveZone] : [],
      };
      const t2 = store.beginAuthoritativeSnapshotFetch();
      const norm2 = store.ingestAuthoritativeSnapshot(snapCleared, t2, {
        concurrencyToken: tok2,
      });
      store.endAuthoritativeSnapshotFetch(t2.fetchEpoch);
      qc.setQueryData(key, norm2);

      if (mode === "timeout504-with-B") {
        rejectPut1({
          code: "GATEWAY_TIMEOUT",
          message: "504 timeout",
          status: 504,
        });
      } else {
        resolvePut1({
          data: { ...sentBodies[0]!, updatedAt: "2026-12-30T02:47:05Z" },
          response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
        });
      }

      await waitUntil(() => !store.isQueueBusy(), `R34 F3 ${mode} settled`);
      await new Promise((r) => setTimeout(r, 40));

      expect(putCalls).toBe(1);
      const finalLayout =
        qc.getQueryData<OpsCanvasSnapshotResponse>(key)?.layout;
      expect(finalLayout?.viewport).toBeUndefined();
      if (isMaterializedZone) {
        expect(finalLayout?.groups?.some((g) => g.id === "pzone_alpha")).toBe(
          false,
        );
        expect(
          errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
        ).toHaveLength(0);
      } else if (mode === "ack200-without-B") {
        expect(
          errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
        ).toHaveLength(0);
      } else {
        expect(
          errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
        ).toHaveLength(1);
      }

      unsub();
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        `R34 F3 ${mode} evicted`,
      );
    }
  });

  it("[R34 F4] competing writer adding member plus color change observed BEFORE 504 does not advance reverse removal basePresent", async () => {
    const tok0 = "e400".repeat(16);
    const tok2 = "e422".repeat(16);
    const tok3 = "e433".repeat(16);
    const qc = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const tid = "t_r34_f4_pre_timeout_competing";
    const key = opsCanvasSnapshotQueryKey(tid);
    const store = getOpsCanvasTenantSyncStore(qc, tid);
    const unsub = store.subscribe(() => {});
    const baseRaw = makeR22Base({ emptyGroup: true });
    const t0 = store.beginAuthoritativeSnapshotFetch();
    const norm0 = store.ingestAuthoritativeSnapshot(baseRaw, t0, {
      concurrencyToken: tok0,
    });
    store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
    qc.setQueryData(key, norm0);

    const baseGrp = norm0.layout.groups[0]!;
    const errors: Array<{ code: string }> = [];
    const sentBodies: Array<OpsCanvasSnapshotResponse["layout"]> = [];
    let putCalls = 0;
    let rejectPut1!: (err: unknown) => void;
    const client = {
      api: {
        GET: () =>
          Promise.resolve({
            data: qc.getQueryData<OpsCanvasSnapshotResponse>(key)!,
            response: new Response(null, { headers: { ETag: `"${tok2}"` } }),
          }),
        PUT: (_path: string, opts: { body: unknown }) => {
          putCalls += 1;
          const body = opts.body as OpsCanvasSnapshotResponse["layout"];
          sentBodies.push(body);
          if (putCalls === 1) {
            return new Promise((_resolve, reject) => {
              rejectPut1 = reject;
            });
          }
          return Promise.resolve({
            data: { ...body, updatedAt: "2026-12-30T02:48:00Z" },
            response: new Response(null, { headers: { ETag: `"${tok3}"` } }),
          });
        },
      },
    } as unknown as Parameters<
      OpsCanvasTenantSyncStore["scheduleLayoutPut"]
    >[0]["client"];

    // A adds task:t1 to empty blue group; B queues removal (basePresent=false)
    store.recordOrdinaryGroupMemberChange(baseGrp.id, "task:t1", "add");
    store.scheduleLayoutPut({
      client,
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      onError: (err: { code: string }) => errors.push(err),
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    });
    await waitUntil(() => Boolean(rejectPut1), "R34 F4 PUT A");

    store.recordOrdinaryGroupMemberChange(baseGrp.id, "task:t1", "remove");
    store.scheduleLayoutPut({
      client,
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      onError: (err: { code: string }) => errors.push(err),
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    });

    // Competing writer adds task:t1 AND changes color to red BEFORE A times out
    const snapCompeting: OpsCanvasSnapshotResponse = {
      ...norm0,
      layout: {
        ...norm0.layout,
        groups: [{ ...baseGrp, color: "#EF4444", nodeIds: ["task:t1"] }],
      },
      revision: "rev-r34-f4-competing-red",
    };
    const tVis = store.beginAuthoritativeSnapshotFetch();
    const normVis = store.ingestAuthoritativeSnapshot(snapCompeting, tVis, {
      concurrencyToken: tok2,
    });
    store.endAuthoritativeSnapshotFetch(tVis.fetchEpoch);
    qc.setQueryData(key, normVis);

    rejectPut1({
      code: "GATEWAY_TIMEOUT",
      message: "504 timeout",
      status: 504,
    });

    await waitUntil(() => !store.isQueueBusy(), "R34 F4 settled");
    await new Promise((r) => setTimeout(r, 40));

    expect(
      errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
    ).toHaveLength(1);
    expect(putCalls).toBe(1);
    const finalGrp = qc
      .getQueryData<OpsCanvasSnapshotResponse>(key)
      ?.layout.groups?.find((g) => g.id === baseGrp.id);
    expect(finalGrp?.nodeIds).toContain("task:t1");
    expect(finalGrp?.color).toBe("#EF4444");

    unsub();
    await waitUntil(
      () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
      "R34 F4 evicted",
    );
  });

  it("[R34 F5] server-preserved hidden members outside knownNodeIds match expected post-merge group geometry on uncertain 504 confirmation", async () => {
    const tok0 = "e500".repeat(16);
    const tok1 = "e511".repeat(16);
    const tok2 = "e522".repeat(16);
    const qc = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const tid = "t_r34_f5_hidden_member";
    const key = opsCanvasSnapshotQueryKey(tid);
    const store = getOpsCanvasTenantSyncStore(qc, tid);
    const unsub = store.subscribe(() => {});
    const baseRaw = makeR22Base({ emptyGroup: true });
    const baseWithHidden: OpsCanvasSnapshotResponse = {
      ...baseRaw,
      layout: {
        ...baseRaw.layout,
        groups: [
          {
            ...baseRaw.layout.groups[0]!,
            // task:t_hidden is NOT in baseRaw.nodes (hidden member preserved by Go)
            nodeIds: ["task:t_hidden"],
          },
        ],
      },
    };
    const t0 = store.beginAuthoritativeSnapshotFetch();
    const norm0 = store.ingestAuthoritativeSnapshot(baseWithHidden, t0, {
      concurrencyToken: tok0,
    });
    store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
    qc.setQueryData(key, norm0);

    const baseGrp = norm0.layout.groups[0]!;
    const errors: Array<{ code: string }> = [];
    const sentBodies: Array<
      OpsCanvasSnapshotResponse["layout"] & {
        readonly expectedConcurrencyToken?: string;
        readonly knownNodeIds?: string[];
      }
    > = [];
    let putCalls = 0;
    let rejectPut1!: (err: unknown) => void;
    const client = {
      api: {
        GET: () =>
          Promise.resolve({
            data: {
              ...norm0,
              layout: {
                ...norm0.layout,
                groups: [{ ...baseGrp, nodeIds: ["task:t1", "task:t_hidden"] }],
              },
              revision: "rev-r34-f5-committed-with-hidden",
            },
            response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
          }),
        PUT: (_path: string, opts: { body: unknown }) => {
          putCalls += 1;
          const body = opts.body as OpsCanvasSnapshotResponse["layout"] & {
            readonly expectedConcurrencyToken?: string;
            readonly knownNodeIds?: string[];
          };
          sentBodies.push(body);
          if (putCalls === 1) {
            return new Promise((_resolve, reject) => {
              rejectPut1 = reject;
            });
          }
          // Server preserves task:t_hidden (outside knownNodeIds) when committing removal of task:t1
          const committedGroups = (body.groups ?? []).map((g) =>
            g.id === baseGrp.id
              ? {
                  ...g,
                  nodeIds: [...(g.nodeIds ?? []), "task:t_hidden"],
                }
              : g,
          );
          return Promise.resolve({
            data: {
              ...body,
              groups: committedGroups,
              updatedAt: "2026-12-30T02:49:00Z",
            },
            response: new Response(null, { headers: { ETag: `"${tok2}"` } }),
          });
        },
      },
    } as unknown as Parameters<
      OpsCanvasTenantSyncStore["scheduleLayoutPut"]
    >[0]["client"];

    // A adds visible task:t1 (payload omits task:t_hidden because it is not in live nodes[])
    store.recordOrdinaryGroupMemberChange(baseGrp.id, "task:t1", "add");
    store.scheduleLayoutPut({
      client,
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      onError: (err: { code: string }) => errors.push(err),
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    });
    await waitUntil(() => Boolean(rejectPut1), "R34 F5 PUT A");
    expect(sentBodies[0]!.knownNodeIds ?? []).not.toContain("task:t_hidden");

    // Queue removal B of task:t1 (basePresent=false) + defer GET via busy SSE
    store.recordOrdinaryGroupMemberChange(baseGrp.id, "task:t1", "remove");
    store.markPendingResync();
    store.scheduleLayoutPut({
      client,
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      onError: (err: { code: string }) => errors.push(err),
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    });

    rejectPut1({
      code: "GATEWAY_TIMEOUT",
      message: "504 timeout",
      status: 504,
    });

    await waitUntil(() => !store.isQueueBusy(), "R34 F5 settled");
    await new Promise((r) => setTimeout(r, 40));

    expect(
      errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
    ).toHaveLength(0);
    expect(putCalls).toBe(2);
    expect(sentBodies[1]!.expectedConcurrencyToken).toBe(tok1);
    const finalGrp = qc
      .getQueryData<OpsCanvasSnapshotResponse>(key)
      ?.layout.groups?.find((g) => g.id === baseGrp.id);
    expect(finalGrp?.nodeIds ?? []).not.toContain("task:t1");
    expect(finalGrp?.nodeIds ?? []).toContain("task:t_hidden");

    unsub();
    await waitUntil(
      () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
      "R34 F5 evicted",
    );
  });

  it("[R34 F6] held precommit GET e does not consume pendingUncertainPutContext reserved for post-504 forced-rebase GET e+1", async () => {
    const tok0 = "e600".repeat(16);
    const tok1 = "e611".repeat(16);
    const tok2 = "e622".repeat(16);
    const qc = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const tid = "t_r34_f6_precommit_get";
    const key = opsCanvasSnapshotQueryKey(tid);
    const store = getOpsCanvasTenantSyncStore(qc, tid);
    const unsub = store.subscribe(() => {});
    const baseRaw = makeR22Base({ emptyGroup: true });
    const baseNoVp: OpsCanvasSnapshotResponse = {
      ...baseRaw,
      layout: { ...baseRaw.layout, viewport: undefined },
    };
    const t0 = store.beginAuthoritativeSnapshotFetch();
    const norm0 = store.ingestAuthoritativeSnapshot(baseNoVp, t0, {
      concurrencyToken: tok0,
    });
    store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
    qc.setQueryData(key, norm0);

    const errors: Array<{ code: string }> = [];
    const sentBodies: Array<
      OpsCanvasSnapshotResponse["layout"] & {
        readonly expectedConcurrencyToken?: string;
      }
    > = [];
    let putCalls = 0;
    let getCalls = 0;
    let rejectPut1!: (err: unknown) => void;
    let resolveForcedGet!: (v: unknown) => void;
    const client = {
      api: {
        GET: () => {
          getCalls += 1;
          return new Promise((resolve) => {
            resolveForcedGet = resolve;
          });
        },
        PUT: (_path: string, opts: { body: unknown }) => {
          putCalls += 1;
          const body = opts.body as OpsCanvasSnapshotResponse["layout"] & {
            readonly expectedConcurrencyToken?: string;
          };
          sentBodies.push(body);
          if (putCalls === 1) {
            return new Promise((_resolve, reject) => {
              rejectPut1 = reject;
            });
          }
          return Promise.resolve({
            data: { ...body, updatedAt: "2026-12-30T02:50:00Z" },
            response: new Response(null, { headers: { ETag: `"${tok2}"` } }),
          });
        },
      },
    } as unknown as Parameters<
      OpsCanvasTenantSyncStore["scheduleLayoutPut"]
    >[0]["client"];

    // A creates grp_tmp_f6 + materializes absent fallback viewport x=0
    store.recordGroupCreate({
      height: 160,
      id: "grp_tmp_f6",
      label: "Tmp F6",
      nodeIds: [],
      width: 240,
      x: 20,
      y: 20,
    });
    store.scheduleLayoutPut({
      client,
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      onError: (err: { code: string }) => errors.push(err),
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    });
    await waitUntil(() => Boolean(rejectPut1), "R34 F6 PUT A");

    // Start precommit retry GET e BEFORE 504 (captured startMeta.forceRebaseSeq === 0)
    const tPrecommit = store.beginAuthoritativeSnapshotFetch();

    // Queue delete grp_tmp_f6 + pan B (x=40, base=absent)
    store.recordGroupDelete("grp_tmp_f6");
    store.recordViewport({ x: 40, y: 0, zoom: 1 }, { x: 0, y: 0, zoom: 1 });
    store.scheduleLayoutPut({
      client,
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      onError: (err: { code: string }) => errors.push(err),
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    });

    // A commits on server & returns 504 -> arms forced rebase e+1 + saves pendingUncertainPutContext
    rejectPut1({
      code: "GATEWAY_TIMEOUT",
      message: "504 timeout",
      status: 504,
    });
    await waitUntil(() => Boolean(resolveForcedGet), "R34 F6 forced GET e+1");

    // Held precommit GET e settles with stale T0 (no viewport) BEFORE forced GET e+1!
    const normPre = store.ingestAuthoritativeSnapshot(baseNoVp, tPrecommit, {
      concurrencyToken: tok0,
    });
    store.endAuthoritativeSnapshotFetch(tPrecommit.fetchEpoch);
    qc.setQueryData(key, normPre);

    // Now forced GET e+1 settles confirming A's committed viewport x=0 (grp_tmp_f6 absent)
    resolveForcedGet({
      data: {
        ...norm0,
        layout: {
          ...norm0.layout,
          viewport: { x: 0, y: 0, zoom: 1 },
        },
        revision: "rev-r34-f6-forced-confirm",
      },
      response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
    });

    await waitUntil(() => !store.isQueueBusy(), "R34 F6 settled");
    await new Promise((r) => setTimeout(r, 40));

    expect(getCalls).toBe(1);
    expect(
      errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
    ).toHaveLength(0);
    expect(putCalls).toBe(2);
    expect(sentBodies[1]!.expectedConcurrencyToken).toBe(tok1);
    expect(sentBodies[1]!.viewport?.x).toBe(40);
    expect(
      qc.getQueryData<OpsCanvasSnapshotResponse>(key)?.layout.viewport?.x,
    ).toBe(40);

    unsub();
    await waitUntil(
      () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
      "R34 F6 evicted",
    );
  });

  it("[R34 F7] uncertain 504 with surviving queued reverse removal and NO pending SSE forces authoritative GET before redispatching", async () => {
    const tok0 = "e700".repeat(16);
    const tok1 = "e711".repeat(16);
    const tok2 = "e722".repeat(16);
    const qc = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const tid = "t_r34_f7_force_rebase_no_sse";
    const key = opsCanvasSnapshotQueryKey(tid);
    const store = getOpsCanvasTenantSyncStore(qc, tid);
    const unsub = store.subscribe(() => {});
    const baseRaw = makeR22Base({ emptyGroup: true });
    const t0 = store.beginAuthoritativeSnapshotFetch();
    const norm0 = store.ingestAuthoritativeSnapshot(baseRaw, t0, {
      concurrencyToken: tok0,
    });
    store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
    qc.setQueryData(key, norm0);

    const baseGrp = norm0.layout.groups[0]!;
    const errors: Array<{ code: string }> = [];
    const callOrder: string[] = [];
    const sentBodies: Array<
      OpsCanvasSnapshotResponse["layout"] & {
        readonly expectedConcurrencyToken?: string;
      }
    > = [];
    let putCalls = 0;
    let rejectPut1!: (err: unknown) => void;
    const client = {
      api: {
        GET: () => {
          callOrder.push("GET");
          return Promise.resolve({
            data: {
              ...norm0,
              layout: {
                ...norm0.layout,
                groups: [{ ...baseGrp, nodeIds: ["task:t1"] }],
              },
              revision: "rev-r34-f7-confirmed-add",
            },
            response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
          });
        },
        PUT: (_path: string, opts: { body: unknown }) => {
          putCalls += 1;
          callOrder.push(`PUT-${String(putCalls)}`);
          const body = opts.body as OpsCanvasSnapshotResponse["layout"] & {
            readonly expectedConcurrencyToken?: string;
          };
          sentBodies.push(body);
          if (putCalls === 1) {
            return new Promise((_resolve, reject) => {
              rejectPut1 = reject;
            });
          }
          return Promise.resolve({
            data: { ...body, updatedAt: "2026-12-30T02:51:00Z" },
            response: new Response(null, { headers: { ETag: `"${tok2}"` } }),
          });
        },
      },
    } as unknown as Parameters<
      OpsCanvasTenantSyncStore["scheduleLayoutPut"]
    >[0]["client"];

    store.recordOrdinaryGroupMemberChange(baseGrp.id, "task:t1", "add");
    store.scheduleLayoutPut({
      client,
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      onError: (err: { code: string }) => errors.push(err),
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    });
    await waitUntil(() => Boolean(rejectPut1), "R34 F7 PUT A");

    // Queue reverse removal B with ZERO pending SSE!
    store.recordOrdinaryGroupMemberChange(baseGrp.id, "task:t1", "remove");
    store.scheduleLayoutPut({
      client,
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      onError: (err: { code: string }) => errors.push(err),
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    });

    rejectPut1({
      code: "GATEWAY_TIMEOUT",
      message: "504 timeout",
      status: 504,
    });

    await waitUntil(() => !store.isQueueBusy(), "R34 F7 settled");
    await new Promise((r) => setTimeout(r, 40));

    // Forced GET ran strictly BEFORE PUT-2!
    expect(callOrder).toEqual(["PUT-1", "GET", "PUT-2"]);
    expect(
      errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
    ).toHaveLength(0);
    expect(sentBodies[1]!.expectedConcurrencyToken).toBe(tok1);
    const finalGrp = qc
      .getQueryData<OpsCanvasSnapshotResponse>(key)
      ?.layout.groups?.find((g) => g.id === baseGrp.id);
    expect(finalGrp?.nodeIds ?? []).not.toContain("task:t1");

    unsub();
    await waitUntil(
      () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
      "R34 F7 evicted",
    );
  });

  it("[R34 F8] deferred 504 confirmation synchronously advances confirmedServerGroups and confirmedServerNodes for group create+rename and tracked scalar successors while rejecting competing remote writes", async () => {
    const tok0 = "e800".repeat(16);
    const tok1 = "e811".repeat(16);
    const tok2 = "e822".repeat(16);

    for (const mode of [
      "create-rename-own",
      "scalar-own",
      "scalar-competing",
    ] as const) {
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = `t_r34_f8_${mode}`;
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const baseRaw = makeR22Base({ emptyGroup: true });
      const baseSnap: OpsCanvasSnapshotResponse = {
        ...baseRaw,
        layout: {
          ...baseRaw.layout,
          groups: [],
          nodes: {
            ...baseRaw.layout.nodes,
            "task:t1": { height: 144, width: 300, x: 100, y: 100 },
          },
        },
      };
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(baseSnap, t0, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      const createdGrp = {
        color: "#3B82F6",
        height: 180,
        id: "grp_f8_new",
        label: "Old",
        nodeIds: [] as string[],
        width: 280,
        x: 20,
        y: 30,
      };
      const errors: Array<{ code: string }> = [];
      const sentBodies: Array<
        OpsCanvasSnapshotResponse["layout"] & {
          readonly expectedConcurrencyToken?: string;
        }
      > = [];
      let putCalls = 0;
      let rejectPut1!: (err: unknown) => void;
      const client = {
        api: {
          GET: () => {
            const snap: OpsCanvasSnapshotResponse =
              mode === "create-rename-own"
                ? {
                    ...norm0,
                    layout: { ...norm0.layout, groups: [createdGrp] },
                    revision: "rev-r34-f8-create-confirm",
                  }
                : {
                    ...norm0,
                    layout: {
                      ...norm0.layout,
                      nodes: {
                        ...norm0.layout.nodes,
                        "task:t1": {
                          height: 144,
                          width: 300,
                          x: mode === "scalar-own" ? 160 : 220,
                          y: 100,
                        },
                      },
                    },
                    revision: `rev-r34-f8-${mode}`,
                  };
            return Promise.resolve({
              data: snap,
              response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
            });
          },
          PUT: (_path: string, opts: { body: unknown }) => {
            putCalls += 1;
            const body = opts.body as OpsCanvasSnapshotResponse["layout"] & {
              readonly expectedConcurrencyToken?: string;
            };
            sentBodies.push(body);
            if (putCalls === 1) {
              return new Promise((_resolve, reject) => {
                rejectPut1 = reject;
              });
            }
            return Promise.resolve({
              data: { ...body, updatedAt: "2026-12-30T02:52:00Z" },
              response: new Response(null, { headers: { ETag: `"${tok2}"` } }),
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];

      if (mode === "create-rename-own") {
        store.recordGroupCreate(createdGrp);
      } else {
        store.recordNodePos("task:t1", 160, 100);
      }
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });
      await waitUntil(() => Boolean(rejectPut1), `R34 F8 ${mode} PUT A`);

      if (mode === "create-rename-own") {
        store.recordGroupLabel("grp_f8_new", "New");
      } else {
        store.recordNodePos("task:t1", 170, 100);
      }
      store.markPendingResync();
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });

      rejectPut1({
        code: "GATEWAY_TIMEOUT",
        message: "504 timeout",
        status: 504,
      });

      await waitUntil(() => !store.isQueueBusy(), `R34 F8 ${mode} settled`);
      await new Promise((r) => setTimeout(r, 40));

      if (mode === "create-rename-own") {
        expect(
          errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
        ).toHaveLength(0);
        expect(putCalls).toBe(2);
        expect(sentBodies[1]!.expectedConcurrencyToken).toBe(tok1);
        expect(
          sentBodies[1]!.groups?.find((g) => g.id === "grp_f8_new")?.label,
        ).toBe("New");
        expect(
          qc
            .getQueryData<OpsCanvasSnapshotResponse>(key)
            ?.layout.groups?.find((g) => g.id === "grp_f8_new")?.label,
        ).toBe("New");
      } else if (mode === "scalar-own") {
        expect(
          errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
        ).toHaveLength(0);
        expect(putCalls).toBe(2);
        expect(sentBodies[1]!.expectedConcurrencyToken).toBe(tok1);
        expect(sentBodies[1]!.nodes["task:t1"]?.x).toBe(170);
        expect(
          qc.getQueryData<OpsCanvasSnapshotResponse>(key)?.layout.nodes[
            "task:t1"
          ]?.x,
        ).toBe(170);
      } else {
        expect(
          errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
        ).toHaveLength(1);
        expect(putCalls).toBe(1);
        expect(
          qc.getQueryData<OpsCanvasSnapshotResponse>(key)?.layout.nodes[
            "task:t1"
          ]?.x,
        ).toBe(220);
      }

      unsub();
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        `R34 F8 ${mode} evicted`,
      );
    }
  });

  it("[R34 F9] normal rounded fallback viewport 200 ACK without intervening GET advances absent-baseline queued zoom with zero false conflict", async () => {
    const tok0 = "e900".repeat(16);
    const tok1 = "e911".repeat(16);
    const tok2 = "e922".repeat(16);
    const qc = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const tid = "t_r34_f9_normal_rounded_200";
    const key = opsCanvasSnapshotQueryKey(tid);
    const store = getOpsCanvasTenantSyncStore(qc, tid);
    const unsub = store.subscribe(() => {});
    const baseRaw = makeR22Base({ emptyGroup: true });
    const baseNoVp: OpsCanvasSnapshotResponse = {
      ...baseRaw,
      layout: { ...baseRaw.layout, viewport: undefined },
    };
    const t0 = store.beginAuthoritativeSnapshotFetch();
    const norm0 = store.ingestAuthoritativeSnapshot(baseNoVp, t0, {
      concurrencyToken: tok0,
    });
    store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
    qc.setQueryData(key, norm0);

    const errors: Array<{ code: string }> = [];
    const sentBodies: Array<
      OpsCanvasSnapshotResponse["layout"] & {
        readonly expectedConcurrencyToken?: string;
      }
    > = [];
    let putCalls = 0;
    let resolvePut1!: (v: unknown) => void;
    const client = {
      api: {
        GET: () =>
          Promise.resolve({
            data: qc.getQueryData<OpsCanvasSnapshotResponse>(key)!,
            response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
          }),
        PUT: (_path: string, opts: { body: unknown }) => {
          putCalls += 1;
          const body = opts.body as OpsCanvasSnapshotResponse["layout"] & {
            readonly expectedConcurrencyToken?: string;
          };
          sentBodies.push(body);
          if (putCalls === 1) {
            return new Promise((resolve) => {
              resolvePut1 = resolve;
            });
          }
          return Promise.resolve({
            data: { ...body, updatedAt: "2026-12-30T02:53:10Z" },
            response: new Response(null, { headers: { ETag: `"${tok2}"` } }),
          });
        },
      },
    } as unknown as Parameters<
      OpsCanvasTenantSyncStore["scheduleLayoutPut"]
    >[0]["client"];

    // Node-only PUT A materializes fallback zoom 0.254032 -> wire 0.254
    store.recordNodePos("task:t1", 160, 80);
    store.scheduleLayoutPut({
      client,
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 0.254032 },
      onError: (err: { code: string }) => errors.push(err),
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    });
    await waitUntil(() => Boolean(resolvePut1), "R34 F9 PUT A");
    expect(sentBodies[0]!.viewport?.zoom).toBe(0.254);

    // Queue zoom B (0.5, base=absent) with NO intervening GET
    store.recordViewport(
      { x: 0, y: 0, zoom: 0.5 },
      { x: 0, y: 0, zoom: 0.254032 },
    );
    store.scheduleLayoutPut({
      client,
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 0.254032 },
      onError: (err: { code: string }) => errors.push(err),
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    });

    // Normal 200 ACK returns wire 0.254 + tok1
    resolvePut1({
      data: { ...sentBodies[0]!, updatedAt: "2026-12-30T02:53:00Z" },
      response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
    });

    await waitUntil(() => !store.isQueueBusy(), "R34 F9 settled");
    await new Promise((r) => setTimeout(r, 40));

    expect(
      errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
    ).toHaveLength(0);
    expect(putCalls).toBe(2);
    expect(sentBodies[1]!.expectedConcurrencyToken).toBe(tok1);
    expect(sentBodies[1]!.viewport?.zoom).toBe(0.5);
    expect(
      qc.getQueryData<OpsCanvasSnapshotResponse>(key)?.layout.viewport?.zoom,
    ).toBe(0.5);

    unsub();
    await waitUntil(
      () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
      "R34 F9 evicted",
    );
  });

  it("[R34 F10] preserves untouched remote viewport precision on unrelated PUT and keeps newer cached ETag T2 when delayed 200 ACK returns rounded 0.254 under T1", async () => {
    const tok0 = "ea00".repeat(16);
    const tok1 = "ea11".repeat(16);
    const tok2 = "ea22".repeat(16);
    const tok3 = "ea33".repeat(16);
    const qc = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const tid = "t_r34_f10_precision_token";
    const key = opsCanvasSnapshotQueryKey(tid);
    const store = getOpsCanvasTenantSyncStore(qc, tid);
    const unsub = store.subscribe(() => {});
    const baseRaw = makeR22Base({ emptyGroup: true });
    const baseNoVp: OpsCanvasSnapshotResponse = {
      ...baseRaw,
      layout: { ...baseRaw.layout, viewport: undefined },
    };
    const t0 = store.beginAuthoritativeSnapshotFetch();
    const norm0 = store.ingestAuthoritativeSnapshot(baseNoVp, t0, {
      concurrencyToken: tok0,
    });
    store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
    qc.setQueryData(key, norm0);

    const errors: Array<{ code: string }> = [];
    const sentBodies: Array<
      OpsCanvasSnapshotResponse["layout"] & {
        readonly expectedConcurrencyToken?: string;
      }
    > = [];
    let putCalls = 0;
    let resolvePut1!: (v: unknown) => void;
    const client = {
      api: {
        GET: () =>
          Promise.resolve({
            data: qc.getQueryData<OpsCanvasSnapshotResponse>(key)!,
            response: new Response(null, { headers: { ETag: `"${tok2}"` } }),
          }),
        PUT: (_path: string, opts: { body: unknown }) => {
          putCalls += 1;
          const body = opts.body as OpsCanvasSnapshotResponse["layout"] & {
            readonly expectedConcurrencyToken?: string;
          };
          sentBodies.push(body);
          if (putCalls === 1) {
            return new Promise((resolve) => {
              resolvePut1 = resolve;
            });
          }
          return Promise.resolve({
            data: { ...body, updatedAt: "2026-12-30T02:54:10Z" },
            response: new Response(null, { headers: { ETag: `"${tok3}"` } }),
          });
        },
      },
    } as unknown as Parameters<
      OpsCanvasTenantSyncStore["scheduleLayoutPut"]
    >[0]["client"];

    // PUT A moves task:t1 and materializes fallback 0.254032 -> wire 0.254 (tok1)
    store.recordNodePos("task:t1", 160, 80);
    store.scheduleLayoutPut({
      client,
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 0.254032 },
      onError: (err: { code: string }) => errors.push(err),
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    });
    await waitUntil(() => Boolean(resolvePut1), "R34 F10 PUT A");
    expect(sentBodies[0]!.viewport?.zoom).toBe(0.254);

    // Intervening GET #2 delivers remote precision edit 0.254032 under tok2
    const snapRemotePrecise: OpsCanvasSnapshotResponse = {
      ...norm0,
      layout: {
        ...norm0.layout,
        nodes: {
          ...norm0.layout.nodes,
          "task:t1": { height: 144, width: 300, x: 160, y: 80 },
        },
        viewport: { x: 0, y: 0, zoom: 0.254032 },
      },
      revision: "rev-r34-f10-remote-precise",
    };
    const t2 = store.beginAuthoritativeSnapshotFetch();
    const norm2 = store.ingestAuthoritativeSnapshot(snapRemotePrecise, t2, {
      concurrencyToken: tok2,
    });
    store.endAuthoritativeSnapshotFetch(t2.fetchEpoch);
    qc.setQueryData(key, norm2);

    // Delayed PUT A 200 settles with wire 0.254 + stale tok1 -> MUST retain tok2!
    resolvePut1({
      data: { ...sentBodies[0]!, updatedAt: "2026-12-30T02:54:00Z" },
      response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
    });
    await waitUntil(() => !store.isQueueBusy(), "R34 F10 PUT A settled");
    expect(store.getLastAcceptedConcurrencyToken()).toBe(tok2);

    // Follow-up independent node move MUST send tok2 AND preserve untouched 0.254032!
    store.recordNodePos("task:t1", 210, 80);
    store.scheduleLayoutPut({
      client,
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      onError: (err: { code: string }) => errors.push(err),
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    });
    await waitUntil(() => !store.isQueueBusy(), "R34 F10 PUT B settled");

    expect(errors).toHaveLength(0);
    expect(putCalls).toBe(2);
    expect(sentBodies[1]!.expectedConcurrencyToken).toBe(tok2);
    expect(sentBodies[1]!.viewport?.zoom).toBe(0.254032);
    expect(
      qc.getQueryData<OpsCanvasSnapshotResponse>(key)?.layout.viewport?.zoom,
    ).toBe(0.254032);

    unsub();
    await waitUntil(
      () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
      "R34 F10 evicted",
    );
  });

  it("[R35 P2-1] uncertain 504 confirmation retires confirmed groupCreated across standalone create, create+rename, diverged remote edit, and preserves pre-commit 504 creation for retry", async () => {
    const tok0 = "f100".repeat(16);
    const tok1 = "f111".repeat(16);
    const tok2 = "f122".repeat(16);

    const modes = [
      "standalone-confirmed",
      "create-plus-rename-confirmed",
      "create-plus-remote-diverged",
      "pure-precommit-504-absent",
    ] as const;

    for (const mode of modes) {
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = `t_r35_p2_1_${mode}`;
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const baseRaw = makeR22Base({ emptyGroup: true });
      const baseSnap: OpsCanvasSnapshotResponse = {
        ...baseRaw,
        layout: { ...baseRaw.layout, groups: [] },
      };
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(baseSnap, t0, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      const createdGrp = {
        color: "#3B82F6",
        height: 180,
        id: "grp_r35_p2_1",
        label: "Old",
        nodeIds: [] as string[],
        width: 280,
        x: 20,
        y: 30,
      };
      const errors: Array<{ code: string }> = [];
      const sentBodies: Array<
        OpsCanvasSnapshotResponse["layout"] & {
          readonly expectedConcurrencyToken?: string;
        }
      > = [];
      let putCalls = 0;
      let rejectPut1!: (err: unknown) => void;
      const client = {
        api: {
          GET: () => {
            const snap: OpsCanvasSnapshotResponse =
              mode === "pure-precommit-504-absent"
                ? {
                    ...norm0,
                    layout: { ...norm0.layout, groups: [] },
                    revision: "rev-r35-p2-1-absent",
                  }
                : mode === "create-plus-remote-diverged"
                  ? {
                      ...norm0,
                      layout: {
                        ...norm0.layout,
                        groups: [{ ...createdGrp, label: "Remote" }],
                      },
                      revision: "rev-r35-p2-1-diverged",
                    }
                  : {
                      ...norm0,
                      layout: { ...norm0.layout, groups: [createdGrp] },
                      revision: "rev-r35-p2-1-confirmed",
                    };
            return Promise.resolve({
              data: snap,
              response: new Response(null, {
                headers: {
                  ETag: `"${mode === "pure-precommit-504-absent" ? tok0 : tok1}"`,
                },
              }),
            });
          },
          PUT: (_path: string, opts: { body: unknown }) => {
            putCalls += 1;
            const body = opts.body as OpsCanvasSnapshotResponse["layout"] & {
              readonly expectedConcurrencyToken?: string;
            };
            sentBodies.push(body);
            if (putCalls === 1) {
              return new Promise((_resolve, reject) => {
                rejectPut1 = reject;
              });
            }
            return Promise.resolve({
              data: { ...body, updatedAt: "2026-12-30T03:30:00Z" },
              response: new Response(null, { headers: { ETag: `"${tok2}"` } }),
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];

      store.recordGroupCreate(createdGrp);
      store.scheduleLayoutPut({
        client,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errors.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });
      await waitUntil(() => Boolean(rejectPut1), `R35 P2-1 ${mode} PUT A`);

      if (
        mode === "create-plus-rename-confirmed" ||
        mode === "create-plus-remote-diverged"
      ) {
        store.recordGroupLabel("grp_r35_p2_1", "New");
        store.scheduleLayoutPut({
          client,
          fallbackLens: "topology",
          fallbackViewport: { x: 0, y: 0, zoom: 1 },
          onError: (err: { code: string }) => errors.push(err),
          queryClient: qc,
          stageSize: { height: 800, width: 1200 },
        });
      }
      if (mode === "standalone-confirmed") {
        // Trigger confirming GET right after 504 via deferred resync
        store.markPendingResync();
      }
      if (mode === "pure-precommit-504-absent") {
        // Schedule a retry after 504 confirms G is still absent
        store.markPendingResync();
      }

      rejectPut1({
        code: "GATEWAY_TIMEOUT",
        message: "504 timeout",
        status: 504,
      });

      await waitUntil(() => !store.isQueueBusy(), `R35 P2-1 ${mode} settled`);
      await new Promise((r) => setTimeout(r, 40));

      const internals = store as unknown as {
        groupCreated: Map<string, unknown>;
      };

      if (mode === "standalone-confirmed") {
        expect(internals.groupCreated.size).toBe(0);
        expect(putCalls).toBe(1);
        expect(
          errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
        ).toHaveLength(0);
        expect(
          qc
            .getQueryData<OpsCanvasSnapshotResponse>(key)
            ?.layout.groups?.find((g) => g.id === "grp_r35_p2_1")?.label,
        ).toBe("Old");
      } else if (mode === "create-plus-rename-confirmed") {
        expect(internals.groupCreated.size).toBe(0);
        expect(putCalls).toBe(2);
        expect(sentBodies[1]!.expectedConcurrencyToken).toBe(tok1);
        expect(
          sentBodies[1]!.groups?.find((g) => g.id === "grp_r35_p2_1")?.label,
        ).toBe("New");
        expect(
          errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
        ).toHaveLength(0);
      } else if (mode === "create-plus-remote-diverged") {
        expect(internals.groupCreated.size).toBe(0);
        expect(putCalls).toBe(1);
        expect(
          errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
        ).toHaveLength(1);
        expect(
          qc
            .getQueryData<OpsCanvasSnapshotResponse>(key)
            ?.layout.groups?.find((g) => g.id === "grp_r35_p2_1")?.label,
        ).toBe("Remote");
      } else {
        // Pure pre-commit 504: G absent on confirming GET -> groupCreated survives!
        expect(internals.groupCreated.has("grp_r35_p2_1")).toBe(true);
        store.scheduleLayoutPut({
          client,
          fallbackLens: "topology",
          fallbackViewport: { x: 0, y: 0, zoom: 1 },
          onError: (err: { code: string }) => errors.push(err),
          queryClient: qc,
          stageSize: { height: 800, width: 1200 },
        });
        await waitUntil(
          () => putCalls === 2 && !store.isQueueBusy(),
          `R35 P2-1 ${mode} retry PUT 2`,
        );
        expect(internals.groupCreated.size).toBe(0);
        expect(
          sentBodies[1]!.groups?.find((g) => g.id === "grp_r35_p2_1")?.label,
        ).toBe("Old");
      }

      unsub();
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        `R35 P2-1 ${mode} evicted`,
      );
      expect(
        (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
          .size,
      ).toBe(0);
    }
  });

  it("[R35 P2-2] drainLayoutPutQueue reacquires latest lastPutContext after awaiting drainPendingResyncs for both PUT dispatch and error delivery", async () => {
    const tok0 = "f200".repeat(16);
    const tok1 = "f211".repeat(16);
    const tok2 = "f222".repeat(16);

    for (const failPut of [false, true]) {
      const qc = new QueryClient({
        defaultOptions: { queries: { gcTime: 60_000, retry: false } },
      });
      const tid = `t_r35_p2_2_${String(failPut)}`;
      const key = opsCanvasSnapshotQueryKey(tid);
      const store = getOpsCanvasTenantSyncStore(qc, tid);
      const unsub = store.subscribe(() => {});
      const baseRaw = makeR22Base({ emptyGroup: true });
      const t0 = store.beginAuthoritativeSnapshotFetch();
      const norm0 = store.ingestAuthoritativeSnapshot(baseRaw, t0, {
        concurrencyToken: tok0,
      });
      store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
      qc.setQueryData(key, norm0);

      let resolveResyncGet!: (v: unknown) => void;
      let putCallsA = 0;
      let putCallsB = 0;
      const errorsA: Array<{ code: string }> = [];
      const errorsB: Array<{ code: string }> = [];
      const clientA = {
        api: {
          GET: () =>
            new Promise((resolve) => {
              resolveResyncGet = resolve;
            }),
          PUT: () => {
            putCallsA += 1;
            return Promise.resolve({
              data: norm0.layout,
              response: new Response(null, { headers: { ETag: `"${tok2}"` } }),
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];
      const clientB = {
        api: {
          GET: () =>
            Promise.resolve({
              data: norm0,
              response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
            }),
          PUT: (_path: string, opts: { body: unknown }) => {
            putCallsB += 1;
            if (failPut) {
              return Promise.reject(
                Object.assign(new Error("Bad Request"), {
                  code: "OPS_CANVAS_INVALID_LAYOUT",
                  status: 400,
                }),
              );
            }
            const body = opts.body as OpsCanvasSnapshotResponse["layout"];
            return Promise.resolve({
              data: { ...body, updatedAt: "2026-12-30T03:31:00Z" },
              response: new Response(null, { headers: { ETag: `"${tok2}"` } }),
            });
          },
        },
      } as unknown as Parameters<
        OpsCanvasTenantSyncStore["scheduleLayoutPut"]
      >[0]["client"];

      // Arm resync + schedule PUT with ctxA
      store.markPendingResync();
      store.recordNodePos("task:t1", 260, 80);
      store.scheduleLayoutPut({
        client: clientA,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errorsA.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });
      await waitUntil(
        () => Boolean(resolveResyncGet),
        `R35 P2-2 ${String(failPut)} resync GET held`,
      );

      // Remount/runtime refresh replaces lastPutContext with ctxB while resync is held
      store.scheduleLayoutPut({
        client: clientB,
        fallbackLens: "topology",
        fallbackViewport: { x: 0, y: 0, zoom: 1 },
        onError: (err: { code: string }) => errorsB.push(err),
        queryClient: qc,
        stageSize: { height: 800, width: 1200 },
      });

      resolveResyncGet({
        data: { ...norm0, revision: "rev-r35-p2-2-resync" },
        response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
      });

      await waitUntil(
        () => !store.isQueueBusy(),
        `R35 P2-2 ${String(failPut)} settled`,
      );
      await new Promise((r) => setTimeout(r, 30));

      expect(putCallsA).toBe(0);
      expect(putCallsB).toBe(1);
      expect(errorsA).toHaveLength(0);
      if (failPut) {
        expect(errorsB).toHaveLength(1);
        expect(errorsB[0]!.code).toBe("OPS_CANVAS_INVALID_LAYOUT");
      } else {
        expect(errorsB).toHaveLength(0);
      }

      unsub();
      await waitUntil(
        () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
        `R35 P2-2 ${String(failPut)} evicted`,
      );
    }
  });

  it("[R35 P2-3 unit] recordObservedStrongTokenCapability stays order-independent even when markTenantEverTokenized runs first during in-flight tokenless resync", async () => {
    const tok1 = "f311".repeat(16);
    const tok2 = "f322".repeat(16);
    const qc = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const tid = "t_r35_p2_3_order_independent";
    const key = opsCanvasSnapshotQueryKey(tid);
    const store = getOpsCanvasTenantSyncStore(qc, tid);
    const unsub = store.subscribe(() => {});
    const baseRaw = makeR22Base({ emptyGroup: true });
    const t0 = store.beginAuthoritativeSnapshotFetch();
    const norm0 = store.ingestAuthoritativeSnapshot(baseRaw, t0, {
      concurrencyToken: null,
      etagState: { kind: "absent" },
    });
    store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
    qc.setQueryData(key, norm0);

    const errors: Array<{ code: string }> = [];
    const sentBodies: Array<
      OpsCanvasSnapshotResponse["layout"] & {
        readonly expectedConcurrencyToken?: string;
      }
    > = [];
    let getCalls = 0;
    let resolveGet1!: (v: unknown) => void;
    const client = {
      api: {
        GET: () => {
          getCalls += 1;
          if (getCalls === 1) {
            return new Promise((resolve) => {
              resolveGet1 = resolve;
            });
          }
          return Promise.resolve({
            data: { ...norm0, revision: "rev-r35-p2-3-strong-get2" },
            response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
          });
        },
        PUT: (_path: string, opts: { body: unknown }) => {
          const body = opts.body as OpsCanvasSnapshotResponse["layout"] & {
            readonly expectedConcurrencyToken?: string;
          };
          sentBodies.push(body);
          return Promise.resolve({
            data: { ...body, updatedAt: "2026-12-30T03:32:00Z" },
            response: new Response(null, { headers: { ETag: `"${tok2}"` } }),
          });
        },
      },
    } as unknown as Parameters<
      OpsCanvasTenantSyncStore["scheduleLayoutPut"]
    >[0]["client"];

    store.markPendingResync();
    store.recordNodePos("task:t1", 310, 95);
    store.scheduleLayoutPut({
      client,
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      onError: (err: { code: string }) => errors.push(err),
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    });
    await waitUntil(() => Boolean(resolveGet1), "R35 P2-3 GET 1 held");

    // Deliberately mark tokenized BEFORE notifying the store to prove callee order-independence!
    markTenantEverTokenized(qc, tid);
    markQueryEverTokenized(qc, tid);
    store.recordObservedStrongTokenCapability();

    // Now resolve the in-flight pre-tokenization GET 1 without ETag
    resolveGet1({
      data: { ...norm0, revision: "rev-r35-p2-3-tokenless-get1" },
      response: new Response(null),
    });

    await waitUntil(() => !store.isQueueBusy(), "R35 P2-3 settled");
    await new Promise((r) => setTimeout(r, 30));

    expect(errors).toHaveLength(0);
    expect(getCalls).toBe(2);
    expect(sentBodies).toHaveLength(1);
    expect(sentBodies[0]!.expectedConcurrencyToken).toBe(tok1);
    expect(sentBodies[0]!.nodes["task:t1"]?.x).toBe(310);

    unsub();
    await waitUntil(
      () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
      "R35 P2-3 evicted",
    );
  });

  it("[R36 P2-1 case 1] same-ID recreate after uncertain 504 committing G_old is never falsely echoed or shadowed and PUT-2 persists G_new", async () => {
    const tok0 = "a360".repeat(16);
    const tok1 = "a361".repeat(16);
    const tok2 = "a362".repeat(16);
    const qc = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const tid = "t_r36_p2_1_case1";
    const key = opsCanvasSnapshotQueryKey(tid);
    const store = getOpsCanvasTenantSyncStore(qc, tid);
    const unsub = store.subscribe(() => {});
    const baseRaw = makeR22Base({ emptyGroup: true });
    const baseSnap: OpsCanvasSnapshotResponse = {
      ...baseRaw,
      layout: { ...baseRaw.layout, groups: [] },
    };
    const t0 = store.beginAuthoritativeSnapshotFetch();
    const norm0 = store.ingestAuthoritativeSnapshot(baseSnap, t0, {
      concurrencyToken: tok0,
    });
    store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
    qc.setQueryData(key, norm0);

    const gOld = {
      color: "#3B82F6",
      height: 180,
      id: "grp_r36_recreate",
      label: "Old",
      nodeIds: ["task:t1"],
      width: 280,
      x: 20,
      y: 30,
    };
    const gNew = {
      color: "#10B981",
      height: 260,
      id: "grp_r36_recreate",
      label: "New",
      nodeIds: ["task:t2"],
      width: 380,
      x: 140,
      y: 190,
    };

    const errors: Array<{ code: string }> = [];
    const sentBodies: Array<
      OpsCanvasSnapshotResponse["layout"] & {
        readonly expectedConcurrencyToken?: string;
      }
    > = [];
    let putCalls = 0;
    let rejectPut1!: (err: unknown) => void;
    let observedCreatedEchoAfterConfirmGet: boolean | undefined;
    const internals = store as unknown as {
      groupCreated: Map<
        string,
        {
          dispatchedOnce: boolean;
          echoSeen: boolean;
          group: typeof gNew;
          opId: number;
        }
      >;
    };

    const client = {
      api: {
        GET: () =>
          Promise.resolve({
            data: {
              ...norm0,
              layout: { ...norm0.layout, groups: [gOld] },
              revision: "rev-r36-c1-confirm-old",
            },
            response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
          }),
        PUT: (_path: string, opts: { body: unknown }) => {
          putCalls += 1;
          const body = opts.body as OpsCanvasSnapshotResponse["layout"] & {
            readonly expectedConcurrencyToken?: string;
          };
          sentBodies.push(body);
          if (putCalls === 1) {
            return new Promise((_resolve, reject) => {
              rejectPut1 = reject;
            });
          }
          observedCreatedEchoAfterConfirmGet = internals.groupCreated.get(
            gNew.id,
          )?.echoSeen;
          return Promise.resolve({
            data: { ...body, updatedAt: "2026-12-30T04:01:00Z" },
            response: new Response(null, { headers: { ETag: `"${tok2}"` } }),
          });
        },
      },
    } as unknown as Parameters<
      OpsCanvasTenantSyncStore["scheduleLayoutPut"]
    >[0]["client"];

    store.recordGroupCreate(gOld);
    store.scheduleLayoutPut({
      client,
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      onError: (err: { code: string }) => errors.push(err),
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    });
    await waitUntil(() => Boolean(rejectPut1), "R36 c1 PUT 1 held");

    // In-flight same-ID delete + recreate with updated geometry, label, and members
    store.recordGroupDelete(gOld.id);
    store.recordGroupCreate(gNew);
    store.scheduleLayoutPut({
      client,
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      onError: (err: { code: string }) => errors.push(err),
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    });

    rejectPut1({
      code: "GATEWAY_TIMEOUT",
      message: "504 timeout",
      status: 504,
    });

    await waitUntil(
      () => putCalls === 2 && !store.isQueueBusy(),
      "R36 c1 PUT 2 settled",
    );
    await new Promise((r) => setTimeout(r, 30));

    expect(observedCreatedEchoAfterConfirmGet).toBe(false);
    expect(internals.groupCreated.size).toBe(0);
    expect(
      errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
    ).toHaveLength(0);
    expect(sentBodies).toHaveLength(2);
    expect(sentBodies[1]!.expectedConcurrencyToken).toBe(tok1);
    const put2Group = sentBodies[1]!.groups?.find((g) => g.id === gNew.id);
    expect(put2Group).toEqual(gNew);
    const cachedGroup = qc
      .getQueryData<OpsCanvasSnapshotResponse>(key)
      ?.layout.groups?.find((g) => g.id === gNew.id);
    expect(cachedGroup).toEqual(gNew);

    unsub();
    await waitUntil(
      () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
      "R36 c1 evicted",
    );
    expect(
      (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
        .size,
    ).toBe(0);
  });

  it("[R36 P2-1 case 2] same-ID recreate queued while PUT-1 settles with HTTP 200 ACK persists G_new cleanly in PUT-2", async () => {
    const tok0 = "b360".repeat(16);
    const tok1 = "b361".repeat(16);
    const tok2 = "b362".repeat(16);
    const qc = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const tid = "t_r36_p2_1_case2";
    const key = opsCanvasSnapshotQueryKey(tid);
    const store = getOpsCanvasTenantSyncStore(qc, tid);
    const unsub = store.subscribe(() => {});
    const baseRaw = makeR22Base({ emptyGroup: true });
    const baseSnap: OpsCanvasSnapshotResponse = {
      ...baseRaw,
      layout: { ...baseRaw.layout, groups: [] },
    };
    const t0 = store.beginAuthoritativeSnapshotFetch();
    const norm0 = store.ingestAuthoritativeSnapshot(baseSnap, t0, {
      concurrencyToken: tok0,
    });
    store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
    qc.setQueryData(key, norm0);

    const gOld = {
      color: "#3B82F6",
      height: 180,
      id: "grp_r36_ack",
      label: "Old",
      nodeIds: ["task:t1"],
      width: 280,
      x: 20,
      y: 30,
    };
    const gNew = {
      color: "#10B981",
      height: 260,
      id: "grp_r36_ack",
      label: "New",
      nodeIds: ["task:t2"],
      width: 380,
      x: 140,
      y: 190,
    };

    const errors: Array<{ code: string }> = [];
    const sentBodies: Array<
      OpsCanvasSnapshotResponse["layout"] & {
        readonly expectedConcurrencyToken?: string;
      }
    > = [];
    let putCalls = 0;
    let resolvePut1!: (res: { data: unknown; response: Response }) => void;

    const client = {
      api: {
        GET: () =>
          Promise.resolve({
            data: norm0,
            response: new Response(null, { headers: { ETag: `"${tok0}"` } }),
          }),
        PUT: (_path: string, opts: { body: unknown }) => {
          putCalls += 1;
          const body = opts.body as OpsCanvasSnapshotResponse["layout"] & {
            readonly expectedConcurrencyToken?: string;
          };
          sentBodies.push(body);
          if (putCalls === 1) {
            return new Promise<{ data: unknown; response: Response }>(
              (resolve) => {
                resolvePut1 = resolve;
              },
            );
          }
          return Promise.resolve({
            data: { ...body, updatedAt: "2026-12-30T04:02:00Z" },
            response: new Response(null, { headers: { ETag: `"${tok2}"` } }),
          });
        },
      },
    } as unknown as Parameters<
      OpsCanvasTenantSyncStore["scheduleLayoutPut"]
    >[0]["client"];

    store.recordGroupCreate(gOld);
    store.scheduleLayoutPut({
      client,
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      onError: (err: { code: string }) => errors.push(err),
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    });
    await waitUntil(() => Boolean(resolvePut1), "R36 c2 PUT 1 held");

    store.recordGroupDelete(gOld.id);
    store.recordGroupCreate(gNew);
    store.scheduleLayoutPut({
      client,
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      onError: (err: { code: string }) => errors.push(err),
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    });

    resolvePut1({
      data: {
        ...sentBodies[0]!,
        groups: [gOld],
        updatedAt: "2026-12-30T04:01:30Z",
      },
      response: new Response(null, { headers: { ETag: `"${tok1}"` } }),
    });

    await waitUntil(
      () => putCalls === 2 && !store.isQueueBusy(),
      "R36 c2 PUT 2 settled",
    );
    await new Promise((r) => setTimeout(r, 30));

    const internals = store as unknown as {
      groupCreated: Map<string, unknown>;
    };
    expect(internals.groupCreated.size).toBe(0);
    expect(errors).toHaveLength(0);
    expect(sentBodies).toHaveLength(2);
    expect(sentBodies[1]!.expectedConcurrencyToken).toBe(tok1);
    expect(sentBodies[1]!.groups?.find((g) => g.id === gNew.id)).toEqual(gNew);
    expect(
      qc
        .getQueryData<OpsCanvasSnapshotResponse>(key)
        ?.layout.groups?.find((g) => g.id === gNew.id),
    ).toEqual(gNew);

    unsub();
    await waitUntil(
      () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
      "R36 c2 evicted",
    );
    expect(
      (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
        .size,
    ).toBe(0);
  });

  it("[R36 P2-1 case 3] unsent same-ID recreate survives echo-then-remote-delete of G_old before G_new dispatches", async () => {
    const tok0 = "c360".repeat(16);
    const tok1 = "c361".repeat(16);
    const tok1b = "c36b".repeat(16);
    const tok2 = "c362".repeat(16);
    const qc = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const tid = "t_r36_p2_1_case3";
    const key = opsCanvasSnapshotQueryKey(tid);
    const store = getOpsCanvasTenantSyncStore(qc, tid);
    const unsub = store.subscribe(() => {});
    const baseRaw = makeR22Base({ emptyGroup: true });
    const baseSnap: OpsCanvasSnapshotResponse = {
      ...baseRaw,
      layout: { ...baseRaw.layout, groups: [] },
    };
    const t0 = store.beginAuthoritativeSnapshotFetch();
    const norm0 = store.ingestAuthoritativeSnapshot(baseSnap, t0, {
      concurrencyToken: tok0,
    });
    store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
    qc.setQueryData(key, norm0);

    const gOld = {
      color: "#3B82F6",
      height: 180,
      id: "grp_r36_survive",
      label: "Old",
      nodeIds: ["task:t1"],
      width: 280,
      x: 20,
      y: 30,
    };
    const gNew = {
      color: "#10B981",
      height: 260,
      id: "grp_r36_survive",
      label: "New",
      nodeIds: ["task:t2"],
      width: 380,
      x: 140,
      y: 190,
    };

    const errors: Array<{ code: string }> = [];
    const sentBodies: Array<
      OpsCanvasSnapshotResponse["layout"] & {
        readonly expectedConcurrencyToken?: string;
      }
    > = [];
    let putCalls = 0;
    let rejectPut1!: (err: unknown) => void;

    const client = {
      api: {
        GET: () =>
          Promise.resolve({
            data: {
              ...norm0,
              layout: { ...norm0.layout, groups: [] },
              revision: "rev-r36-c3-empty",
            },
            response: new Response(null, { headers: { ETag: `"${tok1b}"` } }),
          }),
        PUT: (_path: string, opts: { body: unknown }) => {
          putCalls += 1;
          const body = opts.body as OpsCanvasSnapshotResponse["layout"] & {
            readonly expectedConcurrencyToken?: string;
          };
          sentBodies.push(body);
          if (putCalls === 1) {
            return new Promise((_resolve, reject) => {
              rejectPut1 = reject;
            });
          }
          return Promise.resolve({
            data: { ...body, updatedAt: "2026-12-30T04:03:00Z" },
            response: new Response(null, { headers: { ETag: `"${tok2}"` } }),
          });
        },
      },
    } as unknown as Parameters<
      OpsCanvasTenantSyncStore["scheduleLayoutPut"]
    >[0]["client"];

    store.recordGroupCreate(gOld);
    store.scheduleLayoutPut({
      client,
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      onError: (err: { code: string }) => errors.push(err),
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    });
    await waitUntil(() => Boolean(rejectPut1), "R36 c3 PUT 1 held");

    // In-flight delete + recreate without scheduling PUT-2 yet so we can feed
    // both authoritative GETs (echo G_old, then remote delete of G_old) first.
    store.recordGroupDelete(gOld.id);
    store.recordGroupCreate(gNew);

    rejectPut1({
      code: "GATEWAY_TIMEOUT",
      message: "504 timeout",
      status: 504,
    });
    await waitUntil(() => !store.isQueueBusy(), "R36 c3 PUT 1 settled");

    const internals = store as unknown as {
      groupCreated: Map<
        string,
        { dispatchedOnce: boolean; echoSeen: boolean; group: typeof gNew }
      >;
    };

    // GET #1 echoes G_old
    const t1 = store.beginAuthoritativeSnapshotFetch();
    const norm1 = store.ingestAuthoritativeSnapshot(
      {
        ...norm0,
        layout: { ...norm0.layout, groups: [gOld] },
        revision: "rev-r36-c3-get1-old",
      },
      t1,
      { concurrencyToken: tok1 },
    );
    store.endAuthoritativeSnapshotFetch(t1.fetchEpoch);
    qc.setQueryData(key, norm1);

    expect(internals.groupCreated.get(gNew.id)?.dispatchedOnce).toBe(false);
    expect(internals.groupCreated.get(gNew.id)?.echoSeen).toBe(false);

    // GET #2 reports G_old remotely deleted
    const t2 = store.beginAuthoritativeSnapshotFetch();
    const norm2 = store.ingestAuthoritativeSnapshot(
      {
        ...norm0,
        layout: { ...norm0.layout, groups: [] },
        revision: "rev-r36-c3-get2-deleted",
      },
      t2,
      { concurrencyToken: tok1b },
    );
    store.endAuthoritativeSnapshotFetch(t2.fetchEpoch);
    qc.setQueryData(key, norm2);

    // Unsent G_new MUST survive both GETs!
    expect(internals.groupCreated.has(gNew.id)).toBe(true);
    expect(internals.groupCreated.get(gNew.id)?.echoSeen).toBe(false);

    store.scheduleLayoutPut({
      client,
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      onError: (err: { code: string }) => errors.push(err),
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    });
    await waitUntil(
      () => putCalls === 2 && !store.isQueueBusy(),
      "R36 c3 PUT 2 settled",
    );
    await new Promise((r) => setTimeout(r, 30));

    expect(internals.groupCreated.size).toBe(0);
    expect(
      errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
    ).toHaveLength(0);
    expect(sentBodies).toHaveLength(2);
    expect(sentBodies[1]!.expectedConcurrencyToken).toBe(tok1b);
    expect(sentBodies[1]!.groups?.find((g) => g.id === gNew.id)).toEqual(gNew);
    expect(
      qc
        .getQueryData<OpsCanvasSnapshotResponse>(key)
        ?.layout.groups?.find((g) => g.id === gNew.id),
    ).toEqual(gNew);

    unsub();
    await waitUntil(
      () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
      "R36 c3 evicted",
    );
    expect(
      (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
        .size,
    ).toBe(0);
  });

  it("[R36 P2-1 case 4] dispatched same-ID recreate G_new survives pre-commit stale G_old visibility GET and pre-commit 504 so retry persists G_new", async () => {
    const tok0 = "d360".repeat(16);
    const tok2 = "d362".repeat(16);
    const qc = new QueryClient({
      defaultOptions: { queries: { gcTime: 60_000, retry: false } },
    });
    const tid = "t_r36_p2_1_case4";
    const key = opsCanvasSnapshotQueryKey(tid);
    const store = getOpsCanvasTenantSyncStore(qc, tid);
    const unsub = store.subscribe(() => {});

    const gOld = {
      color: "#3B82F6",
      height: 180,
      id: "grp_r36_precommit",
      label: "Old",
      nodeIds: ["task:t1"],
      width: 280,
      x: 20,
      y: 30,
    };
    const gNew = {
      color: "#10B981",
      height: 260,
      id: "grp_r36_precommit",
      label: "New",
      nodeIds: ["task:t2"],
      width: 380,
      x: 140,
      y: 190,
    };

    const baseRaw = makeR22Base({ emptyGroup: true });
    const baseSnap: OpsCanvasSnapshotResponse = {
      ...baseRaw,
      layout: { ...baseRaw.layout, groups: [gOld] },
    };
    const t0 = store.beginAuthoritativeSnapshotFetch();
    const norm0 = store.ingestAuthoritativeSnapshot(baseSnap, t0, {
      concurrencyToken: tok0,
    });
    store.endAuthoritativeSnapshotFetch(t0.fetchEpoch);
    qc.setQueryData(key, norm0);

    const errors: Array<{ code: string }> = [];
    const sentBodies: Array<
      OpsCanvasSnapshotResponse["layout"] & {
        readonly expectedConcurrencyToken?: string;
      }
    > = [];
    let putCalls = 0;
    let rejectPut1!: (err: unknown) => void;

    const client = {
      api: {
        GET: () =>
          Promise.resolve({
            data: {
              ...norm0,
              layout: { ...norm0.layout, groups: [gOld] },
              revision: "rev-r36-c4-stale-old",
            },
            response: new Response(null, { headers: { ETag: `"${tok0}"` } }),
          }),
        PUT: (_path: string, opts: { body: unknown }) => {
          putCalls += 1;
          const body = opts.body as OpsCanvasSnapshotResponse["layout"] & {
            readonly expectedConcurrencyToken?: string;
          };
          sentBodies.push(body);
          if (putCalls === 1) {
            return new Promise((_resolve, reject) => {
              rejectPut1 = reject;
            });
          }
          return Promise.resolve({
            data: { ...body, updatedAt: "2026-12-30T04:04:00Z" },
            response: new Response(null, { headers: { ETag: `"${tok2}"` } }),
          });
        },
      },
    } as unknown as Parameters<
      OpsCanvasTenantSyncStore["scheduleLayoutPut"]
    >[0]["client"];

    // Replace existing server group gOld with same-ID gNew
    store.recordGroupDelete(gOld.id);
    store.recordGroupCreate(gNew);
    store.scheduleLayoutPut({
      client,
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      onError: (err: { code: string }) => errors.push(err),
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    });
    await waitUntil(() => Boolean(rejectPut1), "R36 c4 PUT 1 held");

    const internals = store as unknown as {
      groupCreated: Map<
        string,
        { dispatchedOnce: boolean; echoSeen: boolean; group: typeof gNew }
      >;
    };

    // Pre-commit visibility GET arrives while PUT-1 is in flight with stale gOld
    const tVis = store.beginAuthoritativeSnapshotFetch();
    const normVis = store.ingestAuthoritativeSnapshot(
      {
        ...norm0,
        layout: { ...norm0.layout, groups: [gOld] },
        revision: "rev-r36-c4-vis-stale-old",
      },
      tVis,
      { concurrencyToken: tok0 },
    );
    store.endAuthoritativeSnapshotFetch(tVis.fetchEpoch);
    qc.setQueryData(key, normVis);

    // Stale gOld MUST NOT mark dispatched gNew as echoed, and UI still projects gNew
    expect(internals.groupCreated.get(gNew.id)?.dispatchedOnce).toBe(true);
    expect(internals.groupCreated.get(gNew.id)?.echoSeen).toBe(false);
    const projectedMidFlight = store.projectLayout(normVis, {
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      forceInit: false,
      includeSpeculative: true,
      stageSize: { height: 800, width: 1200 },
    });
    expect(
      projectedMidFlight.reconciledGroups.find((g) => g.id === gNew.id),
    ).toEqual(gNew);

    // PUT-1 fails 504 before committing
    rejectPut1({
      code: "GATEWAY_TIMEOUT",
      message: "504 timeout",
      status: 504,
    });
    await waitUntil(() => !store.isQueueBusy(), "R36 c4 PUT 1 failed");
    await new Promise((r) => setTimeout(r, 30));

    // gNew MUST survive the stale gOld confirmation replay (not falsely retired!)
    expect(internals.groupCreated.has(gNew.id)).toBe(true);
    expect(internals.groupCreated.get(gNew.id)?.echoSeen).toBe(false);

    // Retry PUT-2 persists gNew cleanly
    store.scheduleLayoutPut({
      client,
      fallbackLens: "topology",
      fallbackViewport: { x: 0, y: 0, zoom: 1 },
      onError: (err: { code: string }) => errors.push(err),
      queryClient: qc,
      stageSize: { height: 800, width: 1200 },
    });
    await waitUntil(
      () => putCalls === 2 && !store.isQueueBusy(),
      "R36 c4 retry PUT 2 settled",
    );
    await new Promise((r) => setTimeout(r, 30));

    expect(internals.groupCreated.size).toBe(0);
    expect(
      errors.filter((e) => e.code === "OPS_CANVAS_LAYOUT_CONFLICT"),
    ).toHaveLength(0);
    expect(sentBodies).toHaveLength(2);
    expect(sentBodies[0]!.groups?.find((g) => g.id === gNew.id)).toEqual(gNew);
    expect(sentBodies[1]!.groups?.find((g) => g.id === gNew.id)).toEqual(gNew);
    expect(
      qc
        .getQueryData<OpsCanvasSnapshotResponse>(key)
        ?.layout.groups?.find((g) => g.id === gNew.id),
    ).toEqual(gNew);

    unsub();
    await waitUntil(
      () => peekOpsCanvasTenantSyncStore(qc, tid) === undefined,
      "R36 c4 evicted",
    );
    expect(
      (qc.getQueryCache() as unknown as { listeners: Set<unknown> }).listeners
        .size,
    ).toBe(0);
  });
});
