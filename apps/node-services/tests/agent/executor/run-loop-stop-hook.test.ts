import { describe, expect, it, vi } from "vitest";
import { composeContextFeatures } from "../../../src/agent/agent-features/compose.js";
import type { FeatureContext } from "../../../src/agent/agent-features/contracts.js";
import {
  createRoomReplyGuardFeature,
  ROOM_REPLY_REMINDER,
} from "../../../src/agent/agent-features/room-reply-guard/index.js";
import type {
  AgentInput,
  AgentProvider,
  AgentRun,
  ExecutionSpec,
  ProviderSteerAck,
  RunEvent,
  RunResult,
  RuntimeSession,
} from "../../../src/agent/executor/provider.js";
import { RunLoop } from "../../../src/agent/executor/run-loop.js";
import type {
  RuntimeStatusPublisher,
  RuntimeStatusUpdate,
  RuntimeUsageUpdatedEvent,
} from "../../../src/agent/executor/runtime-status.js";
import type { Message } from "../../../src/agent/executor/types.js";
import type { AgentLogger } from "../../../src/agent/observability/agent-log.js";
import { TestContextRuntimeState } from "../test-support/context-runtime-state.js";

const ROOM_REF = {
  kind: "meta",
  agentId: "agent-1",
  roomId: "room-1",
} as const;

function makeRoomMessage(
  id: string,
  text: string,
  mentioned: boolean,
): Message {
  return {
    messageId: id,
    rawMessage: text,
    segments: [{ type: "text", content: text }],
    acceptedNotification: {
      inboxId: "room:room-1",
      messages: [
        {
          mentioned,
          authorType: "user",
          messageKind: "conversation",
        },
      ],
    },
  } as unknown as Message;
}

function makeMetaContext(): FeatureContext {
  const controller = new AbortController();
  return {
    ref: ROOM_REF,
    configurationRevision: "rev-1",
    runtime: {},
    identity: {
      agentId: "agent-1",
      actorId: "actor-agent-1",
      agentType: "employee",
    } as unknown as FeatureContext["identity"],
    tenantId: "tenant-1",
    actorId: "actor-agent-1",
    agentName: "Helper",
    agent: { name: "Helper", instructions: "" },
    roomKind: "direct",
    capabilities: [],
    signal: controller.signal,
    activeRunId: () => undefined,
    steer: async () => ({ status: "skipped", reason: "test" }),
    followUp: async () => ({ status: "skipped", reason: "test" }),
  };
}

