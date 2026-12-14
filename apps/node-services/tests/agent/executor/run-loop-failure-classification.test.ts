import { describe, expect, it, vi } from "vitest";
import {
  ProviderRunStartError,
  succeededRunResult,
  type AgentProvider,
  type AgentRun,
  type ExecutionSpec,
  type RunResult,
  type RuntimeSession,
} from "../../../src/agent/executor/provider.js";
import { RunLoop } from "../../../src/agent/executor/run-loop.js";
import type { Message } from "../../../src/agent/executor/types.js";
import type { AgentLogger } from "../../../src/agent/observability/agent-log.js";
import { AgentRunnerDesiredStateError } from "../../../src/agent/runner-gateway/agent-runner-desired-state.js";
import { LocalRuntimeAdmissionUnavailableError } from "../../../src/agent/runner-gateway/local-computer-management.js";
import { RunnerOperationError } from "../../../src/agent/runner-gateway/runner-gateway.js";
import {
  RunnerGatewayError,
  RunnerGatewayProtocolError,
} from "../../../src/agent/runner-gateway/runner-operation.js";
import { TestContextRuntimeState } from "../test-support/context-runtime-state.js";

const ROOM_REF = {
  kind: "meta",
  agentId: "agent-pi",
  roomId: "room-pi",
} as const;

class ControlledRun implements AgentRun {
  readonly events = (async function* () {})();
  waitCalls = 0;
  #resolve!: (result: RunResult) => void;
  #reject!: (error: unknown) => void;
  readonly #promise: Promise<RunResult>;

  constructor() {
    this.#promise = new Promise<RunResult>((resolve, reject) => {
      this.#resolve = resolve;
      this.#reject = reject;
    });
    this.#promise.catch(() => undefined);
  }

  complete(text: string): void {
    this.#resolve(succeededRunResult(text));
  }

  fail(error: unknown): void {
    this.#reject(error);
  }

  cancel(): void {}

  wait(): Promise<RunResult> {
    this.waitCalls += 1;
    return this.#promise;
  }
}

class ControlledProvider implements AgentProvider {
  readonly runs: ControlledRun[] = [];
  readonly startErrors: unknown[] = [];
  readonly starts: ExecutionSpec[] = [];

  async createSession(): Promise<RuntimeSession> {
    return { threadId: "thread-pi" };
  }

  async resumeSession(session: RuntimeSession): Promise<RuntimeSession> {
    return session;
  }

  async startRun(
    _session: RuntimeSession,
    _input: unknown,
    spec: ExecutionSpec,
  ): Promise<AgentRun> {
    this.starts.push(spec);
    if (this.startErrors.length > 0) {
      throw this.startErrors.shift();
    }
    const next = this.runs.shift();
    if (!next) throw new Error("No scripted run available");
    return next;
  }

  async steer() {
    return { turnId: "turn-1" };
  }

  async close(): Promise<void> {}
}

const silentLogger = (): AgentLogger => {
  const logger: AgentLogger = {
    log: () => undefined,
    child: () => logger,
  };
  return logger;
};

let seq = 0;
const makeMessage = (text: string): Message => ({
  messageId: `msg-${++seq}`,
  rawMessage: text,
  segments: [{ type: "text", content: text }],
});

const createHarness = () => {
  const state = new TestContextRuntimeState({
    databasePath: ":memory:",
    ref: ROOM_REF,
  });
  const provider = new ControlledProvider();
  const execution = new RunLoop({
    logger: silentLogger(),
    executionContextRef: ROOM_REF,
    provider,
    runtimeName: "pi",
    runtimeSession: { threadId: "thread-pi" },
    state,
    prepareInput: (message) => message,
    onRunEvent: () => [],
  });
  return { state, provider, execution };
};

