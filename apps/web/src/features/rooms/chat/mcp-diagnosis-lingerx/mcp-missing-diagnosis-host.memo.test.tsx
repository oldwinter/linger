import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { StrictMode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it } from "vitest";

import type {
  TeamHubRunStatus,
  TeamHubRuntimePresentationEventRecord,
} from "@/features/teamhub/teamhub-types";

import {
  createRoomMcpDiagnosisSelector,
  selectActiveRoomMcpDiagnosis,
  type McpDiagnosis,
  type McpFailureReason,
  type SelectActiveRoomMcpDiagnosisInput,
} from "./mcp-diagnosis-state";
import { McpMissingDiagnosisHost } from "./mcp-missing-diagnosis-bar";

interface ReadCounter {
  anyPropertyReads: number;
  elementReads: number;
}

function makeRunStatus(
  index: number,
  overrides: Partial<TeamHubRunStatus> = {},
): TeamHubRunStatus {
  const padded = String(index).padStart(3, "0");
  return {
    agent: {
      display_name: `Agent ${padded}`,
      id: `actor_${padded}`,
      kind: "agent",
    },
    created_at: `2026-12-26T10:00:${String(index % 60).padStart(2, "0")}Z`,
    id: `run_status_${padded}`,
    replied: false,
    revision: 1,
    room_id: "room_a",
    run_id: `run_${padded}`,
    status: "active",
    updated_at: `2026-12-26T10:00:${String(index % 60).padStart(2, "0")}Z`,
    ...overrides,
  };
}

function makeWorkingEvent(
  ordinal: number | string,
): TeamHubRuntimePresentationEventRecord {
  return {
    event_ordinal: String(ordinal),
    segment_id: "seg_00000001",
    event: {
      type: "status.changed",
      status: "working",
    },
  };
}

function makeDegradedDiagnosis(options: {
  readonly agentActorId?: string;
  readonly retryable?: boolean;
  readonly servers: ReadonlyArray<{
    readonly detail?: string;
    readonly displayName: string;
    readonly reason: McpFailureReason;
    readonly serverId: string;
  }>;
  readonly settingsRoute?: string;
}): McpDiagnosis {
  return {
    agent_actor_id: options.agentActorId,
    retryable: options.retryable ?? true,
    servers: options.servers.map((server) => ({
      detail: server.detail,
      display_name: server.displayName,
      reason: server.reason,
      retryable: options.retryable ?? true,
      server_id: server.serverId,
    })),
    settings_route: options.settingsRoute ?? "/settings/services#mcp",
    status: "degraded",
  };
}

function makeDegradedEvent(
  ordinal: number | string,
  diagnosis: McpDiagnosis,
): TeamHubRuntimePresentationEventRecord {
  return {
    event_ordinal: String(ordinal),
    segment_id: "seg_00000001",
    event: {
      type: "status.changed",
      status: "working",
      mcp_diagnosis: diagnosis,
    },
  };
}

function makeStoppedFailureDegradedEvent(
  ordinal: number | string,
  diagnosis: McpDiagnosis,
): TeamHubRuntimePresentationEventRecord {
  return {
    event_ordinal: String(ordinal),
    segment_id: "seg_00000001",
    event: {
      type: "status.changed",
      status: "stopped",
      outcome: "failed",
      failure: {
        code: "timeout",
        mcp_diagnosis: diagnosis,
      },
    },
  };
}

function makeHealthyEvent(
  ordinal: number | string,
): TeamHubRuntimePresentationEventRecord {
  return {
    event_ordinal: String(ordinal),
    segment_id: "seg_00000001",
    event: {
      type: "status.changed",
      status: "working",
      mcp_diagnosis: {
        retryable: false,
        status: "healthy",
      },
    },
  };
}

function makeStoppedCompletedEvent(
  ordinal: number | string,
): TeamHubRuntimePresentationEventRecord {
  return {
    event_ordinal: String(ordinal),
    segment_id: "seg_00000001",
    event: {
      type: "status.changed",
      status: "stopped",
      outcome: "completed",
    },
  };
}

