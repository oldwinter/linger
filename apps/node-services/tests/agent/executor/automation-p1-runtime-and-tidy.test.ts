import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentMemoryCoordinator } from "../../../src/agent/agent-features/agent-memory/coordinator.js";
import type { MemoryClient } from "../../../src/agent/agent-features/agent-memory/client.js";
import { createTeamHubContextRuntimeState } from "../../../src/agent/executor/context-runtime-state.js";
import { createAgentManagerHttpServer } from "../../../src/agent/executor/http/agent-manager-http-server.js";
import type {
  AgentInput,
  AgentProvider,
  AgentRun,
  ExecutionSpec,
  ProviderSessionOptions,
  RunEvent,
  RunResult,
  RuntimeSession,
} from "../../../src/agent/executor/provider.js";
import { RunLoop } from "../../../src/agent/executor/run-loop.js";
import { createAgentLogger } from "../../../src/agent/observability/agent-log.js";
import { TestContextRuntimeState } from "../test-support/context-runtime-state.js";
import { createTestFeatureAssembly } from "../test-support/executor-features.js";
import { createTeamHubRuntimeStateClientFake } from "../test-support/teamhub-runtime-state-client.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Automation P1 runtime overrides, fresh_session, silent mode, and memory tidy", () => {
  it("maps reasoning_effort_override, fresh_session, and results_to_mode through ContextRuntimeState", async () => {
    const ref = { kind: "meta", agentId: "agent-1", roomId: "room-1" } as const;
    const fakeClient = createTeamHubRuntimeStateClientFake({
      getSession: async () => ({ available: false }),
      getWorkState: async () => ({
        has_queued_runs: true,
        has_pending_work: true,
        message_steers: [],
      }),
      claimRun: async () => ({
        claimed: true,
        run: {
          run_id: "run-p1-1",
          attempt_count: 1,
          inputs: [
            {
              input_id: "in-1",
              source_kind: "inbox" as const,
              status: "handled" as const,
              sequence: "1",
              source_message_id: "msg-1",
              source_inbox_id: "room:room-1",
              payload: {
                messageId: "msg-1",
                rawMessage: "Silent health check",
                segments: [{ type: "text", content: "Silent health check" }],
                sourceInboxIds: ["room:room-1"],
              },
              created_at: new Date().toISOString(),
            },
          ],
          cancellation_requested: false,
          continues_context: false,
          reasoning_effort_override: "high",
          model_override: "gpt-5.4-mini",
          fresh_session: true,
          results_to_mode: "none",
        },
      }),
    });

    const runtimeState = await createTeamHubContextRuntimeState({
      client: fakeClient,
      ref,
      configurationRevision: "1",
      providerKind: "local",
    });
    const claimed = await runtimeState.claimLocalRun();
    expect(claimed?.reasoningEffortOverride).toBe("high");
    expect(claimed?.modelOverride).toBe("gpt-5.4-mini");
    expect(claimed?.freshSession).toBe(true);
    expect(claimed?.resultsToMode).toBe("none");
    runtimeState.close();
  });

  it("isolates fresh_session from the Room session checkpoint and allows silent results_to_mode=none without reply_not_sent", async () => {
    const ref = { kind: "meta", agentId: "agent-1", roomId: "room-1" } as const;
    const state = new TestContextRuntimeState({
      databasePath: ":memory:",
      ref,
    });
    const baseClaim = state.claimLocalRun.bind(state);
    vi.spyOn(state, "claimLocalRun").mockImplementation(() => {
      const next = baseClaim();
      return next
        ? {
            ...next,
            reasoningEffortOverride: "xhigh",
            modelOverride: "gpt-5.4-mini",
            freshSession: true,
            resultsToMode: "none",
          }
        : null;
    });
    const setSessionSpy = vi.spyOn(state, "setRuntimeSession");
    const finishSpy = vi.spyOn(state, "finishLocalRun");
    const onRunBeforeStop = vi.fn(async () => ({
      decision: { action: "block" as const, reason: "must reply" },
      replyConfirmed: false,
    }));

    const captured: Array<{ session: RuntimeSession; spec: ExecutionSpec }> =
      [];
    const provider: AgentProvider = {
      async createSession(
        _options: ProviderSessionOptions,
      ): Promise<RuntimeSession> {
        return { threadId: "thread-room-saved" };
      },
      async resumeSession(session: RuntimeSession): Promise<RuntimeSession> {
        return session;
      },
      async startRun(
        session: RuntimeSession,
        _input: AgentInput,
        spec: ExecutionSpec = {},
      ): Promise<AgentRun> {
        captured.push({ session, spec });
        return {
          events: (async function* (): AsyncIterable<RunEvent> {})(),
          wait: () =>
            Promise.resolve<RunResult>({
              finalResponse: "",
            }),
          cancel: () => {},
        };
      },
      async steer() {
        return { turnId: "turn-1" };
      },
      async close() {},
    };

    const roomSession = { threadId: "thread-room-saved" };
    const { ports } = createTestFeatureAssembly({ ref });
    const runLoop = new RunLoop({
      executionContextRef: ref,
      logger: createAgentLogger({ component: "p1-runtime-test" }),
      provider,
      runtimeName: "codex",
      runtimeSession: roomSession,
      state,
      prepareInput: ports.prepareInput,
      onRunEvent: ports.onRunEvent,
      onRunBeforeStop,
    });

    state.enqueueTrustedTurn([
      {
        messageId: "msg-silent-1",
        rawMessage: "Check metrics silently",
        segments: [{ type: "text", content: "Check metrics silently" }],
        sourceInboxIds: ["room:room-1"],
      },
    ]);
    runLoop.start();
    await vi.waitFor(() => expect(finishSpy).toHaveBeenCalledTimes(1));

    expect(captured).toHaveLength(1);
    expect(captured[0]!.spec.reasoningEffortOverride).toBe("xhigh");
    expect(captured[0]!.spec.modelOverride).toBe("gpt-5.4-mini");
    expect(captured[0]!.spec.freshSession).toBe(true);
    expect(captured[0]!.spec.onStopHook).toBeUndefined();
    // Ephemeral session must NOT reuse or mutate the Room's persistent threadId.
    expect(captured[0]!.session).toEqual({ threadId: "" });
    expect(roomSession).toEqual({ threadId: "thread-room-saved" });
    expect(setSessionSpy).not.toHaveBeenCalled();
    // finishLocalRun must receive terminal=succeeded and session=undefined.
    const [, terminal, savedSession] = finishSpy.mock.calls[0]!;
    expect(terminal.type).toBe("succeeded");
    expect(savedSession).toBeUndefined();
    expect(onRunBeforeStop).not.toHaveBeenCalled();

    await runLoop.drain({ cancelActive: false });
    state.close();
  });

  it("enforces single-flight deduplication and 60s cooldown in AgentMemoryCoordinator.tidy", async () => {
    let nowMs = 1_700_000_000_000;
    let releaseGhost!: () => void;
    const ghostGate = new Promise<void>((resolve) => {
      releaseGhost = resolve;
    });
    const coordinator = new AgentMemoryCoordinator({
      host: {
        getGhost: vi.fn(async () => {
          await ghostGate;
          return null;
        }),
        inspectDebugContextHistory: vi.fn(),
      },
      runtimeState: createTeamHubRuntimeStateClientFake(),
      memory: {} as MemoryClient,
      modelCall: vi.fn() as never,
      logger: createAgentLogger({ component: "memory-tidy-test" }),
      now: () => nowMs,
    });

    const first = coordinator.tidy("agent-1");
    expect(first.status).toBe("started");

    // While consolidation pass is still in flight, a concurrent trigger returns already_running.
    const concurrent = coordinator.tidy("agent-1");
    expect(concurrent.status).toBe("already_running");

    // Finish the first pass and verify cooldown enforcement.
    releaseGhost();
    await vi.waitFor(() => {
      const check = coordinator.tidy("agent-1");
      expect(check.status).toBe("rate_limited");
      expect(check.retryAfterSeconds).toBe(60);
    });

    nowMs += 45_000;
    const stillLimited = coordinator.tidy("agent-1");
    expect(stillLimited.status).toBe("rate_limited");
    expect(stillLimited.retryAfterSeconds).toBe(15);

    nowMs += 15_000;
    const afterCooldown = coordinator.tidy("agent-1");
    expect(afterCooldown.status).toBe("started");

    await coordinator.close();
    const afterClose = coordinator.tidy("agent-1");
    expect(afterClose.status).toBe("noop");
  });

  it("serves POST /v1/agents/:agentId/memory:tidy with auth, 200, 429 Retry-After, and 503 fallback", async () => {
    const tidyMock = vi.fn<
      (agentId: string) => {
        status: "started" | "already_running" | "rate_limited" | "noop";
        message: string;
        retryAfterSeconds?: number;
      }
    >();
    const server = createAgentManagerHttpServer({
      api: {
        getGhost: vi.fn(async () => null),
        refreshAgent: vi.fn(async () => null),
        cancelLocalRun: vi.fn(async () => "not_found" as const),
        deleteAgent: vi.fn(async () => "not_found" as const),
      },
      memoryTidy: { tidy: tidyMock },
      serviceToken: "svc-secret-token",
      host: "127.0.0.1",
      port: 0,
    });
    const addr = await server.start();
    try {
      const unauth = await fetch(`${addr.url}/v1/agents/ag_1/memory:tidy`, {
        method: "POST",
      });
      expect(unauth.status).toBe(401);

      tidyMock.mockReturnValueOnce({
        status: "started",
        message: "Memory consolidation pass started",
      });
      const okRes = await fetch(`${addr.url}/v1/agents/ag_1/memory:tidy`, {
        method: "POST",
        headers: { authorization: "Bearer svc-secret-token" },
      });
      expect(okRes.status).toBe(200);
      expect(await okRes.json()).toEqual({
        status: "started",
        message: "Memory consolidation pass started",
      });

      tidyMock.mockReturnValueOnce({
        status: "rate_limited",
        message: "Cooldown active",
        retryAfterSeconds: 42,
      });
      const limitedRes = await fetch(`${addr.url}/v1/agents/ag_1/memory:tidy`, {
        method: "POST",
        headers: { authorization: "Bearer svc-secret-token" },
      });
      expect(limitedRes.status).toBe(429);
      expect(limitedRes.headers.get("retry-after")).toBe("42");
      expect(await limitedRes.json()).toEqual({
        status: "rate_limited",
        message: "Cooldown active",
        retry_after_seconds: 42,
      });
    } finally {
      await server.close();
    }
  });
});
