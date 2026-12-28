// @vitest-environment jsdom
import { fireEvent, render, screen, within } from "@testing-library/react";
import { StrictMode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  TeamHubRunStatus,
  TeamHubRuntimePresentationEventRecord,
} from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest } from "@/i18n/language";

const classifierStats = vi.hoisted(() => ({
  calls: 0,
  scannedRecords: 0,
  reset() {
    this.calls = 0;
    this.scannedRecords = 0;
  },
}));

vi.mock("./activity-ring-classifier", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./activity-ring-classifier")>();
  return {
    ...actual,
    deriveLiveActivityKindFromPresentationEvents: (
      records: Parameters<
        typeof actual.deriveLiveActivityKindFromPresentationEvents
      >[0],
    ) => {
      classifierStats.calls += 1;
      classifierStats.scannedRecords += Array.isArray(records)
        ? records.length
        : 0;
      return actual.deriveLiveActivityKindFromPresentationEvents(records);
    },
  };
});

import { AgentStreamingStatusDock } from "@/features/rooms/chat/agent-streaming-status-dock";

function makeRunStatus(
  overrides: Partial<TeamHubRunStatus> = {},
): TeamHubRunStatus {
  return {
    agent: {
      display_name: "Alpha",
      id: "agent-a",
      kind: "agent",
    },
    created_at: "2026-12-20T15:16:15.000Z",
    id: "run-status-a",
    replied: false,
    revision: 1,
    room_id: "room-1",
    run_id: "local-run-a",
    status: "active",
    updated_at: "2026-12-20T15:20:00.000Z",
    visibility_kind: "foreground",
    ...overrides,
  };
}

function makeRecord(
  ordinal: string,
  event: TeamHubRuntimePresentationEventRecord["event"],
  createdAt?: string,
): TeamHubRuntimePresentationEventRecord {
  return {
    event,
    event_ordinal: ordinal,
    segment_id: "segment-1",
    ...(createdAt ? { created_at: createdAt } : {}),
  };
}

function makeCommandStarted(
  ordinal: string,
  activityId: string,
  command: string,
  title = "Bash",
): TeamHubRuntimePresentationEventRecord {
  return makeRecord(
    ordinal,
    {
      activity_id: activityId,
      content: [
        {
          content: command,
          format: "code",
          label: "Command",
        },
      ],
      kind: "command",
      title,
      type: "activity.started",
    },
    "2026-12-20T15:20:02.000Z",
  );
}

function makeActivityFinished(
  ordinal: string,
  activityId: string,
  outcome: "succeeded" | "failed" | "canceled" = "succeeded",
): TeamHubRuntimePresentationEventRecord {
  return makeRecord(
    ordinal,
    {
      activity_id: activityId,
      outcome,
      type: "activity.finished",
    },
    "2026-12-20T15:20:03.000Z",
  );
}

/**
 * Builds 101 presentation event records for Run A: 50 completed command pairs
 * (100 records) plus 1 open Python command (record 101).
 */
function makeRunA101Events(): readonly TeamHubRuntimePresentationEventRecord[] {
  const records: TeamHubRuntimePresentationEventRecord[] = [];
  for (let i = 1; i <= 50; i += 1) {
    records.push(
      makeCommandStarted(
        String(i * 2 - 1),
        `act-a-hist-${i}`,
        `echo step-${i}`,
      ),
    );
    records.push(makeActivityFinished(String(i * 2), `act-a-hist-${i}`));
  }
  records.push(
    makeCommandStarted("101", "act-a-py-open", "python3 scripts/analyze.py"),
  );
  return records;
}

function makeRunBEvents(
  tick: number,
): readonly TeamHubRuntimePresentationEventRecord[] {
  const records: TeamHubRuntimePresentationEventRecord[] = [];
  for (let i = 1; i <= tick; i += 1) {
    records.push(
      makeCommandStarted(String(i * 2 - 1), `act-b-${i}`, `git status #${i}`),
    );
    if (i < tick) {
      records.push(makeActivityFinished(String(i * 2), `act-b-${i}`));
    }
  }
  return records;
}

