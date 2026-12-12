import { describe, expect, it, vi } from "vitest";

import { composeContextFeatures } from "../../../src/agent/agent-features/compose.js";
import type { FeatureSubmitResult } from "../../../src/agent/agent-features/contracts.js";
import type { FeatureTimers } from "../../../src/agent/agent-features/host-ports.js";
import {
  createTaskProgressFeature,
  createTaskProgressWakeHub,
  formatDuration,
  MAX_STALL_BACKOFF_MS,
  renderTaskProgressReminder,
  STALL_WATCHDOG_MS,
  TASK_PROGRESS_FEATURE_ID,
  type TaskProgressSnapshot,
} from "../../../src/agent/agent-features/task-progress/index.js";
import { encodeExecutionContextRef } from "../../../src/agent/executor/context-ref.js";
import type { Message } from "../../../src/agent/executor/types.js";
import { makeTestFeatureContext } from "./fixtures.js";

const MINUTE = 60_000;
const STALL = STALL_WATCHDOG_MS;
const CHECK = "task-progress.check";
const START = Date.parse("2026-11-04T08:00:00Z");

const iso = (ms: number) => new Date(ms).toISOString();

const running = (
  overrides: Partial<TaskProgressSnapshot["tasks"][number]> = {},
): TaskProgressSnapshot["tasks"][number] => ({
  task_id: "workitem_1",
  title: "Competitor report",
  status: "running",
  status_since: iso(START),
  pending_approvals: 0,
  ...overrides,
});

const setup = (
  options: {
    kind?: "meta" | "alter_ego";
    snapshot?: () => TaskProgressSnapshot | Promise<TaskProgressSnapshot>;
    busy?: () => boolean;
    followUp?: () => FeatureSubmitResult;
  } = {},
) => {
  let clock = START;
  let snapshot: () => TaskProgressSnapshot | Promise<TaskProgressSnapshot> =
    options.snapshot ?? (() => ({ live_foreground: false, tasks: [] }));
  const timers = { set: vi.fn(), clear: vi.fn() } satisfies FeatureTimers;
  const wakes = createTaskProgressWakeHub();
  const sent: Message[] = [];
  const background: Promise<unknown>[] = [];
  const read = vi.fn(async () => snapshot());
  const logger = { log: vi.fn(), child: vi.fn() };
  const { context } = makeTestFeatureContext({
    activeRunId: () => (options.busy?.() ? "run-1" : undefined),
    followUp: async (message) => {
      sent.push(message);
      return options.followUp?.() ?? { status: "accepted" };
    },
    ...(options.kind === "alter_ego"
      ? { ref: { kind: "alter_ego", agentId: "agent-1", taskId: "task-1" } }
      : {}),
  });
  const contextKey = encodeExecutionContextRef(context.ref);
  const composed = composeContextFeatures({
    context,
    features: [
      createTaskProgressFeature({
        client: { read },
        timers,
        wakes,
        trackBackground: (operation) => {
          background.push(operation);
        },
        logger,
        now: () => clock,
      }),
    ],
  });
  return {
    composed,
    contextKey,
    wakes,
    read,
    sent,
    logger,
    advance: (ms: number) => {
      clock += ms;
    },
    setSnapshot: (next: () => TaskProgressSnapshot) => {
      snapshot = next;
    },
    due: () => timers.set.mock.calls.at(-1)?.[2] as number | undefined,
    armedTimes: () => timers.set.mock.calls.length,
    fire: async () => {
      const due = timers.set.mock.calls.at(-1)?.[2] as number;
      clock = Math.max(clock, due);
      composed.onTimer(CHECK);
      await Promise.all(background.splice(0));
    },
  };
};

