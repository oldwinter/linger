import { describe, expect, it, vi } from "vitest";
import {
  EMPTY_TURN_RECOVERY_META_PROMPT,
  EMPTY_TURN_RECOVERY_TEXT_PROMPT,
  isStructuredNoReply,
  isToolActivityEvent,
} from "../../../src/agent/executor/empty-turn-recovery.js";
import {
  RuntimeExecutionError,
  type AgentInput,
  type AgentProvider,
  type AgentRun,
  type ExecutionSpec,
  type ProviderSteerAck,
  type RunEvent,
  type RunResult,
  type RuntimeSession,
} from "../../../src/agent/executor/provider.js";
import { RunLoop } from "../../../src/agent/executor/run-loop.js";
import type { Message } from "../../../src/agent/executor/types.js";
import type { AgentLogger } from "../../../src/agent/observability/agent-log.js";
import { AgentRunnerDesiredStateError } from "../../../src/agent/runner-gateway/agent-runner-desired-state.js";
import { mapProviderStartRunError } from "../../../src/agent/runner-gateway/remote-run-failure.js";
import { TestContextRuntimeState } from "../test-support/context-runtime-state.js";

const META_REF = {
  kind: "meta",
  agentId: "agent-1",
  roomId: "room-1",
} as const;

const TASK_REF = {
  kind: "alter_ego",
  agentId: "agent-1",
  taskId: "task-1",
} as const;

function makeMessage(
  id: string,
  text: string,
  queued?: {
    readonly mentioned: boolean;
    readonly authorType: "user" | "agent";
    readonly messageKind: string;
  },
): Message {
  return {
    messageId: id,
    rawMessage: text,
    segments: [{ type: "text", content: text }],
    ...(queued
      ? {
          acceptedNotification: {
            inboxId: "room:room-1",
            messages: [queued],
          },
        }
      : {}),
  } as unknown as Message;
}

class SequenceFakeProvider implements AgentProvider {
  readonly starts: Array<{ input: AgentInput; spec: ExecutionSpec }> = [];
  readonly #turns: Array<{
    readonly events: readonly RunEvent[];
    readonly finalResponse: string;
  }>;

  constructor(
    turns: ReadonlyArray<{
      readonly events: readonly RunEvent[];
      readonly finalResponse: string;
    }>,
  ) {
    this.#turns = [...turns];
  }

  async createSession(): Promise<RuntimeSession> {
    return { threadId: "thread-1" };
  }

  async resumeSession(session: RuntimeSession): Promise<RuntimeSession> {
    return session;
  }

  async startRun(
    _session: RuntimeSession,
    input: AgentInput,
    spec: ExecutionSpec,
  ): Promise<AgentRun> {
    this.starts.push({ input, spec });
    const next = this.#turns.shift() ?? { events: [], finalResponse: "" };
    return {
      steerTarget: { turnId: `turn-${this.starts.length}` },
      events: (async function* (): AsyncIterable<RunEvent> {
        yield { type: "run.started" };
        for (const event of next.events) yield event;
      })(),
      wait: async (): Promise<RunResult> => ({
        finalResponse: next.finalResponse,
      }),
      cancel: () => undefined,
    };
  }

  async steer(): Promise<ProviderSteerAck> {
    return { turnId: "turn-1" };
  }

  async close(): Promise<void> {
    return undefined;
  }
}

function createSilentLogger(): {
  logger: AgentLogger;
  entries: Array<{ level: string; event: string; fields?: unknown }>;
} {
  const entries: Array<{ level: string; event: string; fields?: unknown }> = [];
  const logger: AgentLogger = {
    log: (level, event, fields) => {
      entries.push({ level, event, fields });
    },
    child: () => logger,
  };
  return { logger, entries };
}

const TOOL_CALL_EVENT: RunEvent = {
  type: "tool.called",
  callId: "call-1",
  toolName: "read_file",
  input: { path: "README.md" },
};

describe("empty-turn-recovery helpers", () => {
  it("recognizes structured silence tokens without matching prose", () => {
    expect(isStructuredNoReply("NO_REPLY")).toBe(true);
    expect(isStructuredNoReply('{"action":"NO_REPLY"}')).toBe(true);
    expect(isStructuredNoReply('{"no_reply": true}')).toBe(true);
    expect(isStructuredNoReply("I will not reply to this.")).toBe(false);
    expect(isStructuredNoReply('{"action":"wake"}')).toBe(false);
    expect(isStructuredNoReply("")).toBe(false);
  });

  it("classifies non-reply tool activities accurately", () => {
    expect(isToolActivityEvent(TOOL_CALL_EVENT)).toBe(true);
    expect(
      isToolActivityEvent({
        type: "activity.started",
        activityId: "a1",
        kind: "read",
        title: "Read file",
      }),
    ).toBe(true);
    expect(
      isToolActivityEvent({
        type: "activity.started",
        activityId: "m1",
        kind: "message",
        title: "Send message",
      }),
    ).toBe(false);
  });
});

