import { describe, expect, it } from "vitest";
import type {
  RunEvent as WireRunEvent,
  RuntimeConfig,
} from "@linger/wire-contracts/runner-gateway/types";
import {
  ProviderRunAdmissionUnavailableError,
  type ExecutionSpec,
  type ProviderSessionOptions,
} from "../../../src/agent/executor/provider.js";
import { AgentRunnerDesiredStateError } from "../../../src/agent/runner-gateway/agent-runner-desired-state.js";
import { LocalRuntimeAdmissionUnavailableError } from "../../../src/agent/runner-gateway/local-computer-management.js";
import { RemoteCodexProvider } from "../../../src/agent/runner-gateway/remote-codex-provider.js";
import {
  RunnerOperationError,
  type RunnerOperation,
  type RunnerOperationDispatcher,
} from "../../../src/agent/runner-gateway/runner-gateway.js";

const sessionOptions = (): ProviderSessionOptions => ({
  workingDirectory: "/must/not/cross/the/gateway",
  threadName: "Reviewer",
  model: "local/qwen4",
  sandboxMode: "workspace-write",
  baseInstructions: "Review Room messages.",
  developerInstructions: "Be concise.",
  resources: { mcpServers: [] },
});

const runSpec: ExecutionSpec = {
  runContext: {
    executionRunRef: "run-1",
    executionEpoch: "epoch-1",
    sourceInboxIds: ["inbox-1"],
  },
};

const iterate = async function* <T>(values: readonly T[]): AsyncIterable<T> {
  for (const value of values) {
    yield value;
  }
};

const createProvider = (
  dispatcher: RunnerOperationDispatcher,
  runtimeType: RuntimeConfig["type"] = "pi",
) =>
  new RemoteCodexProvider({
    dispatcher,
    target: {
      tenantId: "tenant-acme",
      runnerId: "runner-local",
      agentId: "agent-reviewer",
      workspaceGrantId: "grant-repo",
      executionContextKey: "context-1",
      runtimeInstanceId: "runtime-1",
      contextViewRef: { view_digest: "a".repeat(64) },
    },
    contextRunResources: {
      async resolve() {
        return { mcp_servers: [] };
      },
      currentContextViewRef: () => ({ view_digest: "a".repeat(64) }),
    },
    runtime: { type: runtimeType, model: "local/qwen4" },
  });