describe("task-progress feature (event-driven + 60m stall watchdog)", () => {
  it("matches only Meta Contexts", () => {
    expect(setup().composed.matched).toEqual([TASK_PROGRESS_FEATURE_ID]);
    expect(setup({ kind: "alter_ego" }).composed.matched).toEqual([]);
  });

  it("arms the 60m safety watchdog on bind and disarms when no tasks are active", async () => {
    const { composed, due, fire, read, sent, armedTimes } = setup();
    await composed.bindSources({ bootstrap: undefined as never });
    expect(due()).toBe(START + STALL);
    await fire();
    expect(read).toHaveBeenCalledWith("room-1", "agent-1", expect.anything());
    expect(sent).toEqual([]);
    expect(armedTimes()).toBe(1);
  });

  it("never wakes Meta for healthy running tasks making progress (eliminating 10m idle wakes)", async () => {
    let latestStepAt = START + 10 * MINUTE;
    const { composed, advance, fire, sent, due, setSnapshot } = setup();
    setSnapshot(() => ({
      live_foreground: false,
      agent_last_spoke_at: iso(START),
      tasks: [
        running({
          latest_step: {
            title: "Running build step",
            at: iso(latestStepAt),
          },
        }),
      ],
    }));
    await composed.bindSources({ bootstrap: undefined as never });
    // Even after 10m, 20m, 40m, 55m, no Meta wake is emitted.
    advance(25 * MINUTE);
    expect(sent).toHaveLength(0);
    // At 60m watchdog check, latest_step was at +10m (50m ago < 60m): still 0 Meta wakes.
    await fire();
    expect(sent).toHaveLength(0);
    expect(due()).toBe(latestStepAt + STALL);
    // Another progress step arrives before stall threshold: still 0 Meta wakes across 2+ hours.
    latestStepAt = START + 65 * MINUTE;
    await fire();
    expect(sent).toHaveLength(0);
    expect(due()).toBe(latestStepAt + STALL);
  });

  it("wakes Meta immediately on event-driven task.progress push when approval is needed and does not repeat unchanged", async () => {
    let pendingApprovals = 1;
    const { composed, contextKey, wakes, advance, fire, sent, logger } = setup({
      snapshot: () => ({
        live_foreground: false,
        agent_last_spoke_at: iso(START - 5 * MINUTE),
        tasks: [
          running({
            task_id: "workitem_2",
            title: "Mac r3 package",
            status: "waiting_for_approval",
            status_since: iso(START + 3 * MINUTE),
            pending_approvals: pendingApprovals,
          }),
        ],
      }),
    });
    await composed.bindSources({ bootstrap: undefined as never });
    advance(3 * MINUTE);
    // TeamHub pushes event-driven task.progress hint right when approval card opens.
    wakes.notify(contextKey);
    await fire();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.rawMessage).toContain("[Task approval needed]");
    expect(sent[0]!.rawMessage).toContain("1 approval pending");
    expect(logger.log).toHaveBeenCalledWith(
      "info",
      "task_progress.reminded",
      expect.objectContaining({ reason: "approval_needed", tasks: 1 }),
    );
    // A duplicate hint with the exact same pending approvals does NOT re-wake Meta.
    wakes.notify(contextKey);
    await fire();
    expect(sent).toHaveLength(1);
    // A new approval increases pending_approvals -> wakes Meta immediately again.
    pendingApprovals = 2;
    wakes.notify(contextKey);
    await fire();
    expect(sent).toHaveLength(2);
    expect(sent[1]!.rawMessage).toContain("2 approvals pending");
  });

  it("wakes Meta via safety watchdog after >= 60m with zero progress and backs off up to 4h while unchanged", async () => {
    const tasks = [running()];
    const { composed, fire, sent, due, setSnapshot, logger } = setup();
    setSnapshot(() => ({
      live_foreground: false,
      agent_last_spoke_at: iso(START),
      tasks,
    }));
    await composed.bindSources({ bootstrap: undefined as never });
    // At t = START + 60m with zero progress since START -> watchdog wakes Meta once.
    await fire();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.rawMessage).toContain("[Task stall watchdog]");
    expect(logger.log).toHaveBeenCalledWith(
      "info",
      "task_progress.reminded",
      expect.objectContaining({ reason: "stalled", wait_ms: STALL }),
    );
    // Next alert backs off to 2h (2 * STALL) while unchanged.
    const firstAlertAt = START + STALL;
    expect(due()).toBe(firstAlertAt + STALL);
    await fire(); // at firstAlertAt + 60m -> wait is 2h so still quiet
    expect(sent).toHaveLength(1);
    await fire(); // at firstAlertAt + 120m -> second stall alert (wait_ms = 2h)
    expect(sent).toHaveLength(2);
    expect(MAX_STALL_BACKOFF_MS).toBe(4 * STALL);
    // When new progress occurs, stall resets and healthy progress does not wake Meta.
    tasks[0] = running({
      latest_step: {
        title: "Resumed indexing",
        at: iso(firstAlertAt + 2 * STALL + 5 * MINUTE),
      },
    });
    await fire();
    expect(sent).toHaveLength(2);
  });

  it("never reminds while a Live call holds the foreground", async () => {
    const { composed, fire, sent, due, read } = setup({
      snapshot: () => ({ live_foreground: true, tasks: [] }),
    });
    await composed.bindSources({ bootstrap: undefined as never });
    await fire();
    expect(sent).toEqual([]);
    expect(due()).toBe(START + 2 * STALL);
    await fire();
    expect(read).toHaveBeenCalledTimes(2);
    expect(sent).toEqual([]);
  });

  it("waits for a busy Meta instead of steering into its Run", async () => {
    let busy = true;
    const { composed, fire, sent, due } = setup({
      busy: () => busy,
      snapshot: () => ({ live_foreground: false, tasks: [running()] }),
    });
    await composed.bindSources({ bootstrap: undefined as never });
    await fire();
    expect(sent).toEqual([]);
    expect(due()).toBe(START + STALL + MINUTE);
    busy = false;
    await fire();
    expect(sent).toHaveLength(1);
  });

  it("retries a failed read or a skipped submission after a minute", async () => {
    let fail = true;
    let skip = true;
    const { composed, fire, sent, due, logger } = setup({
      snapshot: () => {
        if (fail) throw new Error("TeamHub down");
        return { live_foreground: false, tasks: [running()] };
      },
      followUp: () =>
        skip ? { status: "skipped", reason: "stale" } : { status: "accepted" },
    });
    await composed.bindSources({ bootstrap: undefined as never });
    await fire();
    expect(logger.log).toHaveBeenCalledWith(
      "warn",
      "task_progress.read_failed",
      expect.objectContaining({ room_id: "room-1" }),
    );
    expect(due()).toBe(START + STALL + MINUTE);
    fail = false;
    await fire();
    expect(sent).toHaveLength(1);
    expect(due()).toBe(START + STALL + 2 * MINUTE);
    skip = false;
    await fire();
    expect(sent).toHaveLength(2);
  });

  it("ignores other timers and arms on a Run only when no check is pending", async () => {
    const { composed, read, armedTimes } = setup();
    composed.onTimer("context-restart.idle");
    expect(read).not.toHaveBeenCalled();
    composed.onRunTerminal({
      runId: "run",
      terminal: { type: "succeeded" },
    } as never);
    composed.onRunTerminal({
      runId: "run",
      terminal: { type: "succeeded" },
    } as never);
    expect(armedTimes()).toBe(1);
  });
});

describe("task-progress reminder text", () => {
  it("formats durations for reading", () => {
    expect(formatDuration(-5)).toBe("0s");
    expect(formatDuration(45_000)).toBe("45s");
    expect(formatDuration(12 * MINUTE)).toBe("12m");
    expect(formatDuration(125 * MINUTE)).toBe("2h5m");
  });

  it("renders approval_needed and stalled headers clearly", () => {
    expect(
      renderTaskProgressReminder(
        { live_foreground: false, tasks: [running()] },
        START,
        "approval_needed",
      ).split("\n")[0],
    ).toBe(
      "[Task approval needed] One or more delegated Tasks you coordinate need human approval, and you have not said anything in this Room yet. As of now:",
    );
    expect(
      renderTaskProgressReminder(
        { live_foreground: false, tasks: [running()] },
        START,
        "stalled",
      ).split("\n")[0],
    ).toBe(
      "[Task stall watchdog] One or more delegated Tasks you coordinate have shown no progress for at least 60m, and you have not said anything in this Room yet. As of now:",
    );
  });
});
