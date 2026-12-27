import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { StrictMode, useState, type ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { runStatusView } from "@/features/teamhub/run-status";
import { createRunStatusTransport } from "@/features/teamhub/run-status-transport";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubMessage,
  TeamHubRoomRunStatus,
  TeamHubRunStatus,
} from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import runtimeSlashZhCn from "@/i18n/locales/lingerx/runtime-slash.zh-CN.json";
import {
  acceptRoomMessages,
  createTestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";

import { TestRoomChrome } from "../room-chat.fixtures";
import { ThreadPanel } from "../thread-panel";
import { ActiveGoalBar } from "./active-goal-bar";
import { runtimeSlashMessages } from "./runtime-slash.messages";
import {
  buildSoftCancelGoalRequestBody,
  computeElapsedGoalSeconds,
  formatGoalElapsedDuration,
  parseGoalStartedAtMs,
  toActiveGoalRecord,
  useActiveGoalState,
  type UseActiveGoalStateInput,
} from "./use-active-goal-state";

const FORBIDDEN_GOAL_JARGON =
  /\b(?:git|worktree|project|daemon|acp|json-rpc|stop hook|steer|sse|runtime_directives|tui|stdin)\b/i;

function makeGoalRunStatus(
  overrides?: Partial<TeamHubRunStatus>,
): TeamHubRunStatus {
  return {
    agent: {
      display_name: "Antigravity",
      id: "agent-agy-1",
      kind: "agent",
    },
    created_at: "2026-12-27T01:00:00.000Z",
    goal_state: {
      objective: "Verify all regression tests and summarize results",
      started_at: "2026-12-27T01:00:00.000Z",
      status: "active",
      updated_at: "2026-12-27T01:00:00.000Z",
    },
    id: "run-goal-1",
    replied: false,
    revision: 1,
    room_id: "room-1",
    run_id: "run-goal-1",
    status: "active",
    updated_at: "2026-12-27T01:00:00.000Z",
    ...overrides,
  };
}

function makeMockClient(postImpl?: ReturnType<typeof vi.fn>): {
  readonly client: Pick<TeamHubClient, "api">;
  readonly postSpy: ReturnType<typeof vi.fn>;
} {
  const postSpy =
    postImpl ??
    vi.fn(async () => ({
      data: { id: "msg-soft-cancel-1" },
      error: undefined,
      response: new Response(null, { status: 201 }),
    }));
  return {
    client: {
      api: {
        POST: postSpy,
      } as unknown as TeamHubClient["api"],
    },
    postSpy,
  };
}

afterEach(() => {
  vi.useRealTimers();
  resetLanguageForTest();
});

describe("goal_state wire preservation", () => {
  it("preserves goal_state in runStatusView and agent_run.status_changed SSE events", async () => {
    const rawRun: TeamHubRoomRunStatus = {
      agent: {
        display_name: "Antigravity",
        id: "agent-agy-1",
        kind: "agent",
      },
      created_at: "2026-12-27T01:00:00.000Z",
      event_ordinal: 4,
      goal_state: {
        objective: "Ship PR 4 cleanly",
        started_at: "2026-12-27T01:00:00.000Z",
        status: "active",
        updated_at: "2026-12-27T01:00:10.000Z",
      },
      replied: false,
      room_id: "room-1",
      run_id: "run-goal-sse-1",
      status: "active",
      updated_at: "2026-12-27T01:00:10.000Z",
    };

    expect(runStatusView(rawRun).goal_state).toEqual(rawRun.goal_state);

    let signalListener: ((signal: unknown) => void) | undefined;
    const snapshots: TeamHubRunStatus[][] = [];
    const transport = createRunStatusTransport({
      client: {
        listRoomRunStatuses: vi.fn(async () => ({ items: [] })),
      },
      events: {
        subscribeSignals: (listener) => {
          signalListener = listener as (signal: unknown) => void;
          return () => undefined;
        },
      },
    });

    const unsubscribe = transport.subscribe({
      onCollection: (runs) => snapshots.push(runs),
      onSessionExpired: vi.fn(),
      roomId: "room-1",
    });

    await waitFor(() => expect(snapshots.length).toBeGreaterThanOrEqual(1));

    signalListener?.({
      event: {
        event_id: "evt-1",
        event_type: "agent_run.status_changed",
        occurred_at: "2026-12-27T01:00:10.000Z",
        payload: {
          kind: "agent_run.status_changed",
          run: rawRun,
        },
        room_id: "room-1",
        room_seq: 12,
        tenant_id: "tenant-1",
      },
      type: "room.event",
    });

    const latest = snapshots.at(-1) ?? [];
    expect(latest).toHaveLength(1);
    expect(latest[0]?.goal_state).toEqual({
      objective: "Ship PR 4 cleanly",
      started_at: "2026-12-27T01:00:00.000Z",
      status: "active",
      updated_at: "2026-12-27T01:00:10.000Z",
    });

    unsubscribe();
  });
});

describe("Active Goal timing & soft-cancel wire contract helpers", () => {
  it("clamps future and invalid started_at timestamps to 00m 00s and formats hours cleanly", () => {
    const nowMs = Date.parse("2026-12-27T01:00:00.000Z");
    const futureMs = parseGoalStartedAtMs(
      "2026-12-27T01:00:15.000Z",
      undefined,
      nowMs,
    );
    expect(computeElapsedGoalSeconds(futureMs, nowMs)).toBe(0);
    expect(
      formatGoalElapsedDuration(computeElapsedGoalSeconds(futureMs, nowMs)),
    ).toBe("00m 00s");

    const invalidMs = parseGoalStartedAtMs(
      "not-a-timestamp",
      "also-bad",
      nowMs,
    );
    expect(invalidMs).toBe(nowMs);
    expect(formatGoalElapsedDuration(-99)).toBe("00m 00s");
    expect(formatGoalElapsedDuration(42)).toBe("00m 42s");
    expect(formatGoalElapsedDuration(12 * 60 + 8)).toBe("12m 08s");
    expect(formatGoalElapsedDuration(3600 + 4 * 60 + 12)).toBe("1h 04m 12s");
  });

  it("strictly omits runtime_directives from soft-cancel steer payloads in direct, room, and thread scopes", () => {
    const directPayload = buildSoftCancelGoalRequestBody({
      agentActorId: "agent-agy-1",
      agentName: "Antigravity",
      instructionText: "Please wrap up and stop the current goal gracefully.",
      roomKind: "direct",
      tenantId: "tenant-1",
    });
    expect(directPayload.delivery_mode).toBe("steer");
    expect(directPayload.cancel_goal).toBe(true);
    expect("runtime_directives" in directPayload).toBe(false);
    expect(directPayload.runtime_directives).toBeUndefined();
    expect(directPayload.raw_message).toBe(
      "Please wrap up and stop the current goal gracefully.",
    );

    const groupPayload = buildSoftCancelGoalRequestBody({
      agentActorId: "agent-agy-1",
      agentName: "Antigravity",
      instructionText: "Please wrap up and stop the current goal gracefully.",
      roomKind: "room",
      tenantId: "tenant-1",
    });
    expect(groupPayload.delivery_mode).toBe("steer");
    expect(groupPayload.cancel_goal).toBe(true);
    expect("runtime_directives" in groupPayload).toBe(false);
    expect(groupPayload.runtime_directives).toBeUndefined();
    expect(groupPayload.raw_message).toContain("@Antigravity");
    expect(
      groupPayload.segments.some(
        (segment) =>
          segment.type === "reference" &&
          segment.target_type === "agent" &&
          segment.target === "agent-agy-1",
      ),
    ).toBe(true);

    const threadPayload = buildSoftCancelGoalRequestBody({
      agentActorId: "agent-agy-1",
      agentName: "Antigravity",
      instructionText: "Please wrap up and stop the current goal gracefully.",
      roomKind: "thread",
      tenantId: "tenant-1",
    });
    expect(threadPayload.delivery_mode).toBe("steer");
    expect(threadPayload.cancel_goal).toBe(true);
    expect("runtime_directives" in threadPayload).toBe(false);
    expect(threadPayload.runtime_directives).toBeUndefined();
    expect(
      threadPayload.segments.some(
        (segment) =>
          segment.type === "reference" &&
          segment.target_type === "agent" &&
          segment.target === "agent-agy-1",
      ),
    ).toBe(true);
  });
});

describe("ActiveGoalBar UI, timer, voice safety & zh-CN localization", () => {
  it("renders objective, ticks tabular-nums timer every second, has zero pulsing classes, and enforces voice risk attributes", () => {
    vi.useFakeTimers();
    const baseNow = Date.parse("2026-12-27T01:00:42.000Z");
    vi.setSystemTime(baseNow);

    render(
      <ActiveGoalBar
        activeGoal={{
          agentActorId: "agent-agy-1",
          agentName: "Antigravity",
          objective: "Audit release readiness",
          runId: "run-goal-1",
          startedAtMs: Date.parse("2026-12-27T01:00:00.000Z"),
          status: "active",
        }}
        errorNotice={null}
        forceStopEscalated={false}
        forceStopPending={false}
        onDismissError={vi.fn()}
        onDismissTerminal={vi.fn()}
        onForceStop={vi.fn()}
        onSoftCancel={vi.fn()}
        showForceStop
        softCancelPending={false}
      />,
    );

    const bar = screen.getByTestId("active-goal-bar");
    expect(bar).toBeVisible();
    expect(screen.getByTestId("active-goal-status")).toHaveTextContent(
      "Goal in progress",
    );
    expect(screen.getByTestId("active-goal-objective")).toHaveTextContent(
      "Audit release readiness",
    );

    const timer = screen.getByTestId("active-goal-elapsed");
    expect(timer).toHaveTextContent("00m 42s");
    expect(timer).toHaveClass("tabular-nums", "font-mono");
    // Screen-reader politeness: timer must NOT live inside role="status" / aria-live.
    expect(timer.closest('[role="status"]')).toBeNull();
    expect(timer.closest("[aria-live]")).toBeNull();

    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    expect(timer).toHaveTextContent("00m 44s");

    // Zero pulsing classes anywhere in the bar.
    expect(bar.innerHTML).not.toMatch(/animate-ping|animate-pulse/);

    // Voice UI Bridge safety markers.
    const stopBtn = screen.getByTestId("active-goal-stop-button");
    const forceBtn = screen.getByTestId("active-goal-force-stop-button");
    expect(stopBtn).toHaveAttribute("data-voice-risk", "never");
    expect(forceBtn).toHaveAttribute("data-voice-risk", "never");
  });

  it("clamps future started_at to 00m 00s and marks terminal/error dismiss buttons with data-voice-close without data-voice-risk", () => {
    vi.useFakeTimers();
    const baseNow = Date.parse("2026-12-27T01:00:00.000Z");
    vi.setSystemTime(baseNow);

    const { rerender } = render(
      <ActiveGoalBar
        activeGoal={{
          agentActorId: "agent-agy-1",
          agentName: "Antigravity",
          objective: "Future clock skew check",
          runId: "run-skew-1",
          startedAtMs: Date.parse("2026-12-27T01:00:10.000Z"),
          status: "active",
        }}
        errorNotice="Could not ask the assistant to stop right now."
        forceStopPending={false}
        onDismissError={vi.fn()}
        onDismissTerminal={vi.fn()}
        onForceStop={vi.fn()}
        onSoftCancel={vi.fn()}
        showForceStop={false}
        softCancelPending={false}
      />,
    );

    expect(screen.getByTestId("active-goal-elapsed")).toHaveTextContent(
      "00m 00s",
    );
    const errorDismiss = screen.getByTestId("active-goal-error-dismiss");
    expect(errorDismiss).toHaveAttribute("data-voice-close", "");
    expect(errorDismiss).not.toHaveAttribute("data-voice-risk");

    rerender(
      <ActiveGoalBar
        activeGoal={{
          agentActorId: "agent-agy-1",
          agentName: "Antigravity",
          objective: "Completed task",
          runId: "run-skew-1",
          startedAtMs: Date.parse("2026-12-27T01:00:00.000Z"),
          status: "completed",
        }}
        errorNotice={null}
        forceStopPending={false}
        onDismissError={vi.fn()}
        onDismissTerminal={vi.fn()}
        onForceStop={vi.fn()}
        onSoftCancel={vi.fn()}
        showForceStop={false}
        softCancelPending={false}
      />,
    );

    expect(screen.getByTestId("active-goal-status")).toHaveTextContent(
      "Goal completed",
    );
    expect(screen.queryByTestId("active-goal-elapsed")).toBeNull();
    // 1s timer interval is cleared immediately upon non-active transition.
    expect(vi.getTimerCount()).toBe(0);

    const dismissBtn = screen.getByTestId("active-goal-dismiss-button");
    expect(dismissBtn).toHaveAttribute("data-voice-close", "");
    expect(dismissBtn).not.toHaveAttribute("data-voice-risk");
  });

  it("localizes all Active Goal Bar copy into zh-CN from the isolated shard with zero jargon", async () => {
    const zh = runtimeSlashZhCn.runtimeSlashLingerx as Record<string, string>;
    for (const key of Object.keys(runtimeSlashMessages)) {
      if (!key.startsWith("goal")) continue;
      expect(zh[key], `Missing zh-CN translation for ${key}`).toBeDefined();
      expect(zh[key]).not.toMatch(FORBIDDEN_GOAL_JARGON);
    }

    await setLanguage("zh-CN");
    const { rerender } = render(
      <ActiveGoalBar
        activeGoal={{
          agentActorId: "agent-agy-1",
          agentName: "Antigravity",
          objective: zh.cmdGoalDescription!,
          runId: "run-zh-1",
          startedAtMs: Date.now() - 5_000,
          status: "active",
        }}
        errorNotice={null}
        forceStopPending={false}
        onDismissError={vi.fn()}
        onDismissTerminal={vi.fn()}
        onForceStop={vi.fn()}
        onSoftCancel={vi.fn()}
        showForceStop={false}
        softCancelPending={false}
      />,
    );

    expect(screen.getByTestId("active-goal-status")).toHaveTextContent(
      zh.goalStatusActive!,
    );
    expect(screen.getByTestId("active-goal-stop-button")).toHaveTextContent(
      zh.goalStopAction!,
    );

    rerender(
      <ActiveGoalBar
        activeGoal={{
          agentActorId: "agent-agy-1",
          agentName: "Antigravity",
          objective: zh.cmdGoalDescription!,
          runId: "run-zh-1",
          startedAtMs: Date.now() - 5_000,
          status: "active",
        }}
        errorNotice={null}
        forceStopPending={false}
        onDismissError={vi.fn()}
        onDismissTerminal={vi.fn()}
        onForceStop={vi.fn()}
        onSoftCancel={vi.fn()}
        showForceStop
        softCancelPending
      />,
    );

    expect(screen.getByTestId("active-goal-status")).toHaveTextContent(
      zh.goalStatusWrappingUp!,
    );
    expect(
      screen.getByTestId("active-goal-force-stop-button"),
    ).toHaveTextContent(zh.goalForceStopAction!);
  });
});

describe("useActiveGoalState lifecycle, two-tier cancellation & cross-scope safety", () => {
  it("does not render a stale completed or cancelled bar on initial page load", () => {
    const { client } = makeMockClient();
    const { result } = renderHook(() =>
      useActiveGoalState({
        client,
        roomId: "room-1",
        roomKind: "direct",
        runStatuses: [
          makeGoalRunStatus({
            goal_state: {
              objective: "Old completed goal",
              started_at: "2026-12-26T10:00:00.000Z",
              status: "completed",
              updated_at: "2026-12-26T10:05:00.000Z",
            },
            status: "completed",
          }),
        ],
        tenantId: "tenant-1",
      }),
    );

    expect(result.current.activeGoal).toBeNull();
  });

  it("handles two-tier soft-cancel steer (strictly omitting runtime_directives), double-click guard, 15s escalation, force-stop, and terminal transitions", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-12-27T01:01:00.000Z"));

    const { client, postSpy } = makeMockClient();
    const cancelRoomRun = vi.fn(async () => ({
      agent_actor_id: "agent-agy-1",
      message_ids: ["msg-1"],
      run_id: "run-goal-1",
      status: "cancel_requested" as const,
    }));

    function Harness() {
      const [runs, setRuns] = useState<TeamHubRunStatus[]>([
        makeGoalRunStatus(),
      ]);
      const goal = useActiveGoalState({
        cancelRoomRun,
        client,
        roomId: "room-1",
        roomKind: "direct",
        runStatuses: runs,
        tenantId: "tenant-1",
      });
      return (
        <div>
          <ActiveGoalBar
            activeGoal={goal.activeGoal}
            errorNotice={goal.errorNotice}
            forceStopEscalated={goal.forceStopEscalated}
            forceStopPending={goal.forceStopPending}
            onDismissError={goal.dismissErrorNotice}
            onDismissTerminal={goal.dismissTerminalState}
            onForceStop={goal.requestForceStop}
            onSoftCancel={goal.requestSoftCancel}
            showForceStop={goal.showForceStop}
            softCancelPending={goal.softCancelPending}
          />
          <button
            data-testid="simulate-cancelled"
            onClick={() =>
              setRuns([
                makeGoalRunStatus({
                  goal_state: {
                    objective:
                      "Verify all regression tests and summarize results",
                    started_at: "2026-12-27T01:00:00.000Z",
                    status: "cancelled",
                    updated_at: "2026-12-27T01:01:20.000Z",
                  },
                  status: "aborted",
                }),
              ])
            }
            type="button"
          >
            cancel
          </button>
          <button
            data-testid="simulate-new-active"
            onClick={() =>
              setRuns([
                makeGoalRunStatus({
                  id: "run-goal-2",
                  run_id: "run-goal-2",
                  goal_state: {
                    objective: "Second active goal",
                    started_at: "2026-12-27T01:02:00.000Z",
                    status: "active",
                    updated_at: "2026-12-27T01:02:00.000Z",
                  },
                }),
              ])
            }
            type="button"
          >
            new-active
          </button>
          <button
            data-testid="simulate-completed"
            onClick={() =>
              setRuns([
                makeGoalRunStatus({
                  id: "run-goal-2",
                  run_id: "run-goal-2",
                  goal_state: {
                    objective: "Second active goal",
                    started_at: "2026-12-27T01:02:00.000Z",
                    status: "completed",
                    updated_at: "2026-12-27T01:03:00.000Z",
                  },
                  status: "completed",
                }),
              ])
            }
            type="button"
          >
            complete
          </button>
        </div>
      );
    }

    render(<Harness />);

    const stopBtn = screen.getByTestId("active-goal-stop-button");
    expect(screen.queryByTestId("active-goal-force-stop-button")).toBeNull();

    // Double-click fires only ONE soft-cancel steer request.
    fireEvent.click(stopBtn);
    fireEvent.click(stopBtn);

    expect(postSpy).toHaveBeenCalledTimes(1);
    const [path, options] = postSpy.mock.calls[0]!;
    expect(path).toBe("/v0/rooms/{roomId}/messages");
    const payload = (options as { body: Record<string, unknown> }).body;
    expect(payload.delivery_mode).toBe("steer");
    expect(payload.cancel_goal).toBe(true);
    expect("runtime_directives" in payload).toBe(false);
    expect(payload.runtime_directives).toBeUndefined();

    // UI immediately transitions to Wrapping up... and reveals Force stop.
    expect(screen.getByTestId("active-goal-status")).toHaveTextContent(
      "Wrapping up…",
    );
    expect(stopBtn).toBeDisabled();
    expect(stopBtn).toHaveAttribute("aria-busy", "true");
    const forceBtn = screen.getByTestId("active-goal-force-stop-button");
    expect(forceBtn).toBeVisible();
    expect(forceBtn).toHaveAttribute("data-escalated", "false");

    // After 15s while still wrapping up, Force stop escalates gently.
    act(() => {
      vi.advanceTimersByTime(15_000);
    });
    expect(forceBtn).toHaveAttribute("data-escalated", "true");

    // Clicking Force stop invokes cancelRoomRun exactly once.
    fireEvent.click(forceBtn);
    fireEvent.click(forceBtn);
    expect(cancelRoomRun).toHaveBeenCalledTimes(1);
    expect(cancelRoomRun).toHaveBeenCalledWith(
      "run-goal-1",
      expect.any(String),
    );

    // Transition to cancelled shows Goal stopped and stops interval.
    fireEvent.click(screen.getByTestId("simulate-cancelled"));
    expect(screen.getByTestId("active-goal-status")).toHaveTextContent(
      "Goal stopped",
    );
    expect(screen.queryByTestId("active-goal-elapsed")).toBeNull();

    // Dismissing hides the bar cleanly.
    fireEvent.click(screen.getByTestId("active-goal-dismiss-button"));
    expect(screen.queryByTestId("active-goal-bar")).toBeNull();

    // Starting a new goal and completing it shows Goal completed.
    fireEvent.click(screen.getByTestId("simulate-new-active"));
    expect(screen.getByTestId("active-goal-status")).toHaveTextContent(
      "Goal in progress",
    );
    fireEvent.click(screen.getByTestId("simulate-completed"));
    expect(screen.getByTestId("active-goal-status")).toHaveTextContent(
      "Goal completed",
    );
  });

  it("isolates in-flight soft-cancel and force-stop failures across room, tenant, and thread switches", async () => {
    let rejectSoftCancel: ((reason?: unknown) => void) | undefined;
    const postSpy = vi.fn(
      () =>
        new Promise((_, reject) => {
          rejectSoftCancel = reject;
        }),
    );
    const { client } = makeMockClient(postSpy);

    let rejectForceStop: ((reason?: unknown) => void) | undefined;
    const cancelRoomRun = vi.fn(
      () =>
        new Promise<never>((_, reject) => {
          rejectForceStop = reject;
        }),
    );

    const { rerender, result } = renderHook(
      (props: UseActiveGoalStateInput) => useActiveGoalState(props),
      {
        initialProps: {
          cancelRoomRun,
          client,
          roomId: "room-a",
          roomKind: "direct" as const,
          runStatuses: [makeGoalRunStatus({ room_id: "room-a" })],
          tenantId: "tenant-1",
          threadRootMessageId: "root-1",
        },
      },
    );

    act(() => {
      result.current.requestSoftCancel();
    });
    expect(result.current.softCancelPending).toBe(true);

    act(() => {
      result.current.requestForceStop();
    });
    expect(result.current.forceStopPending).toBe(true);

    // Switch room while both mutations are in flight.
    rerender({
      cancelRoomRun,
      client,
      roomId: "room-b",
      roomKind: "direct" as const,
      runStatuses: [],
      tenantId: "tenant-1",
      threadRootMessageId: "root-1",
    });

    expect(result.current.activeGoal).toBeNull();
    expect(result.current.softCancelPending).toBe(false);
    expect(result.current.forceStopPending).toBe(false);
    expect(result.current.errorNotice).toBeNull();

    // Settle both old-room failures: must NOT leak into room-b.
    await act(async () => {
      rejectSoftCancel?.(
        new TeamHubError({
          code: "INTERNAL",
          message: "Stale room A soft-cancel error",
          status: 500,
        }),
      );
      rejectForceStop?.(
        new TeamHubError({
          code: "INTERNAL",
          message: "Stale room A force-stop error",
          status: 500,
        }),
      );
      await Promise.resolve();
    });

    expect(result.current.errorNotice).toBeNull();
    expect(result.current.softCancelPending).toBe(false);
    expect(result.current.forceStopPending).toBe(false);
  });

  it("guards non-string goal_state.objective and null agent in toActiveGoalRecord and useActiveGoalState under StrictMode", () => {
    const nowMs = Date.parse("2026-12-27T01:05:00.000Z");
    const nestedObjectiveRun = makeGoalRunStatus({
      goal_state: {
        objective: { nested: "bad" } as unknown as string,
        started_at: "2026-12-27T01:00:00.000Z",
        status: "active",
      },
    });
    const nullObjectiveAndAgentRun = makeGoalRunStatus({
      agent: null as unknown as TeamHubRunStatus["agent"],
      goal_state: {
        objective: null as unknown as string,
        status: "active",
      },
      id: "run-null-agent-goal",
      run_id: "run-null-agent-goal",
    });

    expect(toActiveGoalRecord(nestedObjectiveRun, nowMs)).toMatchObject({
      agentActorId: "agent-agy-1",
      agentName: "Antigravity",
      objective: "",
      runId: "run-goal-1",
      status: "active",
    });
    expect(toActiveGoalRecord(nullObjectiveAndAgentRun, nowMs)).toMatchObject({
      agentActorId: "",
      agentName: "",
      objective: "",
      runId: "run-null-agent-goal",
      status: "active",
    });

    const { client } = makeMockClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <StrictMode>{children}</StrictMode>
    );
    const { rerender, result } = renderHook(
      (props: { readonly runStatuses: readonly TeamHubRunStatus[] }) =>
        useActiveGoalState({
          client,
          roomId: "room-1",
          roomKind: "direct",
          runStatuses: props.runStatuses,
          tenantId: "tenant-1",
        }),
      {
        initialProps: {
          runStatuses: [
            null as unknown as TeamHubRunStatus,
            nestedObjectiveRun,
          ],
        },
        wrapper,
      },
    );

    expect(result.current.activeGoal).toMatchObject({
      objective: "",
      runId: "run-goal-1",
      status: "active",
    });

    rerender({
      runStatuses: [
        makeGoalRunStatus({
          goal_state: {
            objective: ["not-a-string"] as unknown as string,
            status: "completed",
          },
          status: "completed",
        }),
      ],
    });
    expect(result.current.activeGoal).toMatchObject({
      objective: "",
      runId: "run-goal-1",
      status: "completed",
    });
  });
});

