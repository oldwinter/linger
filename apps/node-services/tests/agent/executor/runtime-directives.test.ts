import { describe, expect, it, vi } from "vitest";

import type {
  RuntimeOperationRequest,
  RunEvent as WireRunEvent,
} from "@linger/wire-contracts/runner-gateway/types";
import { RunLoop } from "../../../src/agent/executor/run-loop.js";
import type {
  AgentInput,
  AgentProvider,
  AgentRun,
  RunEvent,
  RunResult,
} from "../../../src/agent/executor/provider.js";
import { createRuntimeTeamHubCliConfiguration } from "../../../src/agent/executor/local-backend.js";
import {
  createRuntimeStatusPublisher,
  type RuntimeStatusPublisher,
  type RuntimeStatusUpdate,
} from "../../../src/agent/executor/runtime-status.js";
import {
  DEFAULT_WAITING_BACKGROUND_IDLE_TIMEOUT_MS,
  GOAL_WAITING_BACKGROUND_IDLE_TIMEOUT_MS,
  resolveWaitingBackgroundIdleTimeoutMs,
} from "../../../src/agent/executor/waiting-background-watchdog.js";
import {
  acceptedNotificationInput,
  isGoalModeDirectives,
  normalizeRuntimeDirectives,
  renderAcceptedNotification,
  runtimeDirectivesApplyToRuntime,
  sanitizeRuntimeDirectivePromptBody,
  selectBatchRuntimeDirectives,
} from "../../../src/agent/prompt/accepted-notification.js";
import { createAgentLogger } from "../../../src/agent/observability/agent-log.js";
import { RemoteCodexProvider } from "../../../src/agent/runner-gateway/remote-codex-provider.js";
import type {
  RunnerOperation,
  RunnerOperationDispatcher,
} from "../../../src/agent/runner-gateway/runner-gateway.js";
import { Deferred } from "../test-support/fake-activator.js";
import { TestContextRuntimeState } from "../test-support/context-runtime-state.js";

class InteractiveTestRun implements AgentRun {
  readonly #queue: RunEvent[] = [];
  readonly #waiters: Array<(result: IteratorResult<RunEvent>) => void> = [];
  readonly #result = new Deferred<RunResult>();
  #closed = false;
  canceled = false;

  readonly events: AsyncIterable<RunEvent> = {
    [Symbol.asyncIterator]: () => ({
      next: () => {
        const nextEvent = this.#queue.shift();
        if (nextEvent !== undefined) {
          return Promise.resolve({ done: false, value: nextEvent });
        }
        if (this.#closed) {
          return Promise.resolve({ done: true, value: undefined });
        }
        return new Promise<IteratorResult<RunEvent>>((resolve) => {
          this.#waiters.push(resolve);
        });
      },
    }),
  };