describe("RemoteCodexProvider structured failure classification", () => {
  it("maps pre-admission and protocol RunnerOperationError codes to structured RuntimeExecutionError with whitelist-only detail", async () => {
    const leakyRawMessage = String.raw`open D:\Private\Client\secret.txt and \\fileserver\confidential\a.db and /srv/tenant-secret/token Bearer sk-secret1234567890abcdefghij`;
    for (const scenario of [
      {
        code: "RUNTIME_EXECUTION_FAILED",
        message: leakyRawMessage,
        wantCode: "execution_failed",
        wantDetail: "stage=operation_admission; code=RUNTIME_EXECUTION_FAILED",
      },
      {
        code: "CONTEXT_VIEW_FAILED",
        message: leakyRawMessage,
        wantCode: "execution_failed",
        wantDetail: "stage=context_view; code=CONTEXT_VIEW_FAILED",
      },
      {
        code: "CONTEXT_RECOVERY_REQUIRED",
        message: leakyRawMessage,
        wantCode: "execution_failed",
        wantDetail: "stage=context_view; code=CONTEXT_RECOVERY_REQUIRED",
      },
      {
        code: "runner_event_invalid",
        message: leakyRawMessage,
        wantCode: "protocol_incompatible",
        wantDetail: "stage=runner_protocol; code=runner_event_invalid",
      },
    ] as const) {
      const provider = createProvider({
        async startOperation() {
          throw new RunnerOperationError(
            scenario.code,
            scenario.message,
            false,
          );
        },
      });
      const session = await provider.createSession(sessionOptions());
      await expect(
        provider.startRun(session, { type: "text", text: "Turn 2" }, runSpec),
      ).rejects.toSatisfy((error: unknown) => {
        expect(error).toMatchObject({
          name: "RuntimeExecutionError",
          failure: {
            code: scenario.wantCode,
            runtime_type: "pi",
            detail: scenario.wantDetail,
          },
        });
        const detail = (error as { failure?: { detail?: string } }).failure
          ?.detail;
        for (const forbidden of [
          String.raw`D:\Private\Client\secret.txt`,
          "Private",
          String.raw`\\fileserver\confidential\a.db`,
          "fileserver",
          "/srv/tenant-secret/token",
          "tenant-secret",
          "sk-secret1234567890",
        ]) {
          expect(detail ?? "").not.toContain(forbidden);
        }
        return true;
      });
    }
  });

  it("maps mid-run runner_event_invalid to protocol_incompatible with runtime_type", async () => {
    const provider = createProvider({
      async startOperation(): Promise<RunnerOperation> {
        const result = Promise.reject(
          new RunnerOperationError(
            "runner_event_invalid",
            "The Computer sent an Operation event that breaks the Runner protocol",
            false,
          ),
        );
        result.catch(() => undefined);
        return {
          operationId: "op-mid-run-invalid",
          events: iterate<WireRunEvent>([
            {
              type: "run.started",
              turn_id: "turn-1",
              session: { provider: "pi", sessionId: "sess-1" },
            },
          ]),
          result,
          async input() {
            throw new Error("unused");
          },
          async cancel() {},
        };
      },
    });
    const session = await provider.createSession(sessionOptions());
    const run = await provider.startRun(
      session,
      { type: "text", text: "Turn 2" },
      runSpec,
    );
    await expect(run.wait()).rejects.toMatchObject({
      name: "RuntimeExecutionError",
      failure: {
        code: "protocol_incompatible",
        runtime_type: "pi",
        detail: "stage=runner_protocol; code=runner_event_invalid",
      },
    });
  });

  it("classifies completion without run.started as protocol_incompatible instead of raw unclassified Error", async () => {
    const provider = createProvider({
      async startOperation(): Promise<RunnerOperation> {
        return {
          operationId: "op-no-start",
          events: iterate<WireRunEvent>([]),
          result: Promise.resolve({
            type: "run",
            final_response: "unexpected",
            session: { provider: "pi", sessionId: "sess-1" },
          }),
          async input() {
            throw new Error("unused");
          },
          async cancel() {},
        };
      },
    });
    const session = await provider.createSession(sessionOptions());
    await expect(
      provider.startRun(session, { type: "text", text: "Turn 2" }, runSpec),
    ).rejects.toMatchObject({
      name: "RuntimeExecutionError",
      failure: {
        code: "protocol_incompatible",
        runtime_type: "pi",
        detail: "Local Runtime did not start a steerable run",
      },
    });
  });

  it("wraps AgentRunnerDesiredStateError and LocalRuntimeAdmissionUnavailableError thrown by startOperation", async () => {
    const desiredError = new AgentRunnerDesiredStateError(
      "Agent Runner desired state is not ready",
    );
    const provider = createProvider({
      async startOperation() {
        throw desiredError;
      },
    });
    const session = await provider.createSession(sessionOptions());
    await expect(
      provider.startRun(session, { type: "text", text: "Turn 2" }, runSpec),
    ).rejects.toMatchObject({
      name: "ProviderRunStartError",
      effect: "definitely_not_started",
      message: "Agent Runner desired state is not ready",
      cause: desiredError,
    });

    const admissionError = new LocalRuntimeAdmissionUnavailableError(
      'Local Computer runtime "pi" is unavailable (status: error, RUNTIME_DIAGNOSTIC_FAILED)',
    );
    const admissionProvider = createProvider({
      async startOperation() {
        throw admissionError;
      },
    });
    const admissionSession =
      await admissionProvider.createSession(sessionOptions());
    await expect(
      admissionProvider.startRun(
        admissionSession,
        { type: "text", text: "Turn 2" },
        runSpec,
      ),
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(ProviderRunAdmissionUnavailableError);
      expect(error).toMatchObject({
        name: "ProviderRunAdmissionUnavailableError",
        effect: "definitely_not_started",
        message:
          'Local Computer runtime "pi" is unavailable (status: error, RUNTIME_DIAGNOSTIC_FAILED)',
        cause: admissionError,
      });
      return true;
    });
  });
});