function instrumentArray(
  items: readonly TeamHubRuntimePresentationEventRecord[],
  counter: ReadCounter,
): readonly TeamHubRuntimePresentationEventRecord[] {
  return new Proxy(items, {
    get(target, prop, receiver) {
      counter.anyPropertyReads += 1;
      if (typeof prop === "string" && /^\d+$/u.test(prop)) {
        counter.elementReads += 1;
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

function measureSingleRunUpdates(options: {
  readonly eventsPerRun: number;
  readonly runCount: number;
  readonly strictMode: boolean;
  readonly updates: number;
}): {
  readonly anyPropertyReads: number;
  readonly elementReads: number;
  readonly stableMapElementReads: number;
} {
  const runStatuses: TeamHubRunStatus[] = [];
  const unchangedCounter: ReadCounter = {
    anyPropertyReads: 0,
    elementReads: 0,
  };
  let activeRunEvents: TeamHubRuntimePresentationEventRecord[] = [];
  const baseMap: Record<
    string,
    readonly TeamHubRuntimePresentationEventRecord[]
  > = {};

  for (let i = 0; i < options.runCount; i += 1) {
    const status = makeRunStatus(i);
    runStatuses.push(status);
    const events: TeamHubRuntimePresentationEventRecord[] = [];
    for (let e = 1; e <= options.eventsPerRun; e += 1) {
      events.push(makeWorkingEvent(e));
    }
    if (i === 0) {
      activeRunEvents = events;
      baseMap[status.id] = activeRunEvents;
    } else {
      baseMap[status.id] = instrumentArray(events, unchangedCounter);
    }
  }

  const wrap = (
    eventsByRunStatusId: Readonly<
      Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
    >,
  ) => {
    const host = (
      <MemoryRouter>
        <McpMissingDiagnosisHost
          roomId="room_a"
          runStatuses={runStatuses}
          runtimePresentationEventsByRunStatusId={eventsByRunStatusId}
          tenantId="tenant_acme"
        />
      </MemoryRouter>
    );
    return options.strictMode ? <StrictMode>{host}</StrictMode> : host;
  };

  const { rerender, unmount } = render(wrap(baseMap));

  // Stable-map control: re-render with identical outer map reference.
  unchangedCounter.elementReads = 0;
  unchangedCounter.anyPropertyReads = 0;
  for (let u = 1; u <= options.updates; u += 1) {
    rerender(wrap(baseMap));
  }
  const stableMapElementReads = unchangedCounter.elementReads;

  // Main regression check: append one non-diagnostic status event to run 0
  // while replacing the outer map and preserving unchanged runs' array refs.
  unchangedCounter.elementReads = 0;
  unchangedCounter.anyPropertyReads = 0;
  for (let u = 1; u <= options.updates; u += 1) {
    activeRunEvents = [
      ...activeRunEvents,
      makeWorkingEvent(options.eventsPerRun + u),
    ];
    const nextMap: Record<
      string,
      readonly TeamHubRuntimePresentationEventRecord[]
    > = {
      ...baseMap,
      [runStatuses[0]!.id]: activeRunEvents,
    };
    rerender(wrap(nextMap));
  }

  const result = {
    anyPropertyReads: unchangedCounter.anyPropertyReads,
    elementReads: unchangedCounter.elementReads,
    stableMapElementReads,
  };
  unmount();
  return result;
}

describe("McpMissingDiagnosisHost per-run memoization read-count regression guard", () => {
  afterEach(() => {
    cleanup();
  });

  it("performs 0 reads on 19 unchanged runs across 80 single-run updates (single-pass and StrictMode)", () => {
    const singlePass = measureSingleRunUpdates({
      eventsPerRun: 100,
      runCount: 20,
      strictMode: false,
      updates: 80,
    });
    const strict = measureSingleRunUpdates({
      eventsPerRun: 100,
      runCount: 20,
      strictMode: true,
      updates: 80,
    });

    expect(singlePass).toEqual({
      anyPropertyReads: 0,
      elementReads: 0,
      stableMapElementReads: 0,
    });
    expect(strict).toEqual({
      anyPropertyReads: 0,
      elementReads: 0,
      stableMapElementReads: 0,
    });
  });

  it("performs 0 reads on 99 unchanged runs across 80 single-run updates (single-pass and StrictMode)", () => {
    const singlePass = measureSingleRunUpdates({
      eventsPerRun: 100,
      runCount: 100,
      strictMode: false,
      updates: 80,
    });
    const strict = measureSingleRunUpdates({
      eventsPerRun: 100,
      runCount: 100,
      strictMode: true,
      updates: 80,
    });

    expect(singlePass).toEqual({
      anyPropertyReads: 0,
      elementReads: 0,
      stableMapElementReads: 0,
    });
    expect(strict).toEqual({
      anyPropertyReads: 0,
      elementReads: 0,
      stableMapElementReads: 0,
    });
  });
});

describe("createRoomMcpDiagnosisSelector equivalence, eviction, and lifecycle", () => {
  afterEach(() => {
    cleanup();
  });

  function assertMatchesReference(
    selector: ReturnType<typeof createRoomMcpDiagnosisSelector>,
    input: SelectActiveRoomMcpDiagnosisInput,
  ) {
    const incremental = selector.select(input);
    const reference = selectActiveRoomMcpDiagnosis(input);
    expect(incremental).toEqual(reference);
    return incremental;
  }

  it("matches full reference scan across cross-run selection, append, out-of-order replay, and tie-breaking", () => {
    const selector = createRoomMcpDiagnosisSelector();
    const githubDiag = makeDegradedDiagnosis({
      retryable: false,
      servers: [
        {
          displayName: "GitHub",
          reason: "credentials_missing",
          serverId: "github",
        },
      ],
      settingsRoute: "/settings/services#github",
    });
    const linearDiag = makeDegradedDiagnosis({
      retryable: true,
      servers: [
        {
          displayName: "Linear",
          reason: "timeout",
          serverId: "linear",
        },
      ],
      settingsRoute: "/settings/services#linear",
    });
    const slackDiag = makeDegradedDiagnosis({
      retryable: true,
      servers: [
        {
          displayName: "Slack",
          reason: "policy_blocked",
          serverId: "slack",
        },
      ],
    });

    const runA1 = makeRunStatus(1, {
      agent: { display_name: "Nova", id: "actor_a", kind: "agent" },
      id: "run_status_a1",
      run_id: "run_a1",
      updated_at: "2026-12-26T10:00:00Z",
    });
    const runB1 = makeRunStatus(2, {
      agent: { display_name: "Orion", id: "actor_b", kind: "agent" },
      id: "run_status_b1",
      run_id: "run_b1",
      updated_at: "2026-12-26T10:01:00Z",
    });
    const runA2Tie = makeRunStatus(3, {
      agent: { display_name: "Nova", id: "actor_a", kind: "agent" },
      id: "run_status_a2",
      run_id: "run_a2",
      updated_at: "2026-12-26T10:00:00Z",
    });

    const eventsA1: TeamHubRuntimePresentationEventRecord[] = [
      makeDegradedEvent("2", githubDiag),
    ];
    let eventsB1: TeamHubRuntimePresentationEventRecord[] = [
      makeWorkingEvent("1"),
    ];

    // Step 1: Only Agent A degraded.
    const step1 = assertMatchesReference(selector, {
      roomId: "room_a",
      runStatuses: [runA1, runB1],
      runtimePresentationEventsByRunStatusId: {
        run_status_a1: eventsA1,
        run_status_b1: eventsB1,
      },
    });
    expect(step1?.servers.map((s) => s.server_id)).toEqual(["github"]);
    expect(step1?.retryable).toBe(false);

    // Step 2: Single-run append adds a newer retryable diagnosis on Agent B.
    eventsB1 = [...eventsB1, makeDegradedEvent("10", linearDiag)];
    const step2 = assertMatchesReference(selector, {
      roomId: "room_a",
      runStatuses: [runA1, runB1],
      runtimePresentationEventsByRunStatusId: {
        run_status_a1: eventsA1,
        run_status_b1: eventsB1,
      },
    });
    expect(step2?.servers.map((s) => s.server_id)).toEqual([
      "linear",
      "github",
    ]);
    expect(step2?.retryRunId).toBe("run_b1");
    expect(step2?.settingsRoute).toBe("/settings/services#linear");

    // Step 3: Out-of-order replay on Agent B inserts an earlier healthy event
    // ("5") after ordinal "10" in array order; BigInt ordinal sorting must keep
    // "10" as latest degraded.
    eventsB1 = [...eventsB1, makeHealthyEvent("5")];
    const step3 = assertMatchesReference(selector, {
      roomId: "room_a",
      runStatuses: [runA1, runB1],
      runtimePresentationEventsByRunStatusId: {
        run_status_a1: eventsA1,
        run_status_b1: eventsB1,
      },
    });
    expect(step3?.servers.map((s) => s.server_id)).toEqual([
      "linear",
      "github",
    ]);

    // Step 4: Out-of-order replay inserts a later healthy event ("20") before
    // ordinal "10" in array order; Agent B clears while Agent A remains active.
    eventsB1 = [makeHealthyEvent("20"), ...eventsB1];
    const step4 = assertMatchesReference(selector, {
      roomId: "room_a",
      runStatuses: [runA1, runB1],
      runtimePresentationEventsByRunStatusId: {
        run_status_a1: eventsA1,
        run_status_b1: eventsB1,
      },
    });
    expect(step4?.servers.map((s) => s.server_id)).toEqual(["github"]);
    expect(step4?.retryable).toBe(false);

    // Step 5: Same-timestamp tie-breaker for Agent A (run_status_a2 > run_status_a1)
    // with out-of-order stopped/completed ("12") arriving before stopped/failed ("4").
    const eventsA2: TeamHubRuntimePresentationEventRecord[] = [
      makeStoppedCompletedEvent("12"),
      makeStoppedFailureDegradedEvent("4", slackDiag),
    ];
    const step5 = assertMatchesReference(selector, {
      roomId: "room_a",
      runStatuses: [runA2Tie, runA1, runB1],
      runtimePresentationEventsByRunStatusId: {
        run_status_a1: eventsA1,
        run_status_a2: eventsA2,
        run_status_b1: eventsB1,
      },
    });
    expect(step5?.servers.map((s) => s.server_id)).toEqual(["slack"]);
    expect(step5?.retryRunStatusId).toBe("run_status_a2");

    // Step 6: Deleting run_status_a2 evicts it from cache and falls back to run_status_a1.
    const step6 = assertMatchesReference(selector, {
      roomId: "room_a",
      runStatuses: [runA1, runB1],
      runtimePresentationEventsByRunStatusId: {
        run_status_a1: eventsA1,
        run_status_b1: eventsB1,
      },
    });
    expect(step6?.servers.map((s) => s.server_id)).toEqual(["github"]);
    expect(selector.getCachedRunStatusIds()).toEqual([
      "run_status_a1",
      "run_status_b1",
    ]);

    // Step 7: Agent A completes via status flip without changing its empty run events.
    const runA3Completed = makeRunStatus(4, {
      agent: { display_name: "Nova", id: "actor_a", kind: "agent" },
      id: "run_status_a3",
      run_id: "run_a3",
      status: "active",
      updated_at: "2026-12-26T10:02:00Z",
    });
    const eventsA3Counter: ReadCounter = {
      anyPropertyReads: 0,
      elementReads: 0,
    };
    const eventsA3 = instrumentArray([makeWorkingEvent("1")], eventsA3Counter);
    assertMatchesReference(selector, {
      roomId: "room_a",
      runStatuses: [runA1, runA3Completed],
      runtimePresentationEventsByRunStatusId: {
        run_status_a1: eventsA1,
        run_status_a3: eventsA3,
      },
    });
    eventsA3Counter.elementReads = 0;
    eventsA3Counter.anyPropertyReads = 0;
    const step7Input: SelectActiveRoomMcpDiagnosisInput = {
      roomId: "room_a",
      runStatuses: [runA1, { ...runA3Completed, status: "completed" }],
      runtimePresentationEventsByRunStatusId: {
        run_status_a1: eventsA1,
        run_status_a3: eventsA3,
      },
    };
    const step7 = selector.select(step7Input);
    expect(eventsA3Counter.elementReads).toBe(0);
    expect(eventsA3Counter.anyPropertyReads).toBe(0);
    expect(step7).toEqual(selectActiveRoomMcpDiagnosis(step7Input));
    expect(step7).toBeNull();
  });

  it("actively evicts deleted runs in McpMissingDiagnosisHost and recomputes on re-add", () => {
    const githubDiag = makeDegradedDiagnosis({
      servers: [
        {
          displayName: "GitHub",
          reason: "start_failed",
          serverId: "github",
        },
      ],
    });
    const run0 = makeRunStatus(0, { id: "run_status_0", run_id: "run_0" });
    const run1 = makeRunStatus(1, { id: "run_status_1", run_id: "run_1" });

    const run1Counter: ReadCounter = {
      anyPropertyReads: 0,
      elementReads: 0,
    };
    const run1Proxy = instrumentArray(
      [makeDegradedEvent("1", githubDiag)],
      run1Counter,
    );
    const run0Events = [makeWorkingEvent("1")];

    const renderHost = (
      runStatuses: readonly TeamHubRunStatus[],
      eventsMap: Readonly<
        Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
      >,
    ) => (
      <StrictMode>
        <MemoryRouter>
          <McpMissingDiagnosisHost
            roomId="room_a"
            runStatuses={runStatuses}
            runtimePresentationEventsByRunStatusId={eventsMap}
            tenantId="tenant_acme"
          />
        </MemoryRouter>
      </StrictMode>
    );

    const { rerender } = render(
      renderHost([run0, run1], {
        run_status_0: run0Events,
        run_status_1: run1Proxy,
      }),
    );
    expect(
      screen.getByTestId("mcp-missing-diagnosis-bar").textContent,
    ).toContain("GitHub");

    // Delete run_status_1 -> diagnosis clears immediately and cache entry is evicted.
    run1Counter.elementReads = 0;
    run1Counter.anyPropertyReads = 0;
    rerender(renderHost([run0], { run_status_0: run0Events }));
    expect(screen.queryByTestId("mcp-missing-diagnosis-bar")).toBeNull();
    expect(run1Counter.elementReads).toBe(0);

    // Re-introduce run_status_1 with the SAME proxy reference -> must re-read
    // because the previous entry was genuinely evicted on deletion.
    rerender(
      renderHost([run0, run1], {
        run_status_0: run0Events,
        run_status_1: run1Proxy,
      }),
    );
    expect(
      screen.getByTestId("mcp-missing-diagnosis-bar").textContent,
    ).toContain("GitHub");
    expect(run1Counter.elementReads).toBeGreaterThan(0);
  });

  it("handles user dismiss and re-surfaces on a new diagnosis signature, then clears on runtime resolution", () => {
    const githubDiag = makeDegradedDiagnosis({
      servers: [
        {
          displayName: "GitHub",
          reason: "credentials_missing",
          serverId: "github",
        },
      ],
    });
    const linearDiag = makeDegradedDiagnosis({
      servers: [
        {
          displayName: "Linear",
          reason: "timeout",
          serverId: "linear",
        },
      ],
    });
    const run0 = makeRunStatus(0, { id: "run_status_0", run_id: "run_0" });

    const renderHost = (
      events: readonly TeamHubRuntimePresentationEventRecord[],
    ) => (
      <StrictMode>
        <MemoryRouter>
          <McpMissingDiagnosisHost
            roomId="room_a"
            runStatuses={[run0]}
            runtimePresentationEventsByRunStatusId={{ run_status_0: events }}
            tenantId="tenant_acme"
          />
        </MemoryRouter>
      </StrictMode>
    );

    const initialEvents = [makeDegradedEvent("1", githubDiag)];
    const { rerender } = render(renderHost(initialEvents));
    expect(
      screen.getByTestId("mcp-missing-diagnosis-bar").textContent,
    ).toContain("GitHub");

    // User dismisses current signature.
    fireEvent.click(screen.getByTestId("mcp-diagnosis-dismiss"));
    expect(screen.queryByTestId("mcp-missing-diagnosis-bar")).toBeNull();

    // Unrelated status append keeps the same signature dismissed.
    rerender(renderHost([...initialEvents, makeWorkingEvent("2")]));
    expect(screen.queryByTestId("mcp-missing-diagnosis-bar")).toBeNull();

    // New degraded diagnosis changes signature and surfaces again.
    const updatedEvents = [
      ...initialEvents,
      makeWorkingEvent("2"),
      makeDegradedEvent("3", linearDiag),
    ];
    rerender(renderHost(updatedEvents));
    expect(
      screen.getByTestId("mcp-missing-diagnosis-bar").textContent,
    ).toContain("Linear");

    // Runtime healthy resolution clears bar to 0 DOM nodes.
    rerender(renderHost([...updatedEvents, makeHealthyEvent("4")]));
    expect(screen.queryByTestId("mcp-missing-diagnosis-bar")).toBeNull();
  });

  it("clears cache across room switches (A -> B -> A) both with explicit roomId and inferred room_id", () => {
    const githubDiag = makeDegradedDiagnosis({
      servers: [
        {
          displayName: "GitHub",
          reason: "credentials_missing",
          serverId: "github",
        },
      ],
    });
    const linearDiag = makeDegradedDiagnosis({
      servers: [
        {
          displayName: "Linear",
          reason: "timeout",
          serverId: "linear",
        },
      ],
    });

    const runRoomA = makeRunStatus(0, {
      id: "run_status_shared_id",
      room_id: "room_a",
      run_id: "run_a",
    });
    const runRoomB = makeRunStatus(0, {
      id: "run_status_shared_id",
      room_id: "room_b",
      run_id: "run_b",
    });

    const roomACounter: ReadCounter = {
      anyPropertyReads: 0,
      elementReads: 0,
    };
    const roomAProxy = instrumentArray(
      [makeDegradedEvent("1", githubDiag)],
      roomACounter,
    );
    const roomBEvents = [makeDegradedEvent("1", linearDiag)];

    // Test with explicit roomId prop.
    const { rerender, unmount } = render(
      <StrictMode>
        <MemoryRouter>
          <McpMissingDiagnosisHost
            roomId="room_a"
            runStatuses={[runRoomA]}
            runtimePresentationEventsByRunStatusId={{
              run_status_shared_id: roomAProxy,
            }}
            tenantId="tenant_acme"
          />
        </MemoryRouter>
      </StrictMode>,
    );
    expect(
      screen.getByTestId("mcp-missing-diagnosis-bar").textContent,
    ).toContain("GitHub");

    // Dismiss in Room A, then switch to Room B -> must not bleed Room A dismissal or cache.
    fireEvent.click(screen.getByTestId("mcp-diagnosis-dismiss"));
    expect(screen.queryByTestId("mcp-missing-diagnosis-bar")).toBeNull();

    rerender(
      <StrictMode>
        <MemoryRouter>
          <McpMissingDiagnosisHost
            roomId="room_b"
            runStatuses={[runRoomB]}
            runtimePresentationEventsByRunStatusId={{
              run_status_shared_id: roomBEvents,
            }}
            tenantId="tenant_acme"
          />
        </MemoryRouter>
      </StrictMode>,
    );
    expect(
      screen.getByTestId("mcp-missing-diagnosis-bar").textContent,
    ).toContain("Linear");

    // Switch back to Room A with the SAME roomAProxy ref -> must re-read because
    // Room A's cache was cleared on room switch, and bar re-renders cleanly.
    roomACounter.elementReads = 0;
    rerender(
      <StrictMode>
        <MemoryRouter>
          <McpMissingDiagnosisHost
            roomId="room_a"
            runStatuses={[runRoomA]}
            runtimePresentationEventsByRunStatusId={{
              run_status_shared_id: roomAProxy,
            }}
            tenantId="tenant_acme"
          />
        </MemoryRouter>
      </StrictMode>,
    );
    expect(roomACounter.elementReads).toBeGreaterThan(0);
    expect(
      screen.getByTestId("mcp-missing-diagnosis-bar").textContent,
    ).toContain("GitHub");
    unmount();

    // Test implicit room switch (without roomId prop, matching room-chat-impl.tsx).
    const implicitCounter: ReadCounter = {
      anyPropertyReads: 0,
      elementReads: 0,
    };
    const implicitRoomAProxy = instrumentArray(
      [makeDegradedEvent("1", githubDiag)],
      implicitCounter,
    );
    const implicitRender = render(
      <StrictMode>
        <MemoryRouter>
          <McpMissingDiagnosisHost
            runStatuses={[runRoomA]}
            runtimePresentationEventsByRunStatusId={{
              run_status_shared_id: implicitRoomAProxy,
            }}
            tenantId="tenant_acme"
          />
        </MemoryRouter>
      </StrictMode>,
    );
    expect(
      screen.getByTestId("mcp-missing-diagnosis-bar").textContent,
    ).toContain("GitHub");

    implicitRender.rerender(
      <StrictMode>
        <MemoryRouter>
          <McpMissingDiagnosisHost
            runStatuses={[runRoomB]}
            runtimePresentationEventsByRunStatusId={{
              run_status_shared_id: roomBEvents,
            }}
            tenantId="tenant_acme"
          />
        </MemoryRouter>
      </StrictMode>,
    );
    expect(
      screen.getByTestId("mcp-missing-diagnosis-bar").textContent,
    ).toContain("Linear");

    implicitCounter.elementReads = 0;
    implicitRender.rerender(
      <StrictMode>
        <MemoryRouter>
          <McpMissingDiagnosisHost
            runStatuses={[runRoomA]}
            runtimePresentationEventsByRunStatusId={{
              run_status_shared_id: implicitRoomAProxy,
            }}
            tenantId="tenant_acme"
          />
        </MemoryRouter>
      </StrictMode>,
    );
    expect(implicitCounter.elementReads).toBeGreaterThan(0);
    expect(
      screen.getByTestId("mcp-missing-diagnosis-bar").textContent,
    ).toContain("GitHub");
  });

  it("clears retained per-run cache on unmount while surviving StrictMode simulated remount", async () => {
    const selector = createRoomMcpDiagnosisSelector();
    const run0 = makeRunStatus(0);
    const events = [makeWorkingEvent("1")];

    // StrictMode mount -> cleanup -> synchronous remount keeps cache warm.
    const cleanup1 = selector.mount();
    selector.select({
      roomId: "room_a",
      runStatuses: [run0],
      runtimePresentationEventsByRunStatusId: { [run0.id]: events },
    });
    expect(selector.getCachedRunStatusIds()).toEqual([run0.id]);

    cleanup1();
    const cleanup2 = selector.mount();
    await Promise.resolve();
    expect(selector.getCachedRunStatusIds()).toEqual([run0.id]);

    // Real unmount clears all cached entries after the microtask settles.
    cleanup2();
    await Promise.resolve();
    expect(selector.getCachedRunStatusIds()).toEqual([]);

    // Real component unmount + remount uses a fresh isolated cache.
    const counter: ReadCounter = { anyPropertyReads: 0, elementReads: 0 };
    const proxyEvents = instrumentArray(events, counter);
    const firstMount = render(
      <StrictMode>
        <MemoryRouter>
          <McpMissingDiagnosisHost
            roomId="room_a"
            runStatuses={[run0]}
            runtimePresentationEventsByRunStatusId={{ [run0.id]: proxyEvents }}
            tenantId="tenant_acme"
          />
        </MemoryRouter>
      </StrictMode>,
    );
    expect(counter.elementReads).toBeGreaterThan(0);
    firstMount.unmount();

    counter.elementReads = 0;
    render(
      <StrictMode>
        <MemoryRouter>
          <McpMissingDiagnosisHost
            roomId="room_a"
            runStatuses={[run0]}
            runtimePresentationEventsByRunStatusId={{ [run0.id]: proxyEvents }}
            tenantId="tenant_acme"
          />
        </MemoryRouter>
      </StrictMode>,
    );
    expect(counter.elementReads).toBeGreaterThan(0);
  });
});
