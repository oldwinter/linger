import type {
  AgentToDaemonEnvelope,
  OperationStart,
} from "@linger/wire-contracts/runner-gateway/types";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTeamHubContextRuntimeState } from "../../../src/agent/executor/context-runtime-state.js";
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
import {
  createAgentLogger,
  setAgentLogOptions,
} from "../../../src/agent/observability/agent-log.js";
import { RemoteCodexProvider } from "../../../src/agent/runner-gateway/remote-codex-provider.js";
import type { RunnerGatewayConnection } from "../../../src/agent/runner-gateway/runner-gateway.js";
import {
  CURRENT_RUNNER_CAPABILITIES,
  currentRunnerIdentity,
} from "../test-support/runner-capabilities.js";
import { createTestLocalComputerRegistry } from "../test-support/local-computer-registry.js";
import { createTestRunnerGateway } from "../test-support/runner-gateway.js";
import { createTeamHubRuntimeStateClientFake } from "../test-support/teamhub-runtime-state-client.js";
import { TestContextRuntimeState } from "../test-support/context-runtime-state.js";
import { createTestFeatureAssembly } from "../test-support/executor-features.js";
import { runtimeDiagnostics } from "./runtime-diagnostics-fixture.js";
import { event } from "./runner-gateway-fixtures.js";

const connections: RunnerGatewayConnection[] = [];
afterEach(() => {
  for (const connection of connections.splice(0)) connection.disconnect();
  vi.unstubAllEnvs();
  setAgentLogOptions();
  vi.restoreAllMocks();
});

const isOperationStart = (
  frame: AgentToDaemonEnvelope,
): frame is OperationStart => frame.type === "operation.start";

const connectMultiModelComputer = async () => {
  const computerId = "computer-override-1";
  const tenantId = "tenant-acme";
  const ownerActorId = "actor-alice";
  const agentId = "agent-routine-1";
  const workspaceGrantId = "grant-owner";

  const computerRegistry = createTestLocalComputerRegistry();
  computerRegistry.enroll({ computerId, tenantId, ownerActorId });
  computerRegistry.place(computerId, {
    tenantId,
    ownerActorId,
    agentId,
    runtimeType: "codex",
    workspaceGrantId,
    assignmentRevision: 1,
    model: "gpt-5.4",
    reasoningEffort: "xhigh",
  });

  const gateway = createTestRunnerGateway({
    heartbeatIntervalMs: 60_000,
    computerRegistry,
  });

  const sent: AgentToDaemonEnvelope[] = [];
  let resolveConnection!: (conn: RunnerGatewayConnection) => void;
  const connectionReady = new Promise<RunnerGatewayConnection>((resolve) => {
    resolveConnection = resolve;
  });

  const diagnostics = runtimeDiagnostics();
  const codexDiag = diagnostics.find((entry) => entry.type === "codex")!;
  codexDiag.models = [
    {
      id: "gpt-5.4",
      label: "GPT-5.4",
      is_default: true,
      allowed_reasoning_effort: ["medium", "high", "xhigh"],
      default_reasoning_effort: "high",
    },
    {
      id: "gpt-5.4-mini",
      label: "GPT-5.4 Mini",
      allowed_reasoning_effort: ["low", "medium"],
      default_reasoning_effort: "low",
    },
  ];

  const connection = await gateway.acceptConnection(
    {
      runnerId: computerId,
      credentialGeneration: 0,
      tenantOwners: [{ tenantId, ownerActorId }],
    },
    {
      type: "runner.hello",
      platform: "darwin",
      protocol_version: "2",
      daemon_version: "0.87.0",
      ...currentRunnerIdentity(),
      capabilities: [...CURRENT_RUNNER_CAPABILITIES],
      runner_id: computerId,
      display_name: "Override Mac",
      connection_nonce: "nonce-override-1",
      sent_at: new Date().toISOString(),
      runtimes: ["codex"],
      runtime_diagnostics: diagnostics,
      workspace_grants: [
        {
          grant_id: workspaceGrantId,
          tenant_id: tenantId,
          label: "Owner workspace",
          mode: "workspace-write",
          scope: "owner",
        },
      ],
      agent_runners: [],
      active_operations: [],
    },
    {
      send: vi.fn(async (envelope: AgentToDaemonEnvelope) => {
        sent.push(envelope);
        if (envelope.type === "agent_runner.ensure") {
          void connectionReady.then((conn) =>
            conn.receive({
              type: "agent_runner.state",
              state: "ready",
              runner_pid: 4242,
              protocol_version: envelope.protocol_version,
              command_id: envelope.command_id,
              tenant_id: envelope.tenant_id,
              registration_id: envelope.registration_id,
              assignment_revision: envelope.assignment_revision,
              runner_id: envelope.runner_id,
              agent_id: envelope.agent_id,
              connection_epoch: envelope.connection_epoch,
              runner_revision: envelope.runner_revision,
            }),
          );
          return;
        }
        if (envelope.type === "operation.start") {
          void connectionReady.then(async (conn) => {
            await conn.receive(
              event(envelope, 1, {
                type: "operation.accepted",
                command_id: envelope.command_id,
                runner_pid: 4242,
              }),
            );
            await conn.receive(
              event(envelope, 2, {
                type: "operation.event",
                event: {
                  type: "run.started",
                  turn_id: `turn-${envelope.operation_id}`,
                  session: { threadId: "thread-override-1" },
                },
              }),
            );
            await conn.receive(
              event(envelope, 3, {
                type: "operation.completed",
                result: {
                  type: "run",
                  final_response: "",
                  session: { threadId: "thread-override-1" },
                },
              }),
            );
          });
        }
      }),
      close: vi.fn(),
    },
  );
  resolveConnection(connection);
  connections.push(connection);

  await gateway.ensureReadyLocalAgentRunner({
    placement: {
      type: "local",
      tenantId,
      ownerActorId,
      computerId,
      runtimeType: "codex",
      workspaceGrantId,
      assignmentRevision: 1,
    },
    modelId: "gpt-5.4",
    reasoningEffort: "xhigh",
    agentId,
  });

  return {
    gateway,
    sent,
    computerId,
    tenantId,
    ownerActorId,
    agentId,
    workspaceGrantId,
  };
};