describe("RunLoop zero-tool empty-turn continuation recovery", () => {
  it("recovers an alter_ego Task that stopped with empty text after calling tools (max 1 zero-tool retry)", async () => {
    const state = new TestContextRuntimeState({
      databasePath: ":memory:",
      ref: TASK_REF,
    });
    const provider = new SequenceFakeProvider([
      { events: [TOOL_CALL_EVENT], finalResponse: "" },
      { events: [], finalResponse: "Summary: all 4 tests pass." },
    ]);
    const { logger, entries } = createSilentLogger();
    const loop = new RunLoop({
      logger,
      executionContextRef: TASK_REF,
      provider,
      runtimeName: "pi",
      runtimeSession: { threadId: "thread-1" },
      state,
      prepareInput: (m) => m,
      onRunEvent: () => [],
    });

    const runId = state.enqueueTrustedTurn([makeMessage("m1", "Run tests")]);
    loop.start();
    await loop.drain({ cancelActive: false });
    state.close();

    expect(provider.starts).toHaveLength(2);
    expect(provider.starts[1]!.spec.toolFreeContinuation).toBe(true);
    expect(provider.starts[1]!.input.text).toBe(
      EMPTY_TURN_RECOVERY_TEXT_PROMPT,
    );
    expect(state.getLocalRun(runId)?.terminal).toEqual({
      type: "succeeded",
      finalResponse: "Summary: all 4 tests pass.",
    });
    expect(
      entries.some(
        (e) => e.event === "local_run.empty_turn_recovery_succeeded",
      ),
    ).toBe(true);
  });

  it("bounds empty-turn recovery to at most 1 retry per Run when continuation is still empty", async () => {
    const state = new TestContextRuntimeState({
      databasePath: ":memory:",
      ref: TASK_REF,
    });
    const provider = new SequenceFakeProvider([
      { events: [TOOL_CALL_EVENT], finalResponse: "" },
      { events: [], finalResponse: "" },
    ]);
    const { logger, entries } = createSilentLogger();
    const loop = new RunLoop({
      logger,
      executionContextRef: TASK_REF,
      provider,
      runtimeName: "pi",
      runtimeSession: { threadId: "thread-1" },
      state,
      prepareInput: (m) => m,
      onRunEvent: () => [],
    });

    const runId = state.enqueueTrustedTurn([makeMessage("m1", "Run tests")]);
    loop.start();
    await loop.drain({ cancelActive: false });
    state.close();

    expect(provider.starts).toHaveLength(2);
    expect(state.getLocalRun(runId)?.status).toBe("succeeded");
    expect(
      entries.some(
        (e) => e.event === "local_run.empty_turn_recovery_exhausted",
      ),
    ).toBe(true);
  });

  it("recovers a Meta Room turn when human waits and continuation emits a Room reply or structured NO_REPLY", async () => {
    const state = new TestContextRuntimeState({
      databasePath: ":memory:",
      ref: META_REF,
    });
    vi.spyOn(state, "hasLocalRunReplied").mockReturnValue(false);
    const provider = new SequenceFakeProvider([
      { events: [TOOL_CALL_EVENT], finalResponse: "" },
      { events: [], finalResponse: '{"action":"NO_REPLY"}' },
    ]);
    const { logger, entries } = createSilentLogger();
    const loop = new RunLoop({
      logger,
      executionContextRef: META_REF,
      provider,
      runtimeName: "pi",
      runtimeSession: { threadId: "thread-1" },
      state,
      prepareInput: (m) => m,
      onRunEvent: () => [],
    });

    const runId = state.enqueueTrustedTurn([
      makeMessage("m1", "@Bot check status", {
        mentioned: true,
        authorType: "user",
        messageKind: "conversation",
      }),
    ]);
    loop.start();
    await loop.drain({ cancelActive: false });
    state.close();

    expect(provider.starts).toHaveLength(2);
    expect(provider.starts[1]!.input.text).toBe(
      EMPTY_TURN_RECOVERY_META_PROMPT,
    );
    expect(provider.starts[1]!.spec.toolFreeContinuation).toBe(true);
    expect(state.getLocalRun(runId)?.terminal).toEqual({
      type: "succeeded",
      finalResponse: "",
    });
    expect(
      entries.some((e) => e.event === "local_run.empty_turn_recovery_silent"),
    ).toBe(true);
  });

  it("fails a Meta Room recovery when message delivery is declined before NO_REPLY", async () => {
    const state = new TestContextRuntimeState({
      databasePath: ":memory:",
      ref: META_REF,
    });
    const replyCheck = vi
      .spyOn(state, "hasLocalRunReplied")
      .mockReturnValue(false);
    const provider = new SequenceFakeProvider([
      { events: [TOOL_CALL_EVENT], finalResponse: "" },
      {
        events: [
          {
            type: "activity.started",
            activityId: "declined-recovery-message",
            kind: "message",
            title: "Send message",
          },
          {
            type: "activity.finished",
            activityId: "declined-recovery-message",
            outcome: "declined",
          },
        ],
        finalResponse: "NO_REPLY",
      },
    ]);
    const { logger, entries } = createSilentLogger();
    const loop = new RunLoop({
      logger,
      executionContextRef: META_REF,
      provider,
      runtimeName: "pi",
      runtimeSession: { threadId: "thread-1" },
      state,
      prepareInput: (m) => m,
      onRunEvent: () => [],
    });

    const runId = state.enqueueTrustedTurn([
      makeMessage("m-declined-recovery", "@Bot check status", {
        mentioned: true,
        authorType: "user",
        messageKind: "conversation",
      }),
    ]);
    loop.start();
    await loop.drain({ cancelActive: false });
    const finished = state.getLocalRun(runId);
    state.close();

    expect(provider.starts).toHaveLength(2);
    expect(finished?.terminal).toMatchObject({
      type: "failed",
      failure: { code: "reply_not_sent", runtime_type: "pi" },
    });
    expect(replyCheck).toHaveBeenCalledWith(runId, expect.any(AbortSignal), [
      "room:room-1",
    ]);
    expect(
      entries.some(
        (entry) => entry.event === "local_run.empty_turn_recovery_silent",
      ),
    ).toBe(false);
    expect(
      entries.some(
        (entry) => entry.event === "local_run.empty_turn_recovery_succeeded",
      ),
    ).toBe(false);
  });

  it("keeps a Meta Room recovery succeeded when TeamHub confirms an earlier delivery before a decline and NO_REPLY", async () => {
    const state = new TestContextRuntimeState({
      databasePath: ":memory:",
      ref: META_REF,
    });
    const replyCheck = vi
      .spyOn(state, "hasLocalRunReplied")
      .mockReturnValueOnce(false)
      .mockReturnValue(true);
    const provider = new SequenceFakeProvider([
      { events: [TOOL_CALL_EVENT], finalResponse: "" },
      {
        events: [
          {
            type: "activity.started",
            activityId: "delivered-recovery-message",
            kind: "message",
            title: "Send message",
          },
          {
            type: "activity.finished",
            activityId: "delivered-recovery-message",
            outcome: "succeeded",
          },
          {
            type: "activity.started",
            activityId: "declined-recovery-message",
            kind: "message",
            title: "Send message",
          },
          {
            type: "activity.finished",
            activityId: "declined-recovery-message",
            outcome: "declined",
          },
        ],
        finalResponse: '{"action":"NO_REPLY"}',
      },
    ]);
    const { logger } = createSilentLogger();
    const loop = new RunLoop({
      logger,
      executionContextRef: META_REF,
      provider,
      runtimeName: "pi",
      runtimeSession: { threadId: "thread-1" },
      state,
      prepareInput: (m) => m,
      onRunEvent: () => [],
    });

    const runId = state.enqueueTrustedTurn([
      makeMessage("m-delivered-recovery", "@Bot check status", {
        mentioned: true,
        authorType: "user",
        messageKind: "conversation",
      }),
    ]);
    loop.start();
    await loop.drain({ cancelActive: false });
    const finished = state.getLocalRun(runId);
    state.close();

    expect(provider.starts).toHaveLength(2);
    expect(finished?.terminal).toMatchObject({
      type: "succeeded",
      finalResponse: "",
    });
    expect(replyCheck).toHaveBeenCalledWith(runId, expect.any(AbortSignal), [
      "room:room-1",
    ]);
  });

  it("never triggers when a Room reply was already sent via teamhub message send", async () => {
    const state = new TestContextRuntimeState({
      databasePath: ":memory:",
      ref: META_REF,
    });
    const provider = new SequenceFakeProvider([
      {
        events: [
          TOOL_CALL_EVENT,
          {
            type: "activity.started",
            activityId: "msg-1",
            kind: "message",
            title: "Send message",
          },
          {
            type: "activity.finished",
            activityId: "msg-1",
            outcome: "succeeded",
          },
        ],
        finalResponse: "",
      },
    ]);
    const { logger } = createSilentLogger();
    const loop = new RunLoop({
      logger,
      executionContextRef: META_REF,
      provider,
      runtimeName: "pi",
      runtimeSession: { threadId: "thread-1" },
      state,
      prepareInput: (m) => m,
      onRunEvent: () => [],
    });

    const runId = state.enqueueTrustedTurn([
      makeMessage("m1", "@Bot check status", {
        mentioned: true,
        authorType: "user",
        messageKind: "conversation",
      }),
    ]);
    loop.start();
    await loop.drain({ cancelActive: false });
    state.close();

    expect(provider.starts).toHaveLength(1);
    expect(state.getLocalRun(runId)?.status).toBe("succeeded");
  });

  it("never triggers on silent background turns (proactive/routine) or explicit NO_REPLY", async () => {
    const state = new TestContextRuntimeState({
      databasePath: ":memory:",
      ref: META_REF,
    });
    const provider = new SequenceFakeProvider([
      { events: [TOOL_CALL_EVENT], finalResponse: "" },
    ]);
    const { logger } = createSilentLogger();
    const loop = new RunLoop({
      logger,
      executionContextRef: META_REF,
      provider,
      runtimeName: "pi",
      runtimeSession: { threadId: "thread-1" },
      state,
      prepareInput: (m) => m,
      onRunEvent: () => [],
    });

    const runId = state.enqueueTrustedTurn([
      makeMessage("m1", "[Proactive event]", {
        mentioned: false,
        authorType: "user",
        messageKind: "agent_runtime",
      }),
    ]);
    loop.start();
    await loop.drain({ cancelActive: false });
    state.close();

    expect(provider.starts).toHaveLength(1);
    expect(state.getLocalRun(runId)?.status).toBe("succeeded");
  });

  it("never requeues the whole Run or replays segment-1 tools when empty-turn recovery hits placement drift", async () => {
    const state = new TestContextRuntimeState({
      databasePath: ":memory:",
      ref: TASK_REF,
    });
    const starts: Array<{ input: AgentInput; spec: ExecutionSpec }> = [];
    let toolExecutions = 0;
    const provider: AgentProvider = {
      async createSession(): Promise<RuntimeSession> {
        return { threadId: "thread-1" };
      },
      async resumeSession(session: RuntimeSession): Promise<RuntimeSession> {
        return session;
      },
      async startRun(
        _session: RuntimeSession,
        input: AgentInput,
        spec: ExecutionSpec,
      ): Promise<AgentRun> {
        starts.push({ input, spec });
        if (spec.toolFreeContinuation) {
          throw mapProviderStartRunError(
            new AgentRunnerDesiredStateError(
              "Agent Runner placement does not match Operation",
            ),
          );
        }
        return {
          steerTarget: { turnId: "turn-1" },
          events: (async function* (): AsyncIterable<RunEvent> {
            yield { type: "run.started" };
            toolExecutions += 1;
            yield TOOL_CALL_EVENT;
          })(),
          wait: async (): Promise<RunResult> => ({ finalResponse: "" }),
          cancel: () => undefined,
        };
      },
      async steer(): Promise<ProviderSteerAck> {
        return { turnId: "turn-1" };
      },
      async close(): Promise<void> {
        return undefined;
      },
    };
    const { logger, entries } = createSilentLogger();
    const loop = new RunLoop({
      logger,
      executionContextRef: TASK_REF,
      provider,
      runtimeName: "pi",
      runtimeSession: { threadId: "thread-1" },
      state,
      prepareInput: (m) => m,
      onRunEvent: () => [],
    });

    const runId = state.enqueueTrustedTurn([
      makeMessage("m-drift-1", "Run the migration script once"),
    ]);
    loop.start();
    await loop.drain({ cancelActive: false });
    const settledRun = state.getLocalRun(runId);
    state.close();

    // Primary request and its side-effecting tool must execute strictly once;
    // the recovery start error must NEVER requeue attempt 2.
    expect(
      starts.filter(({ spec }) => !spec.toolFreeContinuation),
    ).toHaveLength(1);
    expect(starts.filter(({ spec }) => spec.toolFreeContinuation)).toHaveLength(
      1,
    );
    expect(toolExecutions).toBe(1);
    expect(settledRun).toMatchObject({
      status: "failed",
      attemptCount: 1,
      terminal: {
        type: "failed",
        failure: {
          code: "computer_unavailable",
          runtime_type: "pi",
          detail:
            "stage=placement_drift; code=agent_runner_desired_state; error=AgentRunnerDesiredStateError",
        },
      },
    });
    expect(
      entries.some(
        (entry) => entry.event === "local_run.empty_turn_recovery_failed",
      ),
    ).toBe(true);
    expect(
      entries.some((entry) => entry.event === "local_run.start_retry_queued"),
    ).toBe(false);
  });

  it.each([
    {
      name: "session_not_found during empty-turn continuation start",
      failureCode: "session_not_found" as const,
      failInStart: true,
    },
    {
      name: "context_too_long during empty-turn continuation wait",
      failureCode: "context_too_long" as const,
      failInStart: false,
    },
  ])(
    "never triggers session recovery or replays segment-1 tools on $name",
    async ({ failureCode, failInStart }) => {
      const state = new TestContextRuntimeState({
        databasePath: ":memory:",
        ref: TASK_REF,
      });
      const starts: Array<{ input: AgentInput; spec: ExecutionSpec }> = [];
      let toolExecutions = 0;
      const recoverySpy = vi.fn();
      const recoveryError = new RuntimeExecutionError({
        code: failureCode,
        runtime_type: "pi",
      });
      const provider: AgentProvider = {
        async createSession(): Promise<RuntimeSession> {
          return { threadId: "existing-thread-1" };
        },
        async resumeSession(session: RuntimeSession): Promise<RuntimeSession> {
          return session;
        },
        async startRun(
          _session: RuntimeSession,
          input: AgentInput,
          spec: ExecutionSpec,
        ): Promise<AgentRun> {
          starts.push({ input, spec });
          if (spec.toolFreeContinuation) {
            if (failInStart) {
              throw recoveryError;
            }
            return {
              steerTarget: { turnId: "turn-recovery" },
              events: (async function* (): AsyncIterable<RunEvent> {
                yield { type: "run.started" };
              })(),
              wait: async (): Promise<RunResult> => {
                throw recoveryError;
              },
              cancel: () => undefined,
            };
          }
          return {
            steerTarget: { turnId: "turn-1" },
            events: (async function* (): AsyncIterable<RunEvent> {
              yield { type: "run.started" };
              toolExecutions += 1;
              yield TOOL_CALL_EVENT;
            })(),
            wait: async (): Promise<RunResult> => ({ finalResponse: "" }),
            cancel: () => undefined,
          };
        },
        async steer(): Promise<ProviderSteerAck> {
          return { turnId: "turn-1" };
        },
        async close(): Promise<void> {
          return undefined;
        },
      };
      const { logger, entries } = createSilentLogger();
      const loop = new RunLoop({
        logger,
        executionContextRef: TASK_REF,
        provider,
        runtimeName: "pi",
        runtimeSession: { threadId: "existing-thread-1" },
        state,
        prepareInput: (m) => m,
        onRunEvent: () => [],
        onSessionRecoveryRequested: recoverySpy,
      });

      const runId = state.enqueueTrustedTurn([
        makeMessage(`m-session-${failureCode}`, "Apply schema migration once"),
      ]);
      loop.start();
      await loop.drain({ cancelActive: false });
      const settledRun = state.getLocalRun(runId);
      state.close();

      expect(recoverySpy).not.toHaveBeenCalled();
      expect(
        starts.filter(({ spec }) => !spec.toolFreeContinuation),
      ).toHaveLength(1);
      expect(
        starts.filter(({ spec }) => spec.toolFreeContinuation),
      ).toHaveLength(1);
      expect(toolExecutions).toBe(1);
      expect(settledRun).toMatchObject({
        status: "failed",
        attemptCount: 1,
        terminal: {
          type: "failed",
          failure: {
            code: failureCode,
            runtime_type: "pi",
          },
        },
      });
      expect(
        entries.some(
          (entry) => entry.event === "local_run.session_recovery_requested",
        ),
      ).toBe(false);
    },
  );
});
