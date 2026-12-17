import { expect, it, vi } from "vitest";
import { RunLoop } from "../../../src/agent/executor/run-loop.js";
import {
  ProviderRunStartError,
  type AgentProvider,
} from "../../../src/agent/executor/provider.js";
import { createAgentLogger } from "../../../src/agent/observability/agent-log.js";
import { HeldRun } from "../test-support/fake-activator.js";
import { TestContextRuntimeState } from "../test-support/context-runtime-state.js";
it("retains one Antigravity budget through an unstarted requeue and releases it on settlement", async () => {
  const state = new TestContextRuntimeState({
    databasePath: ":memory:",
    ref: { kind: "meta", agentId: "agent-1", roomId: "room-1" },
  });
  const first = new HeldRun();
  const second = new HeldRun();
  const startRun = vi
    .fn<AgentProvider["startRun"]>()
    .mockRejectedValueOnce(
      new ProviderRunStartError(
        "definitely_not_started",
        "transient start failure",
      ),
    )
    .mockResolvedValueOnce(first)
    .mockResolvedValueOnce(second);
  const provider: AgentProvider = {
    startRun,
    createSession: async () => ({}),
    resumeSession: async (session) => session,
    steer: async () => ({ turnId: "turn-1" }),
    close: async () => {},
  };
  const enqueue = (messageId: string) =>
    state.enqueueTrustedTurn([
      {
        messageId,
        rawMessage: messageId,
        segments: [{ type: "text", content: messageId }],
      },
    ]);
  const prepared: Array<{ consumed: boolean } | undefined> = [];
  const active: Array<{ consumed: boolean }> = [];
  const execution = new RunLoop({
    logger: createAgentLogger({ component: "local-run-test" }),
    provider,
    state,
    prepareInput: (value) => value,
    onRunEvent: () => [],
    runtimeName: "antigravity",
    runtimeSession: { threadId: "thread-1" },
    prepareNextRun: async (_signal, options) => {
      prepared.push(options?.recoveryBudget);
      return true;
    },
    onActiveRunContextChanged(context, budget) {
      if (!context || !budget) return;
      active.push(budget);
      if (active.length === 1) budget.consumed = true;
    },
  });
  const runId = enqueue("first");
  execution.start();
  await vi.waitFor(() => expect(startRun.mock.calls).toHaveLength(2));
  expect(active[0]).toEqual({ consumed: true });
  expect(active[1]).toBe(active[0]);
  expect(prepared[1]).toBe(active[0]);
  first.succeed();
  await vi.waitFor(() =>
    expect(state.getLocalRun(runId)?.status).toBe("succeeded"),
  );
  enqueue("second");
  execution.start();
  await vi.waitFor(() => expect(startRun.mock.calls).toHaveLength(3));
  expect(prepared[2]).toBeUndefined();
  expect(active[2]).toEqual({ consumed: false });
  second.succeed();
  await execution.drain({ cancelActive: false });
  state.close();
});