describe("ThreadPanel slash command & Active Goal parity", () => {
  it("supports Antigravity `/` menu, lossless prefix insertion, runtime_directives submit, Layer 3 interception, and Active Goal soft-cancel", async () => {
    const runtime = createTestTeamHubRuntime();
    acceptRoomMessages(runtime);

    const agyAgentId = "agent-agy-thread";
    const threadRoomId = "room-thread-agy-1";
    const parentRoomId = "room-all";

    runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", () => ({
      items: [
        {
          actor: {
            display_name: "Antigravity",
            id: agyAgentId,
            kind: "agent",
            tenant_id: "tenant-northstar",
          },
          agent_type: "general",
          configuration_revision: 1,
          created_at: "2026-12-26T00:00:00Z",
          created_by: {
            display_name: "Jenny",
            id: "actor-jenny",
            kind: "human",
            tenant_id: "tenant-northstar",
          },
          runtime: {
            model: "gemini-4-neon",
            placement: {
              computer_id: "comp-1",
              runtime_type: "antigravity",
              type: "local",
            },
          },
          status: "active",
          tenant_id: "tenant-northstar",
          visibility_scope: "workspace",
        },
      ],
      page: { has_more: false },
    }));

    runtime.server.on("GET", "/v0/rooms/{roomId}/members", ({ params }) => ({
      items: [
        {
          actor: {
            display_name: "Jenny",
            id: "actor-jenny",
            kind: "human",
            tenant_id: "tenant-northstar",
          },
          joined_at: "2026-12-26T00:00:00Z",
          role: "owner",
          room_id: params.roomId,
        },
        {
          actor: {
            display_name: "Antigravity",
            id: agyAgentId,
            kind: "agent",
            tenant_id: "tenant-northstar",
          },
          joined_at: "2026-12-26T00:00:00Z",
          role: "member",
          room_id: params.roomId,
        },
      ],
      page: { has_more: false },
    }));

    runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
      items: [
        {
          computer_id: "comp-1",
          display_name: "Mac mini",
          runtimes: [
            {
              available_commands: [
                { name: "goal", description: "Autonomous goal mode" },
                { name: "plan", description: "Draft plan first" },
              ],
              models: [],
              status: "ready",
              type: "antigravity",
            },
          ],
          status: "online",
          upgrade_required: false,
          workspace_grants: [],
        },
      ],
      page: { has_more: false },
    }));

    runtime.server.on("GET", "/v0/rooms/{roomId}/messages", ({ params }) => {
      if (params.roomId === threadRoomId) {
        return { items: [], page: { has_more: false }, snapshot_room_seq: 0 };
      }
      return { items: [], page: { has_more: false }, snapshot_room_seq: 0 };
    });

    runtime.server.on(
      "GET",
      "/v0/rooms/{roomId}/run-statuses",
      ({ params }) => {
        if (params.roomId === threadRoomId) {
          return {
            items: [
              {
                agent: {
                  display_name: "Antigravity",
                  id: agyAgentId,
                  kind: "agent",
                  tenant_id: "tenant-northstar",
                },
                created_at: "2026-12-27T01:00:00.000Z",
                event_ordinal: 2,
                goal_state: {
                  objective: "Finish thread verification checklist",
                  started_at: "2026-12-27T01:00:00.000Z",
                  status: "active",
                  updated_at: "2026-12-27T01:00:05.000Z",
                },
                replied: false,
                room_id: threadRoomId,
                run_id: "run-thread-goal-1",
                status: "active",
                updated_at: "2026-12-27T01:00:05.000Z",
              },
            ],
          };
        }
        return { items: [] };
      },
    );

    const postedBodies: Record<string, unknown>[] = [];
    runtime.server.on(
      "POST",
      "/v0/rooms/{roomId}/messages",
      ({ body, params }) => {
        const record = body as Record<string, unknown>;
        postedBodies.push({ ...record, __roomId: params.roomId });
        return {
          attachments: [],
          author: {
            display_name: "Jenny",
            id: "actor-jenny",
            kind: "human",
            tenant_id: "tenant-northstar",
          },
          created_at: "2026-12-27T01:01:00.000Z",
          id: `msg-thread-${postedBodies.length}`,
          message_kind: "conversation",
          raw_message:
            typeof record.raw_message === "string" ? record.raw_message : "",
          room_id: params.roomId,
          room_seq: postedBodies.length,
          segments: (record.segments as unknown[]) ?? [],
          tenant_id: "tenant-northstar",
        };
      },
    );

    const rootMessage: TeamHubMessage = {
      attachments: [],
      author: {
        display_name: "Jenny",
        id: "actor-jenny",
        kind: "human",
        tenant_id: "tenant-northstar",
      },
      created_at: "2026-12-27T00:59:00.000Z",
      id: "msg-root-1",
      message_kind: "conversation",
      raw_message: "Kick off release verification thread",
      room_id: parentRoomId,
      room_seq: 1,
      segments: [
        { content: "Kick off release verification thread", type: "text" },
      ],
      tenant_id: "tenant-northstar",
      thread: {
        reply_count: 0,
        room_id: threadRoomId,
      },
    };

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <TestRoomChrome>
              <ThreadPanel
                accountId="account-jenny"
                mentionOptions={[
                  {
                    display_name: "Antigravity",
                    id: agyAgentId,
                    kind: "agent",
                    tenant_id: "tenant-northstar",
                  },
                ]}
                rootMessage={rootMessage}
                tenantId="tenant-northstar"
              />
            </TestRoomChrome>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    // Active Goal Bar mounts in ThreadPanel composerHeaderAddon.
    expect(await screen.findByTestId("active-goal-bar")).toBeVisible();
    expect(screen.getByTestId("active-goal-objective")).toHaveTextContent(
      "Finish thread verification checklist",
    );

    // Click Stop goal inside ThreadPanel -> sends steer with cancel_goal: true and NO runtime_directives.
    fireEvent.click(screen.getByTestId("active-goal-stop-button"));
    await waitFor(() => expect(postedBodies.length).toBe(1));
    const softCancelBody = postedBodies[0]!;
    expect(softCancelBody.__roomId).toBe(threadRoomId);
    expect(softCancelBody.delivery_mode).toBe("steer");
    expect(softCancelBody.cancel_goal).toBe(true);
    expect("runtime_directives" in softCancelBody).toBe(false);

    // Type `/` in ThreadPanel composer -> Antigravity layered slash menu opens with `/goal`.
    const editor =
      screen.getByLabelText<HTMLTextAreaElement>("Reply in Thread");
    fireEvent.change(editor, { target: { selectionStart: 1, value: "/" } });
    const goalOption = await screen.findByRole("option", { name: /\/goal/i });
    expect(goalOption).toBeVisible();

    // Selecting `/goal` inserts `/goal ` losslessly.
    fireEvent.mouseDown(goalOption);
    fireEvent.click(goalOption);
    expect(editor.value).toBe("/goal ");

    // Submitting `/goal Ship clean parity` forwards structured runtime_directives.
    fireEvent.change(editor, {
      target: {
        selectionStart: "/goal Ship clean parity".length,
        value: "/goal Ship clean parity",
      },
    });
    fireEvent.keyDown(editor, { key: "Enter" });
    await waitFor(() => expect(postedBodies.length).toBe(2));
    expect(postedBodies[1]?.runtime_directives).toEqual({
      commands: ["goal"],
      prompt_body: "Ship clean parity",
      runtime: "antigravity",
    });

    // Submitting Layer 3 `/voice` shows gentle notice without sending a message.
    fireEvent.change(editor, {
      target: { selectionStart: "/voice".length, value: "/voice" },
    });
    fireEvent.keyDown(editor, { key: "Enter" });
    expect(await screen.findByTestId("runtime-slash-notice")).toHaveTextContent(
      /\/voice/i,
    );
    expect(postedBodies).toHaveLength(2);
  });
});