describe("RunLoop structured failure classification and Turn 2 drift recovery", () => {
  it.each([
    {
      name: "AgentRunnerDesiredStateError becomes computer_unavailable with detail",
      error: new AgentRunnerDesiredStateError(
        "Agent Runner desired state is not ready",
      ),
      wantFailure: {
        code: "computer_unavailable",
        runtime_type: "pi",
        detail:
          "AgentRunnerDesiredStateError: Agent Runner desired state is not ready",
      },
    },
    {
      name: "RunnerGatewayError becomes computer_unavailable with detail",
      error: new RunnerGatewayError("Runner workspace grant is unavailable"),
      wantFailure: {
        code: "computer_unavailable",
        runtime_type: "pi",
        detail: "RunnerGatewayError: Runner workspace grant is unavailable",
      },
    },
    {
      name: "RunnerGatewayProtocolError becomes protocol_incompatible with detail",
      error: new RunnerGatewayProtocolError("Invalid Runner Gateway envelope"),
      wantFailure: {
        code: "protocol_incompatible",
        runtime_type: "pi",
        detail: "RunnerGatewayProtocolError: Invalid Runner Gateway envelope",
      },
    },
    {
      name: "unmapped RunnerOperationError becomes execution_failed with code and detail",
      error: new RunnerOperationError(
        "agent_moved",
        "The Agent no longer runs on this Computer",
        false,
      ),
      wantFailure: {
        code: "execution_failed",
        runtime_type: "pi",
        detail:
          "RunnerOperationError (agent_moved): The Agent no longer runs on this Computer",
      },
    },
    {
      name: "LocalRuntimeAdmissionUnavailableError becomes computer_unavailable with detail",
      error: new LocalRuntimeAdmissionUnavailableError(
        'Local Computer runtime "pi" is unavailable (status: error)',
      ),
      wantFailure: {
        code: "computer_unavailable",
        runtime_type: "pi",
        detail: 'Local Computer runtime "pi" is unavailable (status: error)',
      },
    },
    {
      name: "unclassified fallback populates redacted detail without leaking secrets or home paths",
      error: new TypeError(
        "failed reading /Users/alice/work/config.json with Bearer sk-secret1234567890abcdefghij",
      ),
      wantFailure: {
        code: "unclassified",
        runtime_type: "pi",
        detail:
          "TypeError: failed reading ~/work/config.json with Bearer [Redacted]",
      },
    },
  ])(
    "classifies gateway and fallback failures with redacted detail: $name",
    async ({ error, wantFailure }) => {
      const harness = createHarness();
      const run = new ControlledRun();
      harness.provider.runs.push(run);
      const runId = harness.state.enqueueTrustedTurn([
        makeMessage("structured-failure"),
      ]);
      harness.execution.start();
      await vi.waitFor(() => expect(run.waitCalls).toBe(1));
      run.fail(error);
      await vi.waitFor(() =>
        expect(harness.state.getLocalRun(runId)?.terminal).toMatchObject({
          type: "failed",
          failure: wantFailure,
        }),
      );
      await harness.execution.drain({ cancelActive: false });
      harness.state.close();
    },
  );

  it("recovers Turn 2 after transient desired-state drift and bounds persistent drift to computer_unavailable", async () => {
    const harness = createHarness();
    const turn1 = new ControlledRun();
    const turn2Recovered = new ControlledRun();
    harness.provider.runs.push(turn1, turn2Recovered);

    const turn1Id = harness.state.enqueueTrustedTurn([makeMessage("hello")]);
    harness.execution.start();
    await vi.waitFor(() => expect(turn1.waitCalls).toBe(1));
    turn1.complete("hi");
    await vi.waitFor(() =>
      expect(harness.state.getLocalRun(turn1Id)?.status).toBe("succeeded"),
    );

    const driftError = new AgentRunnerDesiredStateError(
      "Agent Runner desired state is not ready",
    );
    harness.provider.startErrors.push(
      new ProviderRunStartError("definitely_not_started", driftError.message, {
        cause: driftError,
      }),
    );
    const turn2Id = harness.state.enqueueTrustedTurn([makeMessage("turn 2")]);
    harness.execution.notifyWorkAvailable();
    await vi.waitFor(() => expect(turn2Recovered.waitCalls).toBe(1));
    turn2Recovered.complete("recovered on attempt 2");
    await vi.waitFor(() =>
      expect(harness.state.getLocalRun(turn2Id)?.status).toBe("succeeded"),
    );
    expect(harness.provider.starts).toHaveLength(3);

    const persistentDrift = new AgentRunnerDesiredStateError(
      "Agent Runner placement does not match Operation",
    );
    const persistentStartError = new ProviderRunStartError(
      "definitely_not_started",
      persistentDrift.message,
      { cause: persistentDrift },
    );
    harness.provider.startErrors.push(
      persistentStartError,
      persistentStartError,
    );
    const turn3Id = harness.state.enqueueTrustedTurn([makeMessage("turn 3")]);
    harness.execution.notifyWorkAvailable();
    await vi.waitFor(() =>
      expect(harness.state.getLocalRun(turn3Id)?.status).toBe("failed"),
    );
    expect(harness.provider.starts).toHaveLength(5);
    expect(harness.state.getLocalRun(turn3Id)?.terminal).toMatchObject({
      type: "failed",
      failure: {
        code: "computer_unavailable",
        runtime_type: "pi",
        detail:
          "AgentRunnerDesiredStateError: Agent Runner placement does not match Operation",
      },
    });
    await harness.execution.drain({ cancelActive: false });
    harness.state.close();
  });
});
