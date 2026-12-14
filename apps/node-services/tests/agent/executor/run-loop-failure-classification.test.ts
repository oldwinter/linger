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
import {
  RunnerWorkspaceGrantReadOnlyError,
  RunnerWorkspaceGrantUnavailableError,
} from "../../../src/agent/runner-gateway/runner-operation-preparation.js";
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

const SENSITIVE_RAW_MESSAGE = String.raw`failed opening D:\Private\Client\secret.txt, \\fileserver\confidential\a.db, and /srv/tenant-secret/token with Bearer sk-secret1234567890abcdefghij`;

const TOKEN_LIKE_SECRET_A = "sk_live_abc123456789";
const TOKEN_LIKE_SECRET_B = "ghp_secretTokenValue123";

const FORBIDDEN_LEAK_SUBSTRINGS = [
  String.raw`D:\Private\Client\secret.txt`,
  "Private",
  String.raw`\\fileserver\confidential\a.db`,
  "fileserver",
  "/srv/tenant-secret/token",
  "tenant-secret",
  "sk-secret1234567890",
  TOKEN_LIKE_SECRET_A,
  TOKEN_LIKE_SECRET_B,
  "sk_live_",
  "ghp_",
] as const;

describe("RunLoop structured failure classification and Turn 2 drift recovery", () => {
  it.each([
    {
      name: "AgentRunnerDesiredStateError becomes computer_unavailable with safe structured detail",
      error: new AgentRunnerDesiredStateError(SENSITIVE_RAW_MESSAGE),
      wantFailure: {
        code: "computer_unavailable",
        runtime_type: "pi",
        detail:
          "stage=placement_drift; code=agent_runner_desired_state; error=AgentRunnerDesiredStateError",
      },
    },
    {
      name: "RunnerWorkspaceGrantUnavailableError becomes execution_failed (never computer_unavailable)",
      error: new RunnerWorkspaceGrantUnavailableError(SENSITIVE_RAW_MESSAGE),
      wantFailure: {
        code: "execution_failed",
        runtime_type: "pi",
        detail:
          "stage=workspace_authorization; code=workspace_grant_missing; error=RunnerWorkspaceGrantUnavailableError",
      },
    },
    {
      name: "RunnerWorkspaceGrantReadOnlyError becomes execution_failed (never computer_unavailable)",
      error: new RunnerWorkspaceGrantReadOnlyError(SENSITIVE_RAW_MESSAGE),
      wantFailure: {
        code: "execution_failed",
        runtime_type: "pi",
        detail:
          "stage=workspace_authorization; code=workspace_grant_read_only; error=RunnerWorkspaceGrantReadOnlyError",
      },
    },
    {
      name: "RunnerGatewayError becomes computer_unavailable with safe structured detail",
      error: new RunnerGatewayError(SENSITIVE_RAW_MESSAGE),
      wantFailure: {
        code: "computer_unavailable",
        runtime_type: "pi",
        detail:
          "stage=runner_gateway; code=runner_gateway_error; error=RunnerGatewayError",
      },
    },
    {
      name: "RunnerGatewayProtocolError becomes protocol_incompatible with safe structured detail",
      error: new RunnerGatewayProtocolError(SENSITIVE_RAW_MESSAGE),
      wantFailure: {
        code: "protocol_incompatible",
        runtime_type: "pi",
        detail:
          "stage=runner_protocol; code=protocol_error; error=RunnerGatewayProtocolError",
      },
    },
    {
      name: "unmapped RunnerOperationError becomes execution_failed with code and no raw message",
      error: new RunnerOperationError(
        "agent_moved",
        SENSITIVE_RAW_MESSAGE,
        false,
      ),
      wantFailure: {
        code: "execution_failed",
        runtime_type: "pi",
        detail:
          "stage=runner_operation; code=agent_moved; error=RunnerOperationError",
      },
    },
    {
      name: "LocalRuntimeAdmissionUnavailableError emits structured diagnostic status/code without raw message",
      error: new LocalRuntimeAdmissionUnavailableError(SENSITIVE_RAW_MESSAGE, {
        diagnosticStatus: "error",
        diagnosticCode: "RUNTIME_DIAGNOSTIC_FAILED",
      }),
      wantFailure: {
        code: "computer_unavailable",
        runtime_type: "pi",
        detail:
          "stage=runtime_admission; code=runtime_not_ready; error=LocalRuntimeAdmissionUnavailableError; status=error; reason=RUNTIME_DIAGNOSTIC_FAILED",
      },
    },
    {
      name: "unclassified fallback emits safe error type without leaking non-home paths or secrets",
      error: new TypeError(SENSITIVE_RAW_MESSAGE),
      wantFailure: {
        code: "unclassified",
        runtime_type: "pi",
        detail: "stage=run_execution; error=TypeError",
      },
    },
    {
      name: "non-Error thrown values never leak raw string content into public detail",
      error: SENSITIVE_RAW_MESSAGE,
      wantFailure: {
        code: "unclassified",
        runtime_type: "pi",
        detail: "stage=run_execution; error=non_error_thrown; type=string",
      },
    },
    {
      name: "token-shaped error.name and error.code are replaced with closed whitelist placeholders",
      error: Object.assign(new Error(SENSITIVE_RAW_MESSAGE), {
        name: TOKEN_LIKE_SECRET_A,
        code: TOKEN_LIKE_SECRET_B,
      }),
      wantFailure: {
        code: "unclassified",
        runtime_type: "pi",
        detail: "stage=run_execution; code=unknown; error=unknown_error",
      },
    },
    {
      name: "token-shaped RunnerOperationError code is mapped to unknown placeholder",
      error: new RunnerOperationError(
        TOKEN_LIKE_SECRET_A,
        SENSITIVE_RAW_MESSAGE,
        false,
      ),
      wantFailure: {
        code: "execution_failed",
        runtime_type: "pi",
        detail:
          "stage=runner_operation; code=unknown; error=RunnerOperationError",
      },
    },
    {
      name: "token-shaped RunnerGatewayError name and code are mapped to closed placeholders",
      error: Object.assign(new RunnerGatewayError(SENSITIVE_RAW_MESSAGE), {
        name: TOKEN_LIKE_SECRET_B,
        code: TOKEN_LIKE_SECRET_A,
      }),
      wantFailure: {
        code: "computer_unavailable",
        runtime_type: "pi",
        detail: "stage=runner_gateway; code=unknown; error=unknown_error",
      },
    },
    {
      name: "token-shaped cause name and code on ProviderRunStartError never leak",
      error: new ProviderRunStartError(
        "definitely_not_started",
        SENSITIVE_RAW_MESSAGE,
        {
          cause: Object.assign(new Error(SENSITIVE_RAW_MESSAGE), {
            name: TOKEN_LIKE_SECRET_A,
            code: TOKEN_LIKE_SECRET_B,
          }),
        },
      ),
      wantFailure: {
        code: "unclassified",
        runtime_type: "pi",
        detail:
          "stage=run_start; error=ProviderRunStartError; cause=unknown_error; cause_code=unknown",
      },
    },
    {
      name: "token-shaped diagnosticStatus and diagnosticCode never leak from LocalRuntimeAdmissionUnavailableError",
      error: new LocalRuntimeAdmissionUnavailableError(SENSITIVE_RAW_MESSAGE, {
        diagnosticStatus: TOKEN_LIKE_SECRET_A,
        diagnosticCode: TOKEN_LIKE_SECRET_B,
      }),
      wantFailure: {
        code: "computer_unavailable",
        runtime_type: "pi",
        detail:
          "stage=runtime_admission; code=runtime_not_ready; error=LocalRuntimeAdmissionUnavailableError; status=unknown; reason=unknown",
      },
    },
  ])(
    "classifies gateway and fallback failures with whitelist-only detail: $name",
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
      const terminal = harness.state.getLocalRun(runId)?.terminal;
      const detail =
        terminal?.type === "failed" ? (terminal.failure?.detail ?? "") : "";
      for (const forbidden of FORBIDDEN_LEAK_SUBSTRINGS) {
        expect(detail).not.toContain(forbidden);
      }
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
          "stage=placement_drift; code=agent_runner_desired_state; error=AgentRunnerDesiredStateError",
      },
    });
    await harness.execution.drain({ cancelActive: false });
    harness.state.close();
  });
});