  emit(event: RunEvent): void {
    if (this.#closed) return;
    const waiter = this.#waiters.shift();
    if (waiter) {
      waiter({ done: false, value: event });
    } else {
      this.#queue.push(event);
    }
  }

  #closeEvents(): void {
    if (this.#closed) return;
    this.#closed = true;
    while (this.#waiters.length > 0) {
      this.#waiters.shift()?.({ done: true, value: undefined });
    }
  }

  wait(): Promise<RunResult> {
    return this.#result.promise;
  }

  cancel(): void {
    this.canceled = true;
  }

  succeed(finalResponse = "done"): void {
    this.#closeEvents();
    this.#result.resolve({ finalResponse });
  }

  fail(error: Error): void {
    this.#closeEvents();
    this.#result.reject(error);
  }
}

function createRecordingStatusPublisher() {
  const published: RuntimeStatusUpdate[] = [];
  const publisher: RuntimeStatusPublisher = {
    async open(input) {
      if (input.initialStatus) {
        published.push(input.initialStatus);
      }
      return {
        publish(updates) {
          published.push(...updates);
        },
        markReady() {
          published.push({ type: "status.changed", status: "working" });
        },
      };
    },
    async close() {},
  };
  return { publisher, published };
}

describe("runtime_directives extraction, passthrough, watchdog, and goal_state", () => {
  it("extracts runtime_directives preferring newest user message and excluding usage", () => {
    const payload = {
      messageId: "input-1",
      rawMessage: "",
      segments: [{ type: "text", content: "" }],
      sourceInboxIds: ["room:room-1"],
      acceptedNotification: {
        inboxId: "room:room-1",
        after: "0",
        through: "3",
        messages: [
          {
            id: "msg-1",
            body: "/plan old",
            author: "Alice",
            authorType: "user",
            mentioned: true,
            runtimeDirectives: {
              runtime: "antigravity",
              commands: ["/plan"],
              prompt_body: "old objective",
            },
          },
          {
            id: "msg-2",
            body: "/goal Ship PR 2",
            author: "Alice",
            authorType: "user",
            mentioned: true,
            runtimeDirectives: {
              runtime: "Antigravity",
              commands: ["/Goal", "usage", "goal", "plan"],
              prompt_body: "  Ship PR 2\nwith tests  ",
            },
          },
          {
            id: "msg-3",
            body: "agent reply",
            author: "Bot",
            authorType: "agent",
            mentioned: false,
            runtimeDirectives: {
              runtime: "antigravity",
              commands: ["should-ignore-agent"],
            },
          },
        ],
      },
    };

    const msg = acceptedNotificationInput(payload);
    expect(msg.runtimeDirectives).toEqual({
      runtime: "antigravity",
      commands: ["goal", "plan"],
      prompt_body: "Ship PR 2\nwith tests",
    });

    const rendered = renderAcceptedNotification(payload);
    expect(rendered.runtimeDirectives).toEqual(msg.runtimeDirectives);
    expect(selectBatchRuntimeDirectives([msg])).toEqual(msg.runtimeDirectives);
    expect(isGoalModeDirectives(msg.runtimeDirectives, "antigravity")).toBe(
      true,
    );
    expect(isGoalModeDirectives(msg.runtimeDirectives, "codex")).toBe(false);
    expect(isGoalModeDirectives({ commands: ["goal"] }, "claude")).toBe(false);
    expect(
      runtimeDirectivesApplyToRuntime(msg.runtimeDirectives, "codex"),
    ).toBe(false);
    expect(
      runtimeDirectivesApplyToRuntime(msg.runtimeDirectives, "antigravity"),
    ).toBe(true);
    expect(
      sanitizeRuntimeDirectivePromptBody(" /usage /GOAL\n/etc/hosts check "),
    ).toBe("/etc/hosts check");
    // P1-3: >64-char leading slash token must not halt stripping and smuggle /usage.
    expect(
      sanitizeRuntimeDirectivePromptBody(`/${"a".repeat(65)} /usage hello`),
    ).toBe("hello");
    // P1-3: Raw prompt_body exceeding 50,000 runes must be rejected BEFORE stripping.
    expect(
      normalizeRuntimeDirectives({
        runtime: "antigravity",
        commands: ["goal"],
        prompt_body: `${"/usage ".repeat(8000)}ok`,
      }),
    ).toBeUndefined();
  });

  it("forwards runtime_directives from acceptedNotification through RunLoop, local-backend, and RemoteCodexProvider onto run.start and omits when absent", async () => {
    const capturedRequests: RuntimeOperationRequest[] = [];
    const dispatcher: RunnerOperationDispatcher = {
      async startOperation(input) {
        capturedRequests.push(input.request);
        async function* events(): AsyncGenerator<WireRunEvent> {
          yield {
            type: "run.started",
            turn_id: "turn-1",
            session: { threadId: "agy-session-1" },
          };
          yield {
            type: "message.delta",
            message_id: "msg-out-1",
            delta: "Done.",
          };
        }
        const operation: RunnerOperation = {
          operationId: "op-1",
          events: events(),
          result: Promise.resolve({
            type: "run",
            final_response: "Done.",
            session: { threadId: "agy-session-1" },
          }),
          async input() {
            return { turnId: "turn-1" };
          },
          async cancel() {},
        };
        return operation;
      },
    };

    const remoteProvider = new RemoteCodexProvider({
      dispatcher,
      runtime: { type: "antigravity", model: "gemini-3-pro" },
      target: {
        tenantId: "tenant-1",
        runnerId: "runner-1",
        executionContextKey: "ctx-1",
        runtimeInstanceId: "rt-1",
        contextViewRef: { view_digest: "a".repeat(64) },
        agentId: "agent-1",
        workspaceGrantId: "grant-1",
      },
      contextRunResources: {
        async resolve() {
          return { mcp_servers: [] };
        },
        currentContextViewRef: () => ({ view_digest: "a".repeat(64) }),
      },
    });
    const session = await remoteProvider.createSession({
      workingDirectory: "/workspace",
      threadName: "room-1",
      sandboxMode: "workspace-write",
      resources: { mcpServers: [] },
    });

    const cliConfig = createRuntimeTeamHubCliConfiguration({
      ensure: async () => {},
      buildRunContext: ({ runId }) => ({
        ...(runId ? { run_id: runId } : {}),
        scope: { kind: "room", id: "room-1" },
      }),
    });

    const wrappedProvider: AgentProvider = {
      ...remoteProvider,
      createSession: remoteProvider.createSession.bind(remoteProvider),
      resumeSession: remoteProvider.resumeSession.bind(remoteProvider),
      steer: remoteProvider.steer.bind(remoteProvider),
      close: remoteProvider.close.bind(remoteProvider),
      async startRun(activeSession, input, spec) {
        const prepared = await cliConfig.prepareRunInput(
          input,
          spec.signal ?? new AbortController().signal,
        );
        return remoteProvider.startRun(activeSession, prepared, spec);
      },
    };

    const state = new TestContextRuntimeState({
      databasePath: ":memory:",
      ref: { kind: "meta", agentId: "agent-1", roomId: "room-1" },
    });
    const loop = new RunLoop({
      logger: createAgentLogger({ component: "directives-test" }),
      provider: wrappedProvider,
      state,
      prepareInput: (value) => value,
      onRunEvent: () => [],
      runtimeName: "antigravity",
      runtimeSession: session,
      executionContextRef: {
        kind: "meta",
        agentId: "agent-1",
        roomId: "room-1",
      },
    });

    const directiveMsg = acceptedNotificationInput({
      messageId: "in-dir-1",
      rawMessage: "",
      segments: [{ type: "text", content: "" }],
      sourceInboxIds: ["room:room-1"],
      acceptedNotification: {
        inboxId: "room:room-1",
        after: "0",
        through: "1",
        messages: [
          {
            id: "msg-dir-1",
            body: "/goal Finish PR 2 cleanly",
            author: "Owner",
            authorType: "user",
            mentioned: true,
            runtimeDirectives: {
              runtime: "antigravity",
              commands: ["goal"],
              prompt_body: "Finish PR 2 cleanly",
            },
          },
        ],
      },
    });
    const run1 = state.enqueueTrustedTurn([directiveMsg]);
    loop.start();
    await vi.waitFor(() =>
      expect(state.getLocalRun(run1)?.status).toBe("succeeded"),
    );

    const plainMsg = acceptedNotificationInput({
      messageId: "in-plain-2",
      rawMessage: "",
      segments: [{ type: "text", content: "" }],
      sourceInboxIds: ["room:room-1"],
      acceptedNotification: {
        inboxId: "room:room-1",
        after: "1",
        through: "2",
        messages: [
          {
            id: "msg-plain-2",
            body: "Regular follow-up question",
            author: "Owner",
            authorType: "user",
            mentioned: true,
          },
        ],
      },
    });
    const run2 = state.enqueueTrustedTurn([plainMsg]);
    loop.start();
    await vi.waitFor(() =>
      expect(state.getLocalRun(run2)?.status).toBe("succeeded"),
    );

    await loop.drain({ cancelActive: false });
    state.close();

    expect(capturedRequests).toHaveLength(2);
    expect(capturedRequests[0]?.runtime_directives).toEqual({
      runtime: "antigravity",
      commands: ["goal"],
      prompt_body: "Finish PR 2 cleanly",
    });
    expect("runtimeDirectives" in (capturedRequests[0]?.input ?? {})).toBe(
      false,
    );
    expect("runtime_directives" in (capturedRequests[0]?.input ?? {})).toBe(
      false,
    );

    expect("runtime_directives" in (capturedRequests[1] ?? {})).toBe(false);
  });

  it("elevates WaitingBackgroundWatchdog idle timeout to 30m only for Antigravity Goal runs while keeping 15m for non-goal and non-Antigravity runs", () => {
    expect(
      resolveWaitingBackgroundIdleTimeoutMs(
        DEFAULT_WAITING_BACKGROUND_IDLE_TIMEOUT_MS,
        { runtime: "antigravity", commands: ["goal"], prompt_body: "ship" },
        "antigravity",
      ),
    ).toBe(GOAL_WAITING_BACKGROUND_IDLE_TIMEOUT_MS);

    expect(
      resolveWaitingBackgroundIdleTimeoutMs(
        DEFAULT_WAITING_BACKGROUND_IDLE_TIMEOUT_MS,
        { commands: ["plan", "goal"] },
        "antigravity",
      ),
    ).toBe(GOAL_WAITING_BACKGROUND_IDLE_TIMEOUT_MS);

    const explicitHigher = 45 * 60 * 1_000;
    expect(
      resolveWaitingBackgroundIdleTimeoutMs(
        explicitHigher,
        {
          runtime: "antigravity",
          commands: ["goal"],
        },
        "antigravity",
      ),
    ).toBe(explicitHigher);

    // Non-goal runs stay at 15m.
    expect(
      resolveWaitingBackgroundIdleTimeoutMs(
        DEFAULT_WAITING_BACKGROUND_IDLE_TIMEOUT_MS,
        undefined,
        "antigravity",
      ),
    ).toBe(DEFAULT_WAITING_BACKGROUND_IDLE_TIMEOUT_MS);
    expect(
      resolveWaitingBackgroundIdleTimeoutMs(
        DEFAULT_WAITING_BACKGROUND_IDLE_TIMEOUT_MS,
        { runtime: "antigravity", commands: ["plan"] },
        "antigravity",
      ),
    ).toBe(DEFAULT_WAITING_BACKGROUND_IDLE_TIMEOUT_MS);
    // P1-1: Non-Antigravity executing runtimes (Codex / Claude) stay at 15m even when runtime is omitted.
    expect(
      resolveWaitingBackgroundIdleTimeoutMs(
        DEFAULT_WAITING_BACKGROUND_IDLE_TIMEOUT_MS,
        { runtime: "antigravity", commands: ["goal"] },
        "codex",
      ),
    ).toBe(DEFAULT_WAITING_BACKGROUND_IDLE_TIMEOUT_MS);
    expect(
      resolveWaitingBackgroundIdleTimeoutMs(
        DEFAULT_WAITING_BACKGROUND_IDLE_TIMEOUT_MS,
        { commands: ["goal"] },
        "claude",
      ),
    ).toBe(DEFAULT_WAITING_BACKGROUND_IDLE_TIMEOUT_MS);
    expect(
      resolveWaitingBackgroundIdleTimeoutMs(
        DEFAULT_WAITING_BACKGROUND_IDLE_TIMEOUT_MS,
        { runtime: "codex", commands: ["goal"] },
        "antigravity",
      ),
    ).toBe(DEFAULT_WAITING_BACKGROUND_IDLE_TIMEOUT_MS);
  });

  it("keeps Goal run alive past 15m waiting_background and times out at 30m in RunLoop", async () => {
    vi.useFakeTimers();
    try {
      const state = new TestContextRuntimeState({
        databasePath: ":memory:",
        ref: { kind: "meta", agentId: "agent-1", roomId: "room-1" },
      });
      const held = new InteractiveTestRun();
      const provider: AgentProvider = {
        startRun: vi.fn<AgentProvider["startRun"]>().mockResolvedValue(held),
        createSession: async () => ({}),
        resumeSession: async (session) => session,
        steer: async () => ({ turnId: "turn-1" }),
        close: async () => {},
      };
      const loop = new RunLoop({
        logger: createAgentLogger({ component: "goal-watchdog-test" }),
        provider,
        state,
        prepareInput: (value) => value,
        onRunEvent: () => [],
        runtimeName: "antigravity",
        runtimeSession: { threadId: "thread-1" },
        waitingBackgroundIdleTimeoutMs:
          DEFAULT_WAITING_BACKGROUND_IDLE_TIMEOUT_MS,
      });

      const runId = state.enqueueTrustedTurn([
        {
          messageId: "msg-goal-wd",
          rawMessage: "/goal long work",
          segments: [{ type: "text", content: "/goal long work" }],
          runtimeDirectives: {
            runtime: "antigravity",
            commands: ["goal"],
            prompt_body: "long work",
          },
        },
      ]);
      loop.start();
      await vi.waitFor(() =>
        expect(provider.startRun).toHaveBeenCalledTimes(1),
      );

      held.emit({ type: "status.changed", status: "waiting_background" });
      await vi.advanceTimersByTimeAsync(20 * 60 * 1_000);
      expect(held.canceled).toBe(false);

      await vi.advanceTimersByTimeAsync(11 * 60 * 1_000);
      expect(held.canceled).toBe(true);
      held.fail(new Error("waiting_background_timeout"));
      await vi.waitFor(() =>
        expect(state.getLocalRun(runId)?.status).toBe("failed"),
      );
      await loop.drain({ cancelActive: false });
      state.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("emits goal_state active -> completed on normal Goal run completion and active -> cancelled on abort", async () => {
    const { publisher, published } = createRecordingStatusPublisher();
    const state = new TestContextRuntimeState({
      databasePath: ":memory:",
      ref: { kind: "meta", agentId: "agent-1", roomId: "room-1" },
    });
    Object.assign(state, { executionEpoch: () => "agent-epoch-1" });
    const first = new InteractiveTestRun();
    const second = new InteractiveTestRun();
    const provider: AgentProvider = {
      startRun: vi
        .fn<AgentProvider["startRun"]>()
        .mockResolvedValueOnce(first)
        .mockResolvedValueOnce(second),
      createSession: async () => ({}),
      resumeSession: async (session) => session,
      steer: async () => ({ turnId: "turn-1" }),
      close: async () => {},
    };
    const loop = new RunLoop({
      logger: createAgentLogger({ component: "goal-state-test" }),
      provider,
      state,
      prepareInput: (value) => value,
      onRunEvent: () => [],
      runtimeName: "antigravity",
      runtimeSession: { threadId: "thread-1" },
      executionContextRef: {
        kind: "meta",
        agentId: "agent-1",
        roomId: "room-1",
      },
      runtimeStatusPublisher: publisher,
    });

    const run1 = state.enqueueTrustedTurn([
      {
        messageId: "msg-goal-1",
        rawMessage: "/goal Ship feature A",
        segments: [{ type: "text", content: "/goal Ship feature A" }],
        sourceInboxIds: ["room:room-1"],
        runtimeDirectives: {
          runtime: "antigravity",
          commands: ["goal"],
          prompt_body: "Ship feature A",
        },
      },
    ]);
    loop.start();
    await vi.waitFor(() => expect(provider.startRun).toHaveBeenCalledTimes(1));
    await vi.waitFor(() =>
      expect(
        published.some(
          (ev) =>
            ev.type === "status.changed" && ev.goalState?.status === "active",
        ),
      ).toBe(true),
    );
    first.succeed("Finished A");
    await vi.waitFor(() =>
      expect(state.getLocalRun(run1)?.status).toBe("succeeded"),
    );

    const run1GoalStates = published
      .filter(
        (ev): ev is Extract<RuntimeStatusUpdate, { type: "status.changed" }> =>
          ev.type === "status.changed" && ev.goalState !== undefined,
      )
      .map((ev) => ev.goalState!);
    expect(run1GoalStates.map((g) => g.status)).toEqual([
      "active",
      "completed",
    ]);
    expect(run1GoalStates[0]?.objective).toBe("Ship feature A");
    expect(run1GoalStates[0]?.started_at).toBeTruthy();

    published.length = 0;

    const run2 = state.enqueueTrustedTurn([
      {
        messageId: "msg-goal-2",
        rawMessage: "/goal Ship feature B",
        segments: [{ type: "text", content: "/goal Ship feature B" }],
        sourceInboxIds: ["room:room-1"],
        runtimeDirectives: {
          runtime: "antigravity",
          commands: ["goal"],
          prompt_body: "Ship feature B",
        },
      },
    ]);
    loop.start();
    await vi.waitFor(() => expect(provider.startRun).toHaveBeenCalledTimes(2));
    await vi.waitFor(() =>
      expect(
        published.some(
          (ev) =>
            ev.type === "status.changed" && ev.goalState?.status === "active",
        ),
      ).toBe(true),
    );
    second.fail(new Error("aborted"));
    await vi.waitFor(() =>
      expect(state.getLocalRun(run2)?.status).toBe("failed"),
    );

    const run2GoalStates = published
      .filter(
        (ev): ev is Extract<RuntimeStatusUpdate, { type: "status.changed" }> =>
          ev.type === "status.changed" && ev.goalState !== undefined,
      )
      .map((ev) => ev.goalState!);
    expect(run2GoalStates.map((g) => g.status)).toEqual([
      "active",
      "cancelled",
    ]);

    await loop.drain({ cancelActive: false });
    state.close();
  });

  it("queues a slash steer for exactly one new run.start with its arguments intact", async () => {
    const ref = { kind: "meta", agentId: "agent-1", roomId: "room-1" } as const;
    const state = new TestContextRuntimeState({
      databasePath: ":memory:",
      ref,
    });
    const first = new InteractiveTestRun();
    const second = new InteractiveTestRun();
    const startRun = vi
      .fn<AgentProvider["startRun"]>()
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(second);
    const steer = vi
      .fn<AgentProvider["steer"]>()
      .mockResolvedValue({ turnId: "turn-1" });
    const loop = new RunLoop({
      logger: createAgentLogger({ component: "slash-steer-test" }),
      provider: {
        startRun,
        steer,
        createSession: async () => ({}),
        resumeSession: async (session) => session,
        close: async () => {},
      },
      state,
      prepareInput: (value) => value,
      onRunEvent: () => [],
      runtimeName: "antigravity",
      runtimeSession: { threadId: "thread-1" },
      executionContextRef: ref,
    });
    const directives = {
      runtime: "antigravity",
      commands: ["goal"],
      prompt_body: "Ship\nwith tests",
    };
    const followUp = acceptedNotificationInput({
      messageId: "in-steer-goal",
      rawMessage: "/goal Ship\nwith tests",
      segments: [{ type: "text", content: "/goal Ship\nwith tests" }],
      sourceInboxIds: ["room:room-1"],
      acceptedNotification: {
        inboxId: "room:room-1",
        after: "1",
        through: "2",
        messages: [
          {
            id: "msg-steer-goal",
            body: "/goal Ship\nwith tests",
            author: "Owner",
            authorType: "user",
            mentioned: true,
            deliveryMode: "steer",
            runtimeDirectives: directives,
          },
        ],
      },
    });
    try {
      state.enqueueTrustedTurn([
        {
          messageId: "msg-first",
          rawMessage: "First",
          segments: [{ type: "text", content: "First" }],
          sourceInboxIds: ["room:room-1"],
        },
      ]);
      loop.start();
      await vi.waitFor(() => expect(startRun).toHaveBeenCalledTimes(1));
      const group = state.openSteerGroup([followUp]);
      await loop.steer(
        group.groupId,
        group.messages,
        new AbortController().signal,
        "room:room-1",
      );
      expect(steer).not.toHaveBeenCalled();
      first.succeed("Done");
      await vi.waitFor(() => expect(startRun).toHaveBeenCalledTimes(2));
      expect(startRun.mock.calls[1]?.[1].runtimeDirectives).toEqual(directives);
    } finally {
      first.succeed("Done");
      second.succeed("Done");
      await loop.drain({ cancelActive: false });
      state.close();
    }
    expect(startRun).toHaveBeenCalledTimes(2);
  });

  it("transitions goal_state to cancelled on soft-cancel steer and keeps cancelled when steered run settles", async () => {
    const { publisher, published } = createRecordingStatusPublisher();
    const state = new TestContextRuntimeState({
      databasePath: ":memory:",
      ref: { kind: "meta", agentId: "agent-1", roomId: "room-1" },
    });
    Object.assign(state, { executionEpoch: () => "agent-epoch-1" });
    const held = new InteractiveTestRun();
    const steeredInputs: AgentInput[] = [];
    const provider: AgentProvider = {
      startRun: vi.fn<AgentProvider["startRun"]>().mockResolvedValue(held),
      createSession: async () => ({}),
      resumeSession: async (session) => session,
      steer: vi.fn<AgentProvider["steer"]>(async (_run, options) => {
        steeredInputs.push(options.input);
        return { turnId: "turn-1" };
      }),
      close: async () => {},
    };
    const loop = new RunLoop({
      logger: createAgentLogger({ component: "goal-soft-cancel-test" }),
      provider,
      state,
      prepareInput: (value) => value,
      onRunEvent: () => [],
      runtimeName: "antigravity",
      runtimeSession: { threadId: "thread-1" },
      executionContextRef: {
        kind: "meta",
        agentId: "agent-1",
        roomId: "room-1",
      },
      runtimeStatusPublisher: publisher,
    });

    const runId = state.enqueueTrustedTurn([
      {
        messageId: "msg-goal-soft",
        rawMessage: "/goal Build dashboard",
        segments: [{ type: "text", content: "/goal Build dashboard" }],
        sourceInboxIds: ["room:room-1"],
        runtimeDirectives: {
          runtime: "antigravity",
          commands: ["goal"],
          prompt_body: "Build dashboard",
        },
      },
    ]);
    loop.start();
    await vi.waitFor(() => expect(provider.startRun).toHaveBeenCalledTimes(1));

    const cancelSteerMessage = acceptedNotificationInput({
      messageId: "in-steer-cancel",
      rawMessage: "Stop goal and summarize",
      segments: [{ type: "text", content: "Stop goal and summarize" }],
      sourceInboxIds: ["room:room-1"],
      acceptedNotification: {
        inboxId: "room:room-1",
        after: "1",
        through: "2",
        messages: [
          {
            id: "msg-steer-cancel",
            body: "Stop goal and summarize",
            author: "Owner",
            authorType: "user",
            mentioned: true,
            deliveryMode: "steer",
            cancelGoal: true,
          },
        ],
      },
    });
    const steerGroup = state.openSteerGroup([cancelSteerMessage]);
    await loop.steer(
      steerGroup.groupId,
      steerGroup.messages,
      new AbortController().signal,
      "room:room-1",
    );
    expect(steeredInputs).toHaveLength(1);

    await vi.waitFor(() =>
      expect(
        published.some(
          (ev) =>
            ev.type === "status.changed" &&
            ev.goalState?.status === "cancelled",
        ),
      ).toBe(true),
    );

    held.succeed("Wrapped up after cancel");
    await vi.waitFor(() =>
      expect(state.getLocalRun(runId)?.status).toBe("succeeded"),
    );

    const goalStatuses = published
      .filter(
        (ev): ev is Extract<RuntimeStatusUpdate, { type: "status.changed" }> =>
          ev.type === "status.changed" && ev.goalState !== undefined,
      )
      .map((ev) => ev.goalState!.status);
    expect(goalStatuses).toEqual(["active", "cancelled"]);

    await loop.drain({ cancelActive: false });
    state.close();
  });

  it("serializes goal_state in runtime-status publisher and falls back cleanly on legacy TeamHub 400", async () => {
    const offeredBatches: unknown[] = [];
    let attempt = 0;
    const publisher = createRuntimeStatusPublisher({
      client: {
        openStatus: vi.fn().mockResolvedValue({ opened: true }),
        offerPresentationEvents: vi.fn(async (body) => {
          attempt += 1;
          offeredBatches.push(body);
          if (attempt === 1) {
            throw Object.assign(new Error("Bad Request"), { status: 400 });
          }
          return { accepted: true, event_ordinal: "1" };
        }),
      } as unknown as Parameters<
        typeof createRuntimeStatusPublisher
      >[0]["client"],
    });

    const session = await publisher.open({
      executionId: "run-goal-1",
      ref: { kind: "meta", agentId: "agent-1", roomId: "room-1" },
      epoch: "epoch-1",
      sourceInboxIds: ["room:room-1"],
      initialStatus: {
        type: "status.changed",
        status: "working",
        goalState: {
          status: "active",
          objective: "Complete PR 2",
          started_at: "2026-12-26T00:00:00Z",
          updated_at: "2026-12-26T00:00:00Z",
        },
      },
    });
    expect(session).toBeTruthy();
    expect(offeredBatches).toHaveLength(2);
    const firstBatch = offeredBatches[0] as {
      events: Array<{ event: Record<string, unknown> }>;
    };
    const secondBatch = offeredBatches[1] as {
      events: Array<{ event: Record<string, unknown> }>;
    };
    expect(firstBatch.events[0]?.event).toMatchObject({
      type: "status.changed",
      status: "working",
      goal_state: {
        status: "active",
        objective: "Complete PR 2",
        started_at: "2026-12-26T00:00:00Z",
        updated_at: "2026-12-26T00:00:00Z",
      },
    });
    expect(secondBatch.events[0]?.event).toEqual({
      type: "status.changed",
      status: "working",
    });
  });

  it("does not activate goal_state, elevate watchdog to 30m, or forward mismatched runtime_directives on Codex/Claude RunLoops (P1-1)", async () => {
    vi.useFakeTimers();
    try {
      for (const runtimeName of ["codex", "claude"] as const) {
        const { publisher, published } = createRecordingStatusPublisher();
        const state = new TestContextRuntimeState({
          databasePath: ":memory:",
          ref: { kind: "meta", agentId: "agent-1", roomId: "room-1" },
        });
        Object.assign(state, { executionEpoch: () => "agent-epoch-1" });
        const receivedInputs: AgentInput[] = [];
        const firstRun = new InteractiveTestRun();
        const secondRun = new InteractiveTestRun();
        const startRun = vi
          .fn<AgentProvider["startRun"]>()
          .mockImplementationOnce(async (_session, input) => {
            receivedInputs.push(input);
            return firstRun;
          })
          .mockImplementationOnce(async (_session, input) => {
            receivedInputs.push(input);
            return secondRun;
          });
        const provider: AgentProvider = {
          startRun,
          createSession: async () => ({}),
          resumeSession: async (session) => session,
          steer: async () => ({ turnId: "turn-1" }),
          close: async () => {},
        };
        const loop = new RunLoop({
          logger: createAgentLogger({ component: `non-agy-${runtimeName}` }),
          provider,
          state,
          prepareInput: (value) => value,
          onRunEvent: () => [],
          runtimeName,
          runtimeSession: { threadId: "thread-1" },
          executionContextRef: {
            kind: "meta",
            agentId: "agent-1",
            roomId: "room-1",
          },
          runtimeStatusPublisher: publisher,
          waitingBackgroundIdleTimeoutMs:
            DEFAULT_WAITING_BACKGROUND_IDLE_TIMEOUT_MS,
        });

        // Case A: explicit runtime="antigravity" mismatched -> omitted completely, no goal_state, 15m watchdog fires.
        const run1 = state.enqueueTrustedTurn([
          {
            messageId: `msg-mismatch-${runtimeName}`,
            rawMessage: "/goal build it",
            segments: [{ type: "text", content: "/goal build it" }],
            sourceInboxIds: ["room:room-1"],
            runtimeDirectives: {
              runtime: "antigravity",
              commands: ["goal"],
              prompt_body: "build it",
            },
          },
        ]);
        loop.start();
        await vi.waitFor(() => expect(startRun).toHaveBeenCalledTimes(1));
        expect(receivedInputs[0]?.runtimeDirectives).toBeUndefined();

        firstRun.emit({ type: "status.changed", status: "waiting_background" });
        await vi.advanceTimersByTimeAsync(16 * 60 * 1_000);
        expect(firstRun.canceled).toBe(true);
        firstRun.fail(new Error("waiting_background_timeout"));
        await vi.waitFor(() =>
          expect(state.getLocalRun(run1)?.status).toBe("failed"),
        );

        // Case B: runtime omitted with commands=["goal"] -> still NO goal_state and 15m watchdog on non-Antigravity runtime.
        const run2 = state.enqueueTrustedTurn([
          {
            messageId: `msg-omitted-rt-${runtimeName}`,
            rawMessage: "/goal build it",
            segments: [{ type: "text", content: "/goal build it" }],
            sourceInboxIds: ["room:room-1"],
            runtimeDirectives: {
              commands: ["goal"],
              prompt_body: "build it",
            },
          },
        ]);
        loop.start();
        await vi.waitFor(() => expect(startRun).toHaveBeenCalledTimes(2));
        secondRun.emit({
          type: "status.changed",
          status: "waiting_background",
        });
        await vi.advanceTimersByTimeAsync(16 * 60 * 1_000);
        expect(secondRun.canceled).toBe(true);
        secondRun.fail(new Error("waiting_background_timeout"));
        await vi.waitFor(() =>
          expect(state.getLocalRun(run2)?.status).toBe("failed"),
        );

        expect(
          published.some(
            (ev) => ev.type === "status.changed" && ev.goalState !== undefined,
          ),
        ).toBe(false);

        await loop.drain({ cancelActive: false });
        state.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("publishes goal_state cancelled (never completed) when a Goal run fails reply_not_sent on finish (P1-2)", async () => {
    const { publisher, published } = createRecordingStatusPublisher();
    const state = new TestContextRuntimeState({
      databasePath: ":memory:",
      ref: { kind: "meta", agentId: "agent-1", roomId: "room-1" },
    });
    Object.assign(state, {
      executionEpoch: () => "agent-epoch-1",
      hasLocalRunReplied: async () => false,
    });
    const held = new InteractiveTestRun();
    const provider: AgentProvider = {
      startRun: vi.fn<AgentProvider["startRun"]>().mockResolvedValue(held),
      createSession: async () => ({}),
      resumeSession: async (session) => session,
      steer: async () => ({ turnId: "turn-1" }),
      close: async () => {},
    };
    const loop = new RunLoop({
      logger: createAgentLogger({ component: "goal-reply-not-sent-test" }),
      provider,
      state,
      prepareInput: (value) => value,
      onRunEvent: () => [],
      runtimeName: "antigravity",
      runtimeSession: { threadId: "thread-1" },
      executionContextRef: {
        kind: "meta",
        agentId: "agent-1",
        roomId: "room-1",
      },
      runtimeStatusPublisher: publisher,
    });

    const msg = acceptedNotificationInput({
      messageId: "in-goal-rns",
      rawMessage: "",
      segments: [{ type: "text", content: "" }],
      sourceInboxIds: ["room:room-1"],
      acceptedNotification: {
        inboxId: "room:room-1",
        after: "0",
        through: "1",
        messages: [
          {
            id: "msg-goal-rns",
            body: "/goal Ship feature C",
            author: "Owner",
            authorType: "user",
            messageKind: "conversation",
            mentioned: true,
            runtimeDirectives: {
              runtime: "antigravity",
              commands: ["goal"],
              prompt_body: "Ship feature C",
            },
          },
        ],
      },
    });
    const runId = state.enqueueTrustedTurn([msg]);
    loop.start();
    await vi.waitFor(() => expect(provider.startRun).toHaveBeenCalledTimes(1));
    await vi.waitFor(() =>
      expect(
        published.some(
          (ev) =>
            ev.type === "status.changed" && ev.goalState?.status === "active",
        ),
      ).toBe(true),
    );

    // Provider finishes turn without posting a room reply -> #completedTerminal returns failed (reply_not_sent).
    held.succeed("Silent assistant text that never posted to Room");
    await vi.waitFor(() =>
      expect(state.getLocalRun(runId)?.status).toBe("failed"),
    );

    const goalStatuses = published
      .filter(
        (ev): ev is Extract<RuntimeStatusUpdate, { type: "status.changed" }> =>
          ev.type === "status.changed" && ev.goalState !== undefined,
      )
      .map((ev) => ev.goalState!.status);
    expect(goalStatuses).toEqual(["active", "cancelled"]);
    expect(goalStatuses).not.toContain("completed");

    await loop.drain({ cancelActive: false });
    state.close();
  });
});