describe("Routine model_override end-to-end execution", () => {
  it("propagates model_override through RemoteCodexProvider and RunnerGateway into operation.start runtime.model with adapted reasoning effort", async () => {
    const {
      gateway,
      sent,
      computerId,
      tenantId,
      ownerActorId,
      agentId,
      workspaceGrantId,
    } = await connectMultiModelComputer();

    const viewRef = { view_digest: "a".repeat(64) };
    const provider = new RemoteCodexProvider({
      dispatcher: gateway,
      target: {
        tenantId,
        ownerActorId,
        runnerId: computerId,
        agentId,
        workspaceGrantId,
        executionContextKey: "meta:agent-routine-1:room-1",
        runtimeInstanceId: "rt-1",
        contextViewRef: viewRef,
      },
      runtime: {
        type: "codex",
        model: "gpt-5.4",
        reasoning_effort: "xhigh",
      },
      contextRunResources: {
        resolve: async () => ({ mcp_servers: [] }),
        currentContextViewRef: () => viewRef,
      },
    });

    const session = await provider.createSession({
      threadName: "Routine",
      workingDirectory: "/tmp/workspace",
      sandboxMode: "workspace-write",
      baseInstructions: "Follow routine instructions.",
      resources: { mcpServers: [] },
    });

    const run = await provider.startRun(
      session,
      { type: "text", text: "Check failing CI runs." },
      {
        runContext: {
          executionRunRef: "run-routine-1",
          sourceInboxIds: ["room:room-1"],
        },
        modelOverride: "gpt-5.4-mini",
      },
    );
    await run.wait();

    const starts = sent.filter(isOperationStart);
    expect(starts).toHaveLength(1);
    expect(starts[0]!.request.runtime.model).toBe("gpt-5.4-mini");
    // Primary effort "xhigh" is unsupported by gpt-5.4-mini (["low", "medium"]),
    // so resolveSupportedReasoningEffort clamps cleanly to "medium".
    expect(starts[0]!.request.runtime.reasoning_effort).toBe("medium");
  });

  it("falls back cleanly to the placed primary model with warning telemetry when model_override is unavailable", async () => {
    const {
      gateway,
      sent,
      computerId,
      tenantId,
      ownerActorId,
      agentId,
      workspaceGrantId,
    } = await connectMultiModelComputer();

    vi.stubEnv("AGENT_LOG_LEVEL", "info");
    setAgentLogOptions({ format: "json" });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const viewRef = { view_digest: "b".repeat(64) };
    const provider = new RemoteCodexProvider({
      dispatcher: gateway,
      target: {
        tenantId,
        ownerActorId,
        runnerId: computerId,
        agentId,
        workspaceGrantId,
        executionContextKey: "meta:agent-routine-1:room-2",
        runtimeInstanceId: "rt-2",
        contextViewRef: viewRef,
      },
      runtime: {
        type: "codex",
        model: "gpt-5.4",
        reasoning_effort: "high",
      },
      contextRunResources: {
        resolve: async () => ({ mcp_servers: [] }),
        currentContextViewRef: () => viewRef,
      },
    });

    const session = await provider.createSession({
      threadName: "Routine",
      workingDirectory: "/tmp/workspace",
      sandboxMode: "workspace-write",
      baseInstructions: "Follow routine instructions.",
      resources: { mcpServers: [] },
    });

    const run = await provider.startRun(
      session,
      { type: "text", text: "Check failing CI runs." },
      {
        runContext: {
          executionRunRef: "run-routine-fallback",
          sourceInboxIds: ["room:room-2"],
        },
        modelOverride: "nonexistent-fast-model",
      },
    );
    await run.wait();

    const starts = sent.filter(isOperationStart);
    expect(starts).toHaveLength(1);
    expect(starts[0]!.request.runtime.model).toBe("gpt-5.4");
    expect(starts[0]!.request.runtime.reasoning_effort).toBe("high");
    const entries = warnSpy.mock.calls.map(([line]) =>
      JSON.parse(String(line)),
    );
    expect(entries).toContainEqual(
      expect.objectContaining({
        event: "runner.operation.model_override_unavailable",
        requestedModelOverride: "nonexistent-fast-model",
        fallbackModel: "gpt-5.4",
      }),
    );
  });

  it("maps TeamHub ClaimedAgentLocalRun.model_override through ContextRuntimeState and RunLoop into provider.startRun", async () => {
    const ref = { kind: "meta", agentId: "agent-1", roomId: "room-1" } as const;
    const claimRun = vi.fn(async () => ({
      claimed: true,
      run: {
        run_id: "run-claimed-override",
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
              rawMessage: "Run check",
              segments: [{ type: "text", content: "Run check" }],
              sourceInboxIds: ["room:room-1"],
            },
            created_at: new Date().toISOString(),
          },
        ],
        cancellation_requested: false,
        continues_context: false,
        model_override: "gpt-5.4-mini",
      },
    }));
    const fakeClient = createTeamHubRuntimeStateClientFake({
      getSession: async () => ({ available: false }),
      getWorkState: async () => ({
        has_queued_runs: true,
        has_pending_work: true,
        message_steers: [],
      }),
      claimRun,
    });
    const runtimeState = await createTeamHubContextRuntimeState({
      client: fakeClient,
      ref,
      configurationRevision: "1",
      providerKind: "local",
    });
    const claimed = await runtimeState.claimLocalRun();
    expect(claimRun).toHaveBeenCalledTimes(1);
    expect(claimed?.modelOverride).toBe("gpt-5.4-mini");
    runtimeState.close();

    // Verify RunLoop forwards ClaimedLocalRun.modelOverride into provider.startRun spec.
    const state = new TestContextRuntimeState({
      databasePath: ":memory:",
      ref,
    });
    const baseClaim = state.claimLocalRun.bind(state);
    vi.spyOn(state, "claimLocalRun").mockImplementation(() => {
      const next = baseClaim();
      return next ? { ...next, modelOverride: "gpt-5.4-mini" } : null;
    });

    const capturedSpecs: ExecutionSpec[] = [];
    const provider: AgentProvider = {
      async createSession(
        _options: ProviderSessionOptions,
      ): Promise<RuntimeSession> {
        return { threadId: "thread-loop-1" };
      },
      async resumeSession(session: RuntimeSession): Promise<RuntimeSession> {
        return session;
      },
      async startRun(
        _session: RuntimeSession,
        _input: AgentInput,
        spec: ExecutionSpec = {},
      ): Promise<AgentRun> {
        capturedSpecs.push(spec);
        return {
          events: (async function* (): AsyncIterable<RunEvent> {})(),
          wait: () =>
            Promise.resolve<RunResult>({
              finalResponse: "done",
            }),
          cancel: () => {},
        };
      },
      async steer() {
        return { turnId: "turn-loop-1" };
      },
      async close() {},
    };

    const { ports } = createTestFeatureAssembly({ ref });
    const runLoop = new RunLoop({
      executionContextRef: ref,
      logger: createAgentLogger({ component: "model-override-test" }),
      provider,
      runtimeName: "codex",
      runtimeSession: { threadId: "thread-loop-1" },
      state,
      prepareInput: ports.prepareInput,
      onRunEvent: ports.onRunEvent,
    });
    state.enqueueTrustedTurn([
      {
        messageId: "msg-loop-1",
        rawMessage: "Check build status",
        segments: [{ type: "text", content: "Check build status" }],
        sourceInboxIds: ["room:room-1"],
      },
    ]);
    runLoop.start();
    await vi.waitFor(() => expect(capturedSpecs).toHaveLength(1));
    expect(capturedSpecs[0]!.modelOverride).toBe("gpt-5.4-mini");
    await runLoop.drain({ cancelActive: false });
    state.close();
  });
});