function selectAgentFromDockMenu(agentName: string) {
  const trigger = screen.getByRole("button", { name: /^\d+ agents working$/i });
  fireEvent.click(trigger);
  const option = screen.getByRole("menuitem", {
    name: new RegExp(`^${agentName}\\b`),
  });
  fireEvent.click(option);
}

describe("AgentStreamingStatusDock activity ring cross-run memoization", () => {
  beforeEach(() => {
    classifierStats.reset();
  });

  afterEach(() => {
    resetLanguageForTest();
  });

  it("avoids re-classifying selected Run A (101 events) across 20 Run B updates that allocate new cross-run event maps", () => {
    const runA = makeRunStatus();
    const runB = makeRunStatus({
      agent: { display_name: "Beta", id: "agent-b", kind: "agent" },
      created_at: "2026-12-20T15:16:20.000Z",
      id: "run-status-b",
      run_id: "local-run-b",
    });
    const runStatuses = [runA, runB];
    const runAEvents = makeRunA101Events();
    expect(runAEvents).toHaveLength(101);

    const fixedNow = Date.parse("2026-12-20T15:20:10.000Z");

    const { rerender } = render(
      <StrictMode>
        <MemoryRouter>
          <AgentStreamingStatusDock
            now={fixedNow}
            runStatuses={runStatuses}
            runtimePresentationEventsByRunStatusId={{
              [runA.id]: runAEvents,
              [runB.id]: makeRunBEvents(1),
            }}
          />
        </MemoryRouter>
      </StrictMode>,
    );

    // Pin Run A through the real multi-agent dock selector.
    selectAgentFromDockMenu("Alpha");

    const dockEl = screen.getByTestId("agent-streaming-status-dock");
    expect(within(dockEl).getByTestId("dock-activity-ring")).toHaveAttribute(
      "data-activity-ring-state",
      "python",
    );

    // Reset counters after initial mount + selection, then stream 20 updates to Run B only.
    classifierStats.reset();

    for (let tick = 2; tick <= 21; tick += 1) {
      rerender(
        <StrictMode>
          <MemoryRouter>
            <AgentStreamingStatusDock
              now={fixedNow}
              runStatuses={runStatuses}
              runtimePresentationEventsByRunStatusId={{
                [runA.id]: runAEvents,
                [runB.id]: makeRunBEvents(tick),
              }}
            />
          </MemoryRouter>
        </StrictMode>,
      );
    }

    expect({
      calls: classifierStats.calls,
      scannedRecords: classifierStats.scannedRecords,
    }).toEqual({
      calls: 0,
      scannedRecords: 0,
    });
    expect(within(dockEl).getByTestId("dock-activity-ring")).toHaveAttribute(
      "data-activity-ring-state",
      "python",
    );
  });

  it("avoids re-classifying selected Run A (101 events) across 20 Run B updates in production single-pass rendering", () => {
    const runA = makeRunStatus();
    const runB = makeRunStatus({
      agent: { display_name: "Beta", id: "agent-b", kind: "agent" },
      created_at: "2026-12-20T15:16:20.000Z",
      id: "run-status-b",
      run_id: "local-run-b",
    });
    const runStatuses = [runA, runB];
    const runAEvents = makeRunA101Events();
    const fixedNow = Date.parse("2026-12-20T15:20:10.000Z");

    const { rerender } = render(
      <MemoryRouter>
        <AgentStreamingStatusDock
          now={fixedNow}
          runStatuses={runStatuses}
          runtimePresentationEventsByRunStatusId={{
            [runA.id]: runAEvents,
            [runB.id]: makeRunBEvents(1),
          }}
        />
      </MemoryRouter>,
    );

    selectAgentFromDockMenu("Alpha");
    const dockEl = screen.getByTestId("agent-streaming-status-dock");
    expect(within(dockEl).getByTestId("dock-activity-ring")).toHaveAttribute(
      "data-activity-ring-state",
      "python",
    );

    classifierStats.reset();

    for (let tick = 2; tick <= 21; tick += 1) {
      rerender(
        <MemoryRouter>
          <AgentStreamingStatusDock
            now={fixedNow}
            runStatuses={runStatuses}
            runtimePresentationEventsByRunStatusId={{
              [runA.id]: runAEvents,
              [runB.id]: makeRunBEvents(tick),
            }}
          />
        </MemoryRouter>,
      );
    }

    expect({
      calls: classifierStats.calls,
      scannedRecords: classifierStats.scannedRecords,
    }).toEqual({
      calls: 0,
      scannedRecords: 0,
    });
  });

  it("also keeps Run A classification at 0 calls when hovered (unpinned) across 20 Run B updates", () => {
    const runA = makeRunStatus();
    const runB = makeRunStatus({
      agent: { display_name: "Beta", id: "agent-b", kind: "agent" },
      created_at: "2026-12-20T15:16:20.000Z",
      id: "run-status-b",
      run_id: "local-run-b",
    });
    const runStatuses = [runA, runB];
    const runAEvents = makeRunA101Events();
    const fixedNow = Date.parse("2026-12-20T15:20:10.000Z");

    const { rerender } = render(
      <StrictMode>
        <MemoryRouter>
          <AgentStreamingStatusDock
            now={fixedNow}
            runStatuses={runStatuses}
            runtimePresentationEventsByRunStatusId={{
              [runA.id]: runAEvents,
              [runB.id]: makeRunBEvents(1),
            }}
          />
        </MemoryRouter>
      </StrictMode>,
    );

    const dockEl = screen.getByTestId("agent-streaming-status-dock");
    fireEvent.pointerEnter(dockEl);
    expect(within(dockEl).getByTestId("dock-activity-ring")).toHaveAttribute(
      "data-activity-ring-state",
      "python",
    );

    classifierStats.reset();

    for (let tick = 2; tick <= 21; tick += 1) {
      rerender(
        <StrictMode>
          <MemoryRouter>
            <AgentStreamingStatusDock
              now={fixedNow}
              runStatuses={runStatuses}
              runtimePresentationEventsByRunStatusId={{
                [runA.id]: runAEvents,
                [runB.id]: makeRunBEvents(tick),
              }}
            />
          </MemoryRouter>
        </StrictMode>,
      );
    }

    expect({
      calls: classifierStats.calls,
      scannedRecords: classifierStats.scannedRecords,
    }).toEqual({
      calls: 0,
      scannedRecords: 0,
    });
    expect(within(dockEl).getByTestId("dock-activity-ring")).toHaveAttribute(
      "data-activity-ring-state",
      "python",
    );
  });

  it("recomputes immediately when Run A appends a new event and when switching Run A <-> Run B", () => {
    const runA = makeRunStatus();
    const runB = makeRunStatus({
      agent: { display_name: "Beta", id: "agent-b", kind: "agent" },
      created_at: "2026-12-20T15:16:20.000Z",
      id: "run-status-b",
      run_id: "local-run-b",
    });
    const runStatuses = [runA, runB];
    const initialRunAEvents = [
      makeCommandStarted("1", "act-a-py", "python3 scripts/train.py"),
    ];
    const runBEvents = [makeCommandStarted("1", "act-b-sh", "pnpm test")];
    const fixedNow = Date.parse("2026-12-20T15:20:10.000Z");

    const { rerender } = render(
      <StrictMode>
        <MemoryRouter>
          <AgentStreamingStatusDock
            now={fixedNow}
            runStatuses={runStatuses}
            runtimePresentationEventsByRunStatusId={{
              [runA.id]: initialRunAEvents,
              [runB.id]: runBEvents,
            }}
          />
        </MemoryRouter>
      </StrictMode>,
    );

    const dockEl = screen.getByTestId("agent-streaming-status-dock");
    selectAgentFromDockMenu("Alpha");
    expect(within(dockEl).getByTestId("dock-activity-ring")).toHaveAttribute(
      "data-activity-ring-state",
      "python",
    );

    // Switch displayed target from Run A (python) to Run B (shell).
    classifierStats.reset();
    selectAgentFromDockMenu("Beta");
    expect(classifierStats.calls).toBeGreaterThan(0);
    expect(within(dockEl).getByTestId("dock-activity-ring")).toHaveAttribute(
      "data-activity-ring-state",
      "shell",
    );

    // Switch back from Run B (shell) to Run A (python).
    classifierStats.reset();
    selectAgentFromDockMenu("Alpha");
    expect(classifierStats.calls).toBeGreaterThan(0);
    expect(within(dockEl).getByTestId("dock-activity-ring")).toHaveAttribute(
      "data-activity-ring-state",
      "python",
    );

    // Append a new shell command to Run A -> must recompute immediately.
    const appendedRunAEvents = [
      ...initialRunAEvents,
      makeActivityFinished("2", "act-a-py"),
      makeCommandStarted("3", "act-a-sh", "git diff --stat"),
    ];
    classifierStats.reset();
    rerender(
      <StrictMode>
        <MemoryRouter>
          <AgentStreamingStatusDock
            now={fixedNow}
            runStatuses={runStatuses}
            runtimePresentationEventsByRunStatusId={{
              [runA.id]: appendedRunAEvents,
              [runB.id]: runBEvents,
            }}
          />
        </MemoryRouter>
      </StrictMode>,
    );
    expect(classifierStats.calls).toBeGreaterThan(0);
    expect(within(dockEl).getByTestId("dock-activity-ring")).toHaveAttribute(
      "data-activity-ring-state",
      "shell",
    );
  });

  it("tracks parallel shell/python switching and fallback when one sibling finishes", () => {
    const runA = makeRunStatus();
    const fixedNow = Date.parse("2026-12-20T15:20:10.000Z");

    const pyStart = makeCommandStarted(
      "1",
      "act-py-1",
      "uv run scripts/forecast.py",
    );
    const shStart = makeCommandStarted("2", "act-sh-1", "git status");
    const shEnd = makeActivityFinished("3", "act-sh-1");
    const pyEnd = makeActivityFinished("4", "act-py-1");

    const { rerender } = render(
      <StrictMode>
        <MemoryRouter>
          <AgentStreamingStatusDock
            now={fixedNow}
            runStatuses={[runA]}
            runtimePresentationEventsByRunStatusId={{
              [runA.id]: [pyStart],
            }}
          />
        </MemoryRouter>
      </StrictMode>,
    );

    const dockEl = screen.getByTestId("agent-streaming-status-dock");
    expect(within(dockEl).getByTestId("dock-activity-ring")).toHaveAttribute(
      "data-activity-ring-state",
      "python",
    );

    // Parallel shell tool starts while python is still running -> ring switches to shell.
    rerender(
      <StrictMode>
        <MemoryRouter>
          <AgentStreamingStatusDock
            now={fixedNow}
            runStatuses={[runA]}
            runtimePresentationEventsByRunStatusId={{
              [runA.id]: [pyStart, shStart],
            }}
          />
        </MemoryRouter>
      </StrictMode>,
    );
    expect(within(dockEl).getByTestId("dock-activity-ring")).toHaveAttribute(
      "data-activity-ring-state",
      "shell",
    );

    // Shell finishes while python is still open -> ring falls back to python.
    rerender(
      <StrictMode>
        <MemoryRouter>
          <AgentStreamingStatusDock
            now={fixedNow}
            runStatuses={[runA]}
            runtimePresentationEventsByRunStatusId={{
              [runA.id]: [pyStart, shStart, shEnd],
            }}
          />
        </MemoryRouter>
      </StrictMode>,
    );
    expect(within(dockEl).getByTestId("dock-activity-ring")).toHaveAttribute(
      "data-activity-ring-state",
      "python",
    );

    // Python finishes -> ring clears back to generic icon.
    rerender(
      <StrictMode>
        <MemoryRouter>
          <AgentStreamingStatusDock
            now={fixedNow}
            runStatuses={[runA]}
            runtimePresentationEventsByRunStatusId={{
              [runA.id]: [pyStart, shStart, shEnd, pyEnd],
            }}
          />
        </MemoryRouter>
      </StrictMode>,
    );
    expect(within(dockEl).queryByTestId("dock-activity-ring")).toBeNull();
  });

  it("clears on queued and stopped/settled transitions and resumes cleanly", () => {
    const runA = makeRunStatus();
    const fixedNow = Date.parse("2026-12-20T15:20:10.000Z");

    const pyStart = makeCommandStarted(
      "1",
      "act-py-1",
      "python3 scripts/worker.py",
    );
    const queuedEvent = makeRecord("2", {
      stage: "yielded",
      status: "queued",
      type: "status.changed",
    });
    const shStart = makeCommandStarted("3", "act-sh-2", "pnpm lint");
    const stoppedEvent = makeRecord("4", {
      outcome: "completed",
      status: "stopped",
      type: "status.changed",
    });

    const { rerender } = render(
      <StrictMode>
        <MemoryRouter>
          <AgentStreamingStatusDock
            now={fixedNow}
            runStatuses={[runA]}
            runtimePresentationEventsByRunStatusId={{
              [runA.id]: [pyStart],
            }}
          />
        </MemoryRouter>
      </StrictMode>,
    );

    const dockEl = screen.getByTestId("agent-streaming-status-dock");
    expect(within(dockEl).getByTestId("dock-activity-ring")).toHaveAttribute(
      "data-activity-ring-state",
      "python",
    );

    // Transition to queued -> ring clears.
    rerender(
      <StrictMode>
        <MemoryRouter>
          <AgentStreamingStatusDock
            now={fixedNow}
            runStatuses={[{ ...runA, queued: true }]}
            runtimePresentationEventsByRunStatusId={{
              [runA.id]: [pyStart, queuedEvent],
            }}
          />
        </MemoryRouter>
      </StrictMode>,
    );
    expect(within(dockEl).queryByTestId("dock-activity-ring")).toBeNull();

    // Resume with shell command -> ring updates to shell.
    rerender(
      <StrictMode>
        <MemoryRouter>
          <AgentStreamingStatusDock
            now={fixedNow}
            runStatuses={[runA]}
            runtimePresentationEventsByRunStatusId={{
              [runA.id]: [pyStart, queuedEvent, shStart],
            }}
          />
        </MemoryRouter>
      </StrictMode>,
    );
    expect(within(dockEl).getByTestId("dock-activity-ring")).toHaveAttribute(
      "data-activity-ring-state",
      "shell",
    );

    // Transition to stopped/settled -> ring clears and dock settles.
    rerender(
      <StrictMode>
        <MemoryRouter>
          <AgentStreamingStatusDock
            now={fixedNow}
            runStatuses={[{ ...runA, replied: true, status: "completed" }]}
            runtimePresentationEventsByRunStatusId={{
              [runA.id]: [pyStart, queuedEvent, shStart, stoppedEvent],
            }}
          />
        </MemoryRouter>
      </StrictMode>,
    );
    expect(screen.queryByTestId("dock-activity-ring")).toBeNull();
  });

  it("classifies historical replay accurately for both active and settled replays", () => {
    const runA = makeRunStatus();
    const fixedNow = Date.parse("2026-12-20T15:20:10.000Z");

    const replayedActiveEvents: readonly TeamHubRuntimePresentationEventRecord[] =
      [
        makeCommandStarted("1", "old-sh", "ls -la"),
        makeRecord("2", {
          outcome: "completed",
          status: "stopped",
          type: "status.changed",
        }),
        makeCommandStarted("3", "replay-sh", "git status"),
        makeActivityFinished("4", "replay-sh"),
        makeCommandStarted("5", "replay-py", "python3 scripts/replay.py"),
      ];

    const { rerender } = render(
      <StrictMode>
        <MemoryRouter>
          <AgentStreamingStatusDock
            now={fixedNow}
            runStatuses={[runA]}
            runtimePresentationEventsByRunStatusId={{
              [runA.id]: replayedActiveEvents,
            }}
          />
        </MemoryRouter>
      </StrictMode>,
    );

    const dockEl = screen.getByTestId("agent-streaming-status-dock");
    expect(within(dockEl).getByTestId("dock-activity-ring")).toHaveAttribute(
      "data-activity-ring-state",
      "python",
    );

    const replayedSettledEvents: readonly TeamHubRuntimePresentationEventRecord[] =
      [...replayedActiveEvents, makeActivityFinished("6", "replay-py")];

    rerender(
      <StrictMode>
        <MemoryRouter>
          <AgentStreamingStatusDock
            now={fixedNow}
            runStatuses={[runA]}
            runtimePresentationEventsByRunStatusId={{
              [runA.id]: replayedSettledEvents,
            }}
          />
        </MemoryRouter>
      </StrictMode>,
    );
    expect(within(dockEl).queryByTestId("dock-activity-ring")).toBeNull();
  });
});