class StopHookFakeProvider implements AgentProvider {
  readonly starts: Array<{ input: AgentInput; spec: ExecutionSpec }> = [];
  afterEvents?: (spec: ExecutionSpec) => Promise<void>;
  readonly #onStart: (
    spec: ExecutionSpec,
    emit: (event: RunEvent) => void,
  ) => Promise<RunResult>;

  constructor(
    onStart: (
      spec: ExecutionSpec,
      emit: (event: RunEvent) => void,
    ) => Promise<RunResult>,
  ) {
    this.#onStart = onStart;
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
    const emitted: RunEvent[] = [];
    const afterEvents = this.afterEvents;
    const resultPromise = this.#onStart(spec, (event) => {
      emitted.push(event);
    });
    return {
      steerTarget: { turnId: "turn-1" },
      events: (async function* (): AsyncIterable<RunEvent> {
        yield { type: "run.started" };
        await resultPromise;
        for (const event of emitted) {
          yield event;
        }
        await afterEvents?.(spec);
      })(),
      wait: () => resultPromise,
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

describe("RunLoop + room-reply-guard stop hook", () => {
  const declined = {
    action: "reply",
    hook: true,
    progress: false,
    delivered: false,
    silent: false,
    outcome: "declined",
  } as const;
  it.each([
    declined,
    { ...declined, hook: false },
    { ...declined, silent: true },
    { ...declined, progress: true },
    { ...declined, progress: true, delivered: true },
    { ...declined, progress: true, delivered: null },
    { ...declined, delivered: true },
    { ...declined, action: "reply", outcome: "failed" },
    { ...declined, action: "reply", outcome: "failed", delivered: true },
    { ...declined, action: "reply", outcome: "failed", delivered: null },
    { ...declined, action: "decision", outcome: "failed", hook: false },
    { ...declined, action: "progress", outcome: "succeeded", hook: false },
    { ...declined, action: "progress", outcome: "succeeded", silent: true },
    { ...declined, action: "reply", outcome: "succeeded", delivered: true },
  ] as const)(
    "checks delivery without replaying native writes (tool=$action, write=$outcome, hook=$hook, progress=$progress, delivered=$delivered, silent=$silent)",
    async ({ action, hook, progress, delivered, outcome, silent }) => {
      const composed = composeContextFeatures({
        context: makeMetaContext(),
        features: [
          createRoomReplyGuardFeature({
            readReplyStatus: async () => ({ replied: false }),
          }),
        ],
      });
      const state = new TestContextRuntimeState({
        databasePath: ":memory:",
        ref: ROOM_REF,
      });
      const check = vi
        .spyOn(state, "hasLocalRunReplied")
        .mockImplementation(() => {
          if (delivered === null) throw new Error("TeamHub unavailable");
          return delivered;
        });
      const decisions: unknown[] = [];
      const provider = new StopHookFakeProvider(async (spec, emit) => {
        if (spec.toolFreeContinuation) return { finalResponse: "NO_REPLY" };
        const toolName = `teamhub_run_${action}`;
        emit({
          type: "tool.called",
          callId: "send",
          toolName,
          input: { run_communication_action: action },
        });
        for (const activityId of progress ? ["progress", "send"] : ["send"]) {
          emit({
            type: "activity.started",
            activityId,
            kind: "message",
            title: toolName,
          });
          if (outcome === "failed") {
            emit({
              type: "tool.returned",
              callId: activityId,
              toolName,
              isError: true,
              output: "unknown",
            });
          }
          emit({
            type: "activity.finished",
            activityId,
            outcome: activityId === "send" ? outcome : "succeeded",
          });
        }
        return { finalResponse: silent ? "NO_REPLY" : "" };
      });
      // Codex asks to stop after the status stream has reported the refusal.
      if (hook) {
        provider.afterEvents = async (spec) => {
          if (!spec.onStopHook) return;
          decisions.push(
            await spec.onStopHook(
              { runtime: "codex", attempt: 0, stopHookActive: false },
              new AbortController().signal,
            ),
          );
        };
      }
      const loop = new RunLoop({
        logger: createSilentLogger().logger,
        executionContextRef: ROOM_REF,
        provider,
        runtimeName: "codex",
        runtimeSession: { threadId: "thread-1" },
        state,
        prepareInput: (m) => m,
        onRunEvent: () => [],
        onRunBeforeStop: (input, signal) =>
          composed.evaluateRunBeforeStop(input, signal),
      });
      const runId = state.enqueueTrustedTurn([
        makeRoomMessage("m1", "@Helper hi", true),
      ]);
      loop.start();
      await loop.drain({ cancelActive: false });
      state.close();

      expect(provider.starts).toHaveLength(1);
      expect(decisions).toEqual(hook ? [{ action: "allow" }] : []);
      expect(check).toHaveBeenCalledExactlyOnceWith(
        runId,
        expect.any(AbortSignal),
        ["room:room-1"],
      );
      expect(state.getLocalRun(runId)?.terminal).toMatchObject(
        delivered
          ? { type: "succeeded" }
          : {
              type: "failed",
              failure: {
                code:
                  outcome === "failed" ? "reply_undelivered" : "reply_not_sent",
              },
            },
      );
    },
  );

  it.each([
    {
      label: "an unrelated permission decline",
      events: [
        {
          type: "activity.started",
          activityId: "permission",
          kind: "tool",
          title: "other_tool",
        },
        {
          type: "activity.finished",
          activityId: "permission",
          outcome: "declined",
        },
      ] as const,
    },
    {
      label: "an ordinary command failure with exit code 71",
      events: [
        {
          type: "activity.started",
          activityId: "command",
          kind: "command",
          title: "exec_command",
        },
        {
          type: "tool.returned",
          callId: "command",
          toolName: "exec_command",
          isError: true,
          output: "Process exited with code 71",
        },
        {
          type: "activity.finished",
          activityId: "command",
          outcome: "failed",
        },
      ] as const,
    },
  ])("keeps the normal reminder after $label", async ({ events }) => {
    const composed = composeContextFeatures({
      context: makeMetaContext(),
      features: [
        createRoomReplyGuardFeature({
          readReplyStatus: async () => ({ replied: false }),
        }),
      ],
    });
    const state = new TestContextRuntimeState({
      databasePath: ":memory:",
      ref: ROOM_REF,
    });
    const check = vi.spyOn(state, "hasLocalRunReplied").mockReturnValue(false);
    const decisions: unknown[] = [];
    const provider = new StopHookFakeProvider(async (_spec, emit) => {
      for (const event of events) emit(event);
      return { finalResponse: "private text" };
    });
    provider.afterEvents = async (spec) => {
      if (!spec.onStopHook) return;
      decisions.push(
        await spec.onStopHook(
          { runtime: "codex", attempt: 0, stopHookActive: false },
          new AbortController().signal,
        ),
      );
    };
    const loop = new RunLoop({
      logger: createSilentLogger().logger,
      executionContextRef: ROOM_REF,
      provider,
      runtimeName: "codex",
      runtimeSession: { threadId: "thread-1" },
      state,
      prepareInput: (m) => m,
      onRunEvent: () => [],
      onRunBeforeStop: (input, signal) =>
        composed.evaluateRunBeforeStop(input, signal),
    });
    const runId = state.enqueueTrustedTurn([
      makeRoomMessage("m1", "@Helper hi", true),
    ]);
    loop.start();
    await loop.drain({ cancelActive: false });
    state.close();

    expect(provider.starts).toHaveLength(1);
    expect(decisions).toEqual([
      { action: "block", reason: ROOM_REPLY_REMINDER },
    ]);
    expect(check).toHaveBeenCalledExactlyOnceWith(
      runId,
      expect.any(AbortSignal),
    );
    expect(state.getLocalRun(runId)?.terminal).toMatchObject({
      type: "failed",
      failure: { code: "reply_not_sent" },
    });
  });

  it("succeeds without shell heuristics when stop hook confirms a reply landed", async () => {
    const readReplyStatus = vi.fn(async () => ({ replied: true }));
    const composed = composeContextFeatures({
      context: makeMetaContext(),
      features: [createRoomReplyGuardFeature({ readReplyStatus })],
    });
    const state = new TestContextRuntimeState({
      databasePath: ":memory:",
      ref: ROOM_REF,
    });
    const stateReplySpy = vi
      .spyOn(state, "hasLocalRunReplied")
      .mockReturnValue(false);
    const { logger } = createSilentLogger();

    const decisions: Array<{ action: string; reason?: string }> = [];
    const provider = new StopHookFakeProvider(async (spec) => {
      expect(spec.onStopHook).toBeDefined();
      decisions.push(
        await spec.onStopHook!(
          { runtime: "codex", attempt: 0, stopHookActive: false },
          new AbortController().signal,
        ),
      );
      return { finalResponse: "internal text" };
    });

    const loop = new RunLoop({
      logger,
      executionContextRef: ROOM_REF,
      provider,
      runtimeName: "codex",
      runtimeSession: { threadId: "thread-1" },
      state,
      prepareInput: (m) => m,
      onRunEvent: () => [],
      onRunBeforeStop: (input, signal) =>
        composed.evaluateRunBeforeStop(input, signal),
    });

    const runId = state.enqueueTrustedTurn([
      makeRoomMessage("m1", "@Helper hi", true),
    ]);
    loop.start();
    await loop.drain({ cancelActive: false });
    state.close();

    expect(decisions).toEqual([{ action: "allow" }]);
    expect(readReplyStatus).toHaveBeenCalledTimes(1);
    // Stop hook already confirmed with TeamHub, so #completedTerminal skips
    // redundant fallback checks even though zero `message` activities occurred.
    expect(stateReplySpy).not.toHaveBeenCalled();
    expect(state.getLocalRun(runId)?.status).toBe("succeeded");
  });

  it("blocks once, lets the model recover, and finishes succeeded when TeamHub confirms the retry", async () => {
    let repliedInDb = false;
    const readReplyStatus = vi.fn(async () => ({ replied: repliedInDb }));
    const composed = composeContextFeatures({
      context: makeMetaContext(),
      features: [createRoomReplyGuardFeature({ readReplyStatus })],
    });
    const state = new TestContextRuntimeState({
      databasePath: ":memory:",
      ref: ROOM_REF,
    });
    vi.spyOn(state, "hasLocalRunReplied").mockImplementation(() => repliedInDb);
    const { logger, entries } = createSilentLogger();

    const decisions: Array<{ action: string; reason?: string }> = [];
    const provider = new StopHookFakeProvider(async (spec) => {
      const first = await spec.onStopHook!(
        { runtime: "pi", attempt: 0, stopHookActive: false },
        new AbortController().signal,
      );
      decisions.push(first);
      // Model obeys the stop-hook reminder and sends a Room message.
      repliedInDb = true;
      const second = await spec.onStopHook!(
        { runtime: "pi", attempt: 1, stopHookActive: true },
        new AbortController().signal,
      );
      decisions.push(second);
      return { finalResponse: "" };
    });

    const loop = new RunLoop({
      logger,
      executionContextRef: ROOM_REF,
      provider,
      runtimeName: "pi",
      runtimeSession: { threadId: "session-1" },
      state,
      prepareInput: (m) => m,
      onRunEvent: () => [],
      onRunBeforeStop: (input, signal) =>
        composed.evaluateRunBeforeStop(input, signal),
    });

    const runId = state.enqueueTrustedTurn([
      makeRoomMessage("m1", "@Helper hi", true),
    ]);
    loop.start();
    await loop.drain({ cancelActive: false });
    state.close();

    expect(decisions).toEqual([
      { action: "block", reason: ROOM_REPLY_REMINDER },
      { action: "allow" },
    ]);
    expect(decisions[0]).toEqual({
      action: "block",
      reason: expect.stringContaining(
        'teamhub message send --content "<your reply>"',
      ),
    });
    expect(decisions[0]).toEqual({
      action: "block",
      reason: expect.stringContaining("/dev/stdin"),
    });
    expect(state.getLocalRun(runId)?.status).toBe("succeeded");
    expect(
      entries.some((entry) => entry.event === "local_run.stop_hook_blocked"),
    ).toBe(true);
    expect(
      entries.some((entry) => entry.event === "local_run.stop_hook_recovered"),
    ).toBe(true);
  });

  it("fails with reply_not_sent if the model still sends nothing after a stop-hook block", async () => {
    const readReplyStatus = vi.fn(async () => ({ replied: false }));
    const composed = composeContextFeatures({
      context: makeMetaContext(),
      features: [createRoomReplyGuardFeature({ readReplyStatus })],
    });
    const state = new TestContextRuntimeState({
      databasePath: ":memory:",
      ref: ROOM_REF,
    });
    vi.spyOn(state, "hasLocalRunReplied").mockReturnValue(false);
    const { logger } = createSilentLogger();

    const provider = new StopHookFakeProvider(async (spec) => {
      const first = await spec.onStopHook!(
        { runtime: "claude", attempt: 0, stopHookActive: false },
        new AbortController().signal,
      );
      expect(first.action).toBe("block");
      // Model ignores the reminder and tries to stop again.
      const second = await spec.onStopHook!(
        { runtime: "claude", attempt: 1, stopHookActive: true },
        new AbortController().signal,
      );
      expect(second.action).toBe("allow");
      return { finalResponse: "still private text" };
    });

    const loop = new RunLoop({
      logger,
      executionContextRef: ROOM_REF,
      provider,
      runtimeName: "claude",
      runtimeSession: { threadId: "session-1" },
      state,
      prepareInput: (m) => m,
      onRunEvent: () => [],
      onRunBeforeStop: (input, signal) =>
        composed.evaluateRunBeforeStop(input, signal),
    });

    const runId = state.enqueueTrustedTurn([
      makeRoomMessage("m1", "@Helper hi", true),
    ]);
    loop.start();
    await loop.drain({ cancelActive: false });
    state.close();

    const finished = state.getLocalRun(runId);
    expect(finished?.status).toBe("failed");
    expect(finished?.terminal).toMatchObject({
      type: "failed",
      failure: { code: "reply_not_sent", runtime_type: "claude" },
    });
  });

  it("falls back to reply_not_sent when the stop-hook TeamHub check fails and no message activity occurred", async () => {
    const readReplyStatus = vi.fn(async () => {
      throw new Error("teamhub timeout");
    });
    const composed = composeContextFeatures({
      context: makeMetaContext(),
      features: [createRoomReplyGuardFeature({ readReplyStatus })],
    });
    const state = new TestContextRuntimeState({
      databasePath: ":memory:",
      ref: ROOM_REF,
    });
    const stateReplySpy = vi
      .spyOn(state, "hasLocalRunReplied")
      .mockRejectedValue(new Error("teamhub still unavailable"));
    const { logger } = createSilentLogger();

    const decisions: Array<{ action: string; reason?: string }> = [];
    const provider = new StopHookFakeProvider(async (spec) => {
      decisions.push(
        await spec.onStopHook!(
          { runtime: "codex", attempt: 0, stopHookActive: false },
          new AbortController().signal,
        ),
      );
      return { finalResponse: "internal text" };
    });

    const loop = new RunLoop({
      logger,
      executionContextRef: ROOM_REF,
      provider,
      runtimeName: "codex",
      runtimeSession: { threadId: "thread-1" },
      state,
      prepareInput: (m) => m,
      onRunEvent: () => [],
      onRunBeforeStop: (input, signal) =>
        composed.evaluateRunBeforeStop(input, signal),
    });

    const runId = state.enqueueTrustedTurn([
      makeRoomMessage("m1", "@Helper hi", true),
    ]);
    loop.start();
    await loop.drain({ cancelActive: false });
    state.close();

    expect(decisions).toEqual([{ action: "allow" }]);
    expect(readReplyStatus).toHaveBeenCalledTimes(1);
    expect(stateReplySpy).toHaveBeenCalledTimes(1);
    const finished = state.getLocalRun(runId);
    expect(finished?.status).toBe("failed");
    expect(finished?.terminal).toMatchObject({
      type: "failed",
      failure: { code: "reply_not_sent", runtime_type: "codex" },
    });
  });

  it("succeeds after a stop-hook block when a delivered message activity occurs even if the final TeamHub reply check rejects", async () => {
    const readReplyStatus = vi
      .fn<() => Promise<{ readonly replied: boolean }>>()
      .mockResolvedValueOnce({ replied: false })
      .mockRejectedValueOnce(new Error("teamhub 503"));
    const composed = composeContextFeatures({
      context: makeMetaContext(),
      features: [createRoomReplyGuardFeature({ readReplyStatus })],
    });
    const state = new TestContextRuntimeState({
      databasePath: ":memory:",
      ref: ROOM_REF,
    });
    const stateReplySpy = vi
      .spyOn(state, "hasLocalRunReplied")
      .mockRejectedValue(new Error("teamhub 503"));
    const { logger, entries } = createSilentLogger();

    const decisions: Array<{ action: string; reason?: string }> = [];
    const provider = new StopHookFakeProvider(async (spec, emit) => {
      decisions.push(
        await spec.onStopHook!(
          { runtime: "codex", attempt: 0, stopHookActive: false },
          new AbortController().signal,
        ),
      );
      emit({
        type: "activity.started",
        activityId: "msg-1",
        kind: "message",
      } as RunEvent);
      emit({
        type: "activity.finished",
        activityId: "msg-1",
        outcome: "succeeded",
      });
      decisions.push(
        await spec.onStopHook!(
          { runtime: "codex", attempt: 1, stopHookActive: true },
          new AbortController().signal,
        ),
      );
      return { finalResponse: "" };
    });

    const loop = new RunLoop({
      logger,
      executionContextRef: ROOM_REF,
      provider,
      runtimeName: "codex",
      runtimeSession: { threadId: "thread-1" },
      state,
      prepareInput: (m) => m,
      onRunEvent: () => [],
      onRunBeforeStop: (input, signal) =>
        composed.evaluateRunBeforeStop(input, signal),
    });

    const runId = state.enqueueTrustedTurn([
      makeRoomMessage("m1", "@Helper hi", true),
    ]);
    loop.start();
    await loop.drain({ cancelActive: false });
    state.close();

    expect(decisions).toEqual([
      { action: "block", reason: ROOM_REPLY_REMINDER },
      { action: "allow" },
    ]);
    expect(stateReplySpy).toHaveBeenCalledTimes(1);
    expect(state.getLocalRun(runId)?.status).toBe("succeeded");
    expect(
      entries.some((entry) => entry.event === "local_run.stop_hook_recovered"),
    ).toBe(true);
  });

  it("fails with reply_not_sent when only an acknowledgement landed after a stop-hook block", async () => {
    const readReplyStatus = vi
      .fn<() => Promise<{ readonly replied: boolean }>>()
      .mockResolvedValueOnce({ replied: false })
      .mockRejectedValueOnce(new Error("teamhub 503"));
    const composed = composeContextFeatures({
      context: makeMetaContext(),
      features: [createRoomReplyGuardFeature({ readReplyStatus })],
    });
    const state = new TestContextRuntimeState({
      databasePath: ":memory:",
      ref: ROOM_REF,
    });
    const stateReplySpy = vi
      .spyOn(state, "hasLocalRunReplied")
      .mockReturnValue(false);
    const { logger, entries } = createSilentLogger();

    const decisions: Array<{ action: string; reason?: string }> = [];
    const provider = new StopHookFakeProvider(async (spec, emit) => {
      decisions.push(
        await spec.onStopHook!(
          { runtime: "codex", attempt: 0, stopHookActive: false },
          new AbortController().signal,
        ),
      );
      emit({
        type: "activity.started",
        activityId: "msg-1",
        kind: "message",
      } as RunEvent);
      emit({
        type: "activity.finished",
        activityId: "msg-1",
        outcome: "succeeded",
      });
      decisions.push(
        await spec.onStopHook!(
          { runtime: "codex", attempt: 1, stopHookActive: true },
          new AbortController().signal,
        ),
      );
      return { finalResponse: "" };
    });

    const loop = new RunLoop({
      logger,
      executionContextRef: ROOM_REF,
      provider,
      runtimeName: "codex",
      runtimeSession: { threadId: "thread-1" },
      state,
      prepareInput: (m) => m,
      onRunEvent: () => [],
      onRunBeforeStop: (input, signal) =>
        composed.evaluateRunBeforeStop(input, signal),
    });

    const runId = state.enqueueTrustedTurn([
      makeRoomMessage("m1", "@Helper hi", true),
    ]);
    loop.start();
    await loop.drain({ cancelActive: false });
    state.close();

    expect(decisions).toEqual([
      { action: "block", reason: ROOM_REPLY_REMINDER },
      { action: "allow" },
    ]);
    expect(stateReplySpy).toHaveBeenCalledTimes(1);
    expect(state.getLocalRun(runId)?.terminal).toMatchObject({
      failure: { code: "reply_not_sent" },
    });
    expect(state.getLocalRun(runId)?.status).toBe("failed");
    expect(
      entries.some((entry) => entry.event === "local_run.stop_hook_recovered"),
    ).toBe(false);
  });

  it("suppresses reply_undelivered and skips fallback reply check when stop hook confirms delivery despite a failed write", async () => {
    const readReplyStatus = vi.fn(async () => ({ replied: true }));
    const composed = composeContextFeatures({
      context: makeMetaContext(),
      features: [createRoomReplyGuardFeature({ readReplyStatus })],
    });
    const state = new TestContextRuntimeState({
      databasePath: ":memory:",
      ref: ROOM_REF,
    });
    const stateReplySpy = vi
      .spyOn(state, "hasLocalRunReplied")
      .mockReturnValue(false);
    const { logger, entries } = createSilentLogger();

    const decisions: Array<{ action: string; reason?: string }> = [];
    const provider = new StopHookFakeProvider(async (spec, emit) => {
      emit({
        type: "activity.started",
        activityId: "msg-1",
        kind: "message",
        title: "bash",
      });
      emit({
        type: "activity.finished",
        activityId: "msg-1",
        outcome: "failed",
      });
      decisions.push(
        await spec.onStopHook!(
          { runtime: "codex", attempt: 0, stopHookActive: false },
          new AbortController().signal,
        ),
      );
      return { finalResponse: "internal text" };
    });

    const loop = new RunLoop({
      logger,
      executionContextRef: ROOM_REF,
      provider,
      runtimeName: "codex",
      runtimeSession: { threadId: "thread-1" },
      state,
      prepareInput: (m) => m,
      onRunEvent: () => [],
      onRunBeforeStop: (input, signal) =>
        composed.evaluateRunBeforeStop(input, signal),
    });

    const runId = state.enqueueTrustedTurn([
      makeRoomMessage("m1", "@Helper hi", true),
    ]);
    loop.start();
    await loop.drain({ cancelActive: false });
    state.close();

    expect(decisions).toEqual([{ action: "allow" }]);
    expect(readReplyStatus).toHaveBeenCalledTimes(1);
    expect(stateReplySpy).not.toHaveBeenCalled();
    expect(state.getLocalRun(runId)?.status).toBe("succeeded");
    expect(entries).toContainEqual(
      expect.objectContaining({
        level: "warn",
        event: "local_run.teamhub_messages_failed",
        fields: expect.objectContaining({
          runId,
          failedMessageWrites: 1,
          deliveredMessageWrites: 0,
          replyUndelivered: false,
        }),
      }),
    );
  });

  it("fails with reply_undelivered when a write failed and the model still sends nothing after a stop-hook block", async () => {
    const readReplyStatus = vi.fn(async () => ({ replied: false }));
    const composed = composeContextFeatures({
      context: makeMetaContext(),
      features: [createRoomReplyGuardFeature({ readReplyStatus })],
    });
    const state = new TestContextRuntimeState({
      databasePath: ":memory:",
      ref: ROOM_REF,
    });
    vi.spyOn(state, "hasLocalRunReplied").mockReturnValue(false);
    const { logger } = createSilentLogger();

    const provider = new StopHookFakeProvider(async (spec, emit) => {
      emit({
        type: "activity.started",
        activityId: "msg-1",
        kind: "message",
        title: "bash",
      });
      emit({
        type: "activity.finished",
        activityId: "msg-1",
        outcome: "failed",
      });
      const first = await spec.onStopHook!(
        { runtime: "claude", attempt: 0, stopHookActive: false },
        new AbortController().signal,
      );
      expect(first.action).toBe("block");
      const second = await spec.onStopHook!(
        { runtime: "claude", attempt: 1, stopHookActive: true },
        new AbortController().signal,
      );
      expect(second.action).toBe("allow");
      return { finalResponse: "still private text" };
    });

    const loop = new RunLoop({
      logger,
      executionContextRef: ROOM_REF,
      provider,
      runtimeName: "claude",
      runtimeSession: { threadId: "session-1" },
      state,
      prepareInput: (m) => m,
      onRunEvent: () => [],
      onRunBeforeStop: (input, signal) =>
        composed.evaluateRunBeforeStop(input, signal),
    });

    const runId = state.enqueueTrustedTurn([
      makeRoomMessage("m1", "@Helper hi", true),
    ]);
    loop.start();
    await loop.drain({ cancelActive: false });
    state.close();

    const finished = state.getLocalRun(runId);
    expect(finished?.status).toBe("failed");
    expect(finished?.terminal).toMatchObject({
      type: "failed",
      failure: { code: "reply_undelivered", runtime_type: "claude" },
    });
  });

  it("P1-1 & P1-2: delivers truncated Pi prose via truncatedReplyTarget without reply_not_sent and binds truncatedMessageId strictly to that partial message", async () => {
    const publishedUpdates: RuntimeStatusUpdate[] = [];
    const statusPublisher: RuntimeStatusPublisher = {
      open: async () => ({
        publish: async (updates) => {
          publishedUpdates.push(...updates);
        },
        markReady: async () => undefined,
      }),
      close: async () => undefined,
    };

    const readReplyStatus = vi.fn(async () => ({
      replied: false,
      repliedInboxIds: [],
    }));
    const composed = composeContextFeatures({
      context: makeMetaContext(),
      features: [createRoomReplyGuardFeature({ readReplyStatus })],
    });
    const state = Object.assign(
      new TestContextRuntimeState({
        databasePath: ":memory:",
        ref: ROOM_REF,
      }),
      { executionEpoch: () => "epoch-trunc-1" },
    );
    vi.spyOn(state, "hasLocalRunReplied").mockReturnValue(true);
    const { logger } = createSilentLogger();

    const humanMsg = {
      messageId: "msg-human-1",
      rawMessage: "@Helper write a long guide",
      segments: [{ type: "text", content: "@Helper write a long guide" }],
      acceptedNotification: {
        inboxId: "room:room-1",
        messages: [
          {
            id: "msg-human-1",
            mentioned: true,
            authorType: "user",
            messageKind: "conversation",
          },
        ],
      },
    } as unknown as Message;

    const makeStreamingProvider = (
      runTurn: (
        spec: ExecutionSpec,
        emit: (event: RunEvent) => void,
      ) => Promise<RunResult>,
    ): AgentProvider => ({
      createSession: async () => ({ threadId: "thread-1" }),
      resumeSession: async (session) => session,
      startRun: async (_session, _input, spec) => {
        const eventsQueue: RunEvent[] = [];
        let wake: (() => void) | undefined;
        let done = false;
        let result!: RunResult;
        const push = (event: RunEvent) => {
          eventsQueue.push(event);
          wake?.();
          wake = undefined;
        };
        let startedPromise: Promise<RunResult> | undefined;
        const start = () => {
          if (!startedPromise) {
            startedPromise = runTurn(spec, push).then((res) => {
              result = res;
              done = true;
              wake?.();
              wake = undefined;
              return res;
            });
          }
          return startedPromise;
        };
        return {
          steerTarget: { turnId: "turn-1" },
          events: (async function* (): AsyncIterable<RunEvent> {
            yield { type: "run.started" };
            void start();
            while (!done || eventsQueue.length > 0) {
              if (eventsQueue.length === 0) {
                await new Promise<void>((resolve) => {
                  wake = resolve;
                });
                continue;
              }
              yield eventsQueue.shift()!;
            }
          })(),
          wait: async () => (await start(), result),
          cancel: () => undefined,
        };
      },
      steer: async () => ({ turnId: "turn-1" }),
      close: async () => undefined,
    });

    const provider = makeStreamingProvider(async (spec, emit) => {
      emit({
        type: "model.responded",
        startedAtUnixMs: 1_000,
        firstItemAtUnixMs: 1_200,
        respondedAtUnixMs: 4_000,
        granularity: "delta",
        model: "localmodels-lib-qwen/Qwen3-14B",
        engine: "llama.cpp",
        truncatedReason: "max_tokens",
        usage: { input: 200, cacheRead: 0, cacheWrite: 0, output: 2048 },
      });
      const decision = await spec.onStopHook!(
        {
          runtime: "pi",
          attempt: 0,
          stopHookActive: false,
          truncatedPartialReply: true,
        },
        new AbortController().signal,
      );
      expect(decision).toEqual({
        action: "block",
        reason: ROOM_REPLY_REMINDER,
        truncatedReplyTarget: { messageId: "msg-human-1" },
      });
      emit({
        type: "tool.called",
        callId: "truncated-reply-msg-human-1",
        toolName: "send_message",
        input: { command: "teamhub message send" },
        observedAtUnixMs: 4_050,
      });
      emit({
        type: "activity.started",
        activityId: "act-trunc-1",
        kind: "message",
        title: "send_message",
      });
      emit({
        type: "tool.returned",
        callId: "truncated-reply-msg-human-1",
        toolName: "send_message",
        isError: false,
        output: JSON.stringify({ truncated_message_id: "msg_partial_e2e" }),
        observedAtUnixMs: 4_100,
      });
      emit({
        type: "activity.finished",
        activityId: "act-trunc-1",
        outcome: "succeeded",
      });
      return { finalResponse: "Section 1: Overview..." };
    });

    const loop = new RunLoop({
      logger,
      executionContextRef: ROOM_REF,
      provider,
      runtimeName: "pi",
      runtimeSession: { threadId: "session-trunc-1" },
      runtimeStatusPublisher: statusPublisher,
      state,
      prepareInput: (m) => m,
      onRunEvent: () => [],
      onRunBeforeStop: (input, signal) =>
        composed.evaluateRunBeforeStop(input, signal),
    });

    const runId = state.enqueueTrustedTurn([humanMsg]);
    loop.start();
    await loop.drain({ cancelActive: false });
    state.close();

    const finished = state.getLocalRun(runId);
    expect(finished?.status).toBe("succeeded");
    const finalUsage = publishedUpdates
      .filter(
        (u): u is RuntimeUsageUpdatedEvent =>
          u.type === "usage.updated" && u.final === true,
      )
      .at(-1);
    expect(finalUsage?.truncatedReason).toBe("max_tokens");
    expect(finalUsage?.truncatedMessageId).toBe("msg_partial_e2e");

    // 2. Post-reply private cutoff when an earlier complete Room reply already landed:
    // guard returns allow, no partial send runs, and final usage.updated omits
    // top-level truncatedReason & truncatedMessageId so the earlier reply stays clean.
    const postReplyUpdates: RuntimeStatusUpdate[] = [];
    const postReplyPublisher: RuntimeStatusPublisher = {
      open: async () => ({
        publish: async (updates) => {
          postReplyUpdates.push(...updates);
        },
        markReady: async () => undefined,
      }),
      close: async () => undefined,
    };
    const alreadyAnswered = composeContextFeatures({
      context: makeMetaContext(),
      features: [
        createRoomReplyGuardFeature({
          readReplyStatus: async () => ({
            replied: true,
            repliedInboxIds: ["room:room-1"],
          }),
        }),
      ],
    });
    const postReplyState = Object.assign(
      new TestContextRuntimeState({
        databasePath: ":memory:",
        ref: ROOM_REF,
      }),
      { executionEpoch: () => "epoch-trunc-2" },
    );
    vi.spyOn(postReplyState, "hasLocalRunReplied").mockReturnValue(true);

    const postReplyProvider = makeStreamingProvider(async (spec, emit) => {
      emit({
        type: "activity.started",
        activityId: "act-earlier-complete",
        kind: "message",
        title: "send_message",
      });
      emit({
        type: "activity.finished",
        activityId: "act-earlier-complete",
        outcome: "succeeded",
      });
      emit({
        type: "model.responded",
        startedAtUnixMs: 5_000,
        firstItemAtUnixMs: 5_200,
        respondedAtUnixMs: 7_000,
        granularity: "delta",
        model: "localmodels-lib-qwen/Qwen3-14B",
        engine: "llama.cpp",
        truncatedReason: "max_tokens",
        usage: { input: 200, cacheRead: 0, cacheWrite: 0, output: 2048 },
      });
      const decision = await spec.onStopHook!(
        {
          runtime: "pi",
          attempt: 0,
          stopHookActive: false,
          truncatedPartialReply: true,
        },
        new AbortController().signal,
      );
      expect(decision).toEqual({ action: "allow" });
      return { finalResponse: "private post-reply commentary cut off" };
    });

    const postReplyLoop = new RunLoop({
      logger,
      executionContextRef: ROOM_REF,
      provider: postReplyProvider,
      runtimeName: "pi",
      runtimeSession: { threadId: "session-trunc-2" },
      runtimeStatusPublisher: postReplyPublisher,
      state: postReplyState,
      prepareInput: (m) => m,
      onRunEvent: () => [],
      onRunBeforeStop: (input, signal) =>
        alreadyAnswered.evaluateRunBeforeStop(input, signal),
    });
    const postReplyRunId = postReplyState.enqueueTrustedTurn([humanMsg]);
    postReplyLoop.start();
    await postReplyLoop.drain({ cancelActive: false });
    postReplyState.close();

    expect(postReplyState.getLocalRun(postReplyRunId)?.status).toBe(
      "succeeded",
    );
    const postReplyFinalUsage = postReplyUpdates
      .filter(
        (u): u is RuntimeUsageUpdatedEvent =>
          u.type === "usage.updated" && u.final === true,
      )
      .at(-1);
    expect(postReplyFinalUsage?.truncatedReason).toBeUndefined();
    expect(postReplyFinalUsage?.truncatedMessageId).toBeUndefined();
  });

  it("backgroundWait returns replyConfirmed only when replied and no steer arrived", async () => {
    let repliedInDb = false;
    const readReplyStatus = vi.fn(async () => ({ replied: repliedInDb }));
    const composed = composeContextFeatures({
      context: makeMetaContext(),
      features: [createRoomReplyGuardFeature({ readReplyStatus })],
    });
    const state = new TestContextRuntimeState({
      databasePath: ":memory:",
      ref: ROOM_REF,
    });
    vi.spyOn(state, "hasLocalRunReplied").mockImplementation(() => repliedInDb);
    const { logger } = createSilentLogger();

    let releaseAfterFirstProbes!: () => void;
    const waitForSteer = new Promise<void>((resolve) => {
      releaseAfterFirstProbes = resolve;
    });
    let probesReady!: () => void;
    const readyForSteer = new Promise<void>((resolve) => {
      probesReady = resolve;
    });
    const decisions: Array<{
      readonly action: string;
      readonly replyConfirmed?: boolean;
    }> = [];
    const provider = new StopHookFakeProvider(async (spec) => {
      // 1. Unreplied (--continuing or silent): allow without replyConfirmed.
      decisions.push(
        await spec.onStopHook!(
          {
            runtime: "antigravity",
            attempt: 0,
            stopHookActive: false,
            backgroundWait: true,
          },
          new AbortController().signal,
        ),
      );
      // 2. Replied before any steer: allow with replyConfirmed=true.
      repliedInDb = true;
      decisions.push(
        await spec.onStopHook!(
          {
            runtime: "antigravity",
            attempt: 0,
            stopHookActive: false,
            backgroundWait: true,
          },
          new AbortController().signal,
        ),
      );
      probesReady();
      await waitForSteer;
      // 3. After a steer landed, run-scoped reply status is stale -> must not confirm.
      decisions.push(
        await spec.onStopHook!(
          {
            runtime: "antigravity",
            attempt: 0,
            stopHookActive: false,
            backgroundWait: true,
          },
          new AbortController().signal,
        ),
      );
      return { finalResponse: "" };
    });

    const loop = new RunLoop({
      logger,
      executionContextRef: ROOM_REF,
      provider,
      runtimeName: "antigravity",
      runtimeSession: { threadId: "session-bg-1" },
      state,
      prepareInput: (m) => m,
      onRunEvent: () => [],
      onRunBeforeStop: (input, signal) =>
        composed.evaluateRunBeforeStop(input, signal),
    });

    const runId = state.enqueueTrustedTurn([
      makeRoomMessage("m1", "@Helper hi", true),
    ]);
    loop.start();
    await readyForSteer;
    const steerMsg = {
      ...makeRoomMessage("m2", "@Helper wait also run tests", true),
      acceptedNotification: {
        inboxId: "room:room-1",
        messages: [
          {
            mentioned: true,
            authorType: "user",
            messageKind: "conversation",
            deliveryMode: "steer",
          },
        ],
      },
    } as unknown as Message;
    const steer = state.queueMessageSteer(steerMsg, { runId });
    await loop.steer(steer.groupId, [steerMsg], new AbortController().signal);
    releaseAfterFirstProbes();
    await loop.drain({ cancelActive: false });
    state.close();

    expect(decisions).toEqual([
      { action: "allow" },
      { action: "allow", replyConfirmed: true },
      { action: "allow" },
    ]);
    expect(readReplyStatus).toHaveBeenCalledTimes(2);
    expect(state.getLocalRun(runId)?.status).toBe("succeeded");
  });

  it("backgroundWait suppresses replyConfirmed on resumed attempts so prior-attempt replies cannot settle early", async () => {
    const readReplyStatus = vi.fn(async () => ({ replied: true }));
    const composed = composeContextFeatures({
      context: makeMetaContext(),
      features: [createRoomReplyGuardFeature({ readReplyStatus })],
    });
    const state = new TestContextRuntimeState({
      databasePath: ":memory:",
      ref: ROOM_REF,
    });
    vi.spyOn(state, "hasLocalRunReplied").mockReturnValue(true);
    const { logger } = createSilentLogger();

    const decisions: Array<{
      readonly action: string;
      readonly replyConfirmed?: boolean;
    }> = [];
    const provider = new StopHookFakeProvider(async (spec) => {
      decisions.push(
        await spec.onStopHook!(
          {
            runtime: "antigravity",
            attempt: 0,
            stopHookActive: true,
            backgroundWait: true,
          },
          new AbortController().signal,
        ),
      );
      return { finalResponse: "" };
    });

    const loop = new RunLoop({
      logger,
      executionContextRef: ROOM_REF,
      provider,
      runtimeName: "antigravity",
      runtimeSession: { threadId: "session-bg-resumed" },
      state,
      prepareInput: (m) => m,
      onRunEvent: () => [],
      onRunBeforeStop: (input, signal) =>
        composed.evaluateRunBeforeStop(input, signal),
    });

    const runId = state.enqueueTrustedTurn([
      makeRoomMessage("m1", "@Helper hi", true),
    ]);
    // Simulate a reclaimed / resumed Run (Attempt 2 after yield or recovery).
    const claimLocal = state.claimLocalRun.bind(state);
    vi.spyOn(state, "claimLocalRun").mockImplementation(() => {
      const claimed = claimLocal();
      return claimed ? { ...claimed, attemptCount: 2 } : null;
    });

    loop.start();
    await loop.drain({ cancelActive: false });
    state.close();

    expect(decisions).toEqual([{ action: "allow" }]);
    expect(readReplyStatus).not.toHaveBeenCalled();
    expect(state.getLocalRun(runId)?.status).toBe("succeeded");
  });
});
