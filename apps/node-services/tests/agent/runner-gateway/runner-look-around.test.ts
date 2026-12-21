import type {
  AgentToDaemonEnvelope,
  OperationStart,
} from "@linger/wire-contracts/runner-gateway/types";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LocalComputerNotFoundError,
  LocalComputerOfflineError,
  LocalLookAroundSweepError,
} from "../../../src/agent/runner-gateway/local-computer-management.js";
import {
  MAX_LOOK_AROUND_MAX_DURATION_SEC,
  RunnerLookAround,
} from "../../../src/agent/runner-gateway/runner-look-around.js";
import type { RunnerOperation } from "../../../src/agent/runner-gateway/runner-operation.js";
import { type RunnerGatewayConnection } from "../../../src/agent/runner-gateway/runner-gateway.js";
import { createTestLocalComputerRegistry } from "../test-support/local-computer-registry.js";
import { createTestRunnerGateway } from "../test-support/runner-gateway.js";
import { runtimeDiagnostics } from "./runtime-diagnostics-fixture.js";
import {
  CURRENT_RUNNER_CAPABILITIES,
  currentRunnerIdentity,
} from "../test-support/runner-capabilities.js";
import { createLocalComputerRouteHandlers } from "../../../src/agent/executor/http/local-computer-http.js";
import { Hono } from "hono";
import { registerLocalComputerLookAroundRoutes } from "../../../src/agent/executor/http/local-computer-http.js";

const connections: RunnerGatewayConnection[] = [];
afterEach(() => {
  for (const connection of connections.splice(0)) connection.disconnect();
});

const target = {
  computerId: "computer-look-around",
  tenantId: "tenant-1",
  ownerActorId: "actor-1",
  agentId: "agent-look-1",
  workspaceGrantId: "grant-owner-1",
} as const;

const connectReadyComputer = async () => {
  const computerRegistry = createTestLocalComputerRegistry();
  computerRegistry.enroll({
    computerId: target.computerId,
    tenantId: target.tenantId,
    ownerActorId: target.ownerActorId,
  });
  const gateway = createTestRunnerGateway({
    heartbeatIntervalMs: 60_000,
    computerRegistry,
  });
  const sent: AgentToDaemonEnvelope[] = [];
  const connection = await gateway.acceptConnection(
    {
      runnerId: target.computerId,
      credentialGeneration: 0,
      tenantOwners: [
        { tenantId: target.tenantId, ownerActorId: target.ownerActorId },
      ],
    },
    {
      type: "runner.hello",
      platform: "darwin",
      protocol_version: "2",
      daemon_version: "dev",
      ...currentRunnerIdentity(),
      capabilities: [...CURRENT_RUNNER_CAPABILITIES],
      runner_id: target.computerId,
      display_name: "Look Around Mac",
      connection_nonce: "nonce-look-1",
      sent_at: new Date().toISOString(),
      runtimes: ["codex"],
      runtime_diagnostics: runtimeDiagnostics(),
      workspace_grants: [
        {
          grant_id: target.workspaceGrantId,
          tenant_id: target.tenantId,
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
          queueMicrotask(() => {
            void connection.receive({
              type: "agent_runner.state",
              state: "ready",
              protocol_version: "2",
              command_id: envelope.command_id,
              tenant_id: envelope.tenant_id,
              registration_id: envelope.registration_id,
              assignment_revision: envelope.assignment_revision,
              runner_id: envelope.runner_id,
              agent_id: envelope.agent_id,
              connection_epoch: envelope.connection_epoch,
              runner_revision: envelope.runner_revision,
              runner_pid: 100,
            });
          });
        }
      }),
      close: vi.fn(),
    },
  );
  connections.push(connection);
  return { gateway, connection, sent };
};

const waitForOperationStart = async (
  sent: AgentToDaemonEnvelope[],
): Promise<OperationStart> => {
  await vi.waitFor(() =>
    expect(sent.some((frame) => frame.type === "operation.start")).toBe(true),
  );
  const frame = sent.find(
    (entry): entry is OperationStart => entry.type === "operation.start",
  );
  if (!frame) throw new Error("Missing operation.start frame");
  return frame;
};

describe("RunnerLookAround live sweep dispatch", () => {
  it("dispatches operation.start with policy_mode read_only_sweep and completes cleanly", async () => {
    const { gateway, connection, sent } = await connectReadyComputer();

    const runPromise = gateway.runLookAroundSweep({
      tenantId: target.tenantId,
      ownerActorId: target.ownerActorId,
      computerId: target.computerId,
      agentId: target.agentId,
      runId: "look-run-1",
      runtimeType: "codex",
      modelId: "codex-default",
      workspaceGrantId: target.workspaceGrantId,
      assignmentRevision: 1,
      policyMode: "read_only_sweep",
      prompt: "Inspect repo oldwinter/linger and run teamhub agent suggest.",
      maxDurationSec: 60,
    });

    const start = await waitForOperationStart(sent);
    expect(start.request.run_context.policy_mode).toBe("read_only_sweep");
    expect(start.request.run_context.permission_review).toBe(true);
    expect(start.request.run_resources.mcp_servers).toEqual([]);
    expect(start.request.session).toEqual({ threadId: "" });
    expect(start.request.input.text).toContain("teamhub agent suggest");

    await connection.receive({
      type: "operation.accepted",
      protocol_version: start.protocol_version,
      host_access: start.host_access,
      tenant_id: start.tenant_id,
      registration_id: start.registration_id,
      assignment_revision: start.assignment_revision,
      runner_id: start.runner_id,
      agent_id: start.agent_id,
      operation_id: start.operation_id,
      connection_epoch: start.connection_epoch,
      runner_revision: start.runner_revision,
      generation: start.generation,
      execution_lease_id: start.execution_lease_id,
      workspace_grant_id: start.workspace_grant_id,
      runtime_type: start.runtime_type,
      execution_context_key: start.execution_context_key,
      runtime_instance_id: start.runtime_instance_id,
      context_view_ref: start.context_view_ref,
      seq: 1,
      command_id: start.command_id,
      runner_pid: 4242,
    });
    await connection.receive({
      type: "operation.completed",
      protocol_version: start.protocol_version,
      host_access: start.host_access,
      tenant_id: start.tenant_id,
      registration_id: start.registration_id,
      assignment_revision: start.assignment_revision,
      runner_id: start.runner_id,
      agent_id: start.agent_id,
      operation_id: start.operation_id,
      connection_epoch: start.connection_epoch,
      runner_revision: start.runner_revision,
      generation: start.generation,
      execution_lease_id: start.execution_lease_id,
      workspace_grant_id: start.workspace_grant_id,
      runtime_type: start.runtime_type,
      execution_context_key: start.execution_context_key,
      runtime_instance_id: start.runtime_instance_id,
      context_view_ref: start.context_view_ref,
      seq: 2,
      result: {
        type: "run",
        final_response: "Submitted 1 suggestion.",
        session: { threadId: "thread-look-1" },
      },
    });

    const result = await runPromise;
    expect(result).toEqual({
      runId: "look-run-1",
      operationId: start.operation_id,
      finalResponse: "Submitted 1 suggestion.",
    });
  });

  it("refuses any non-read_only_sweep policy mode fail-closed", async () => {
    const { gateway, sent } = await connectReadyComputer();
    const initialSentCount = sent.length;

    await expect(
      gateway.runLookAroundSweep({
        tenantId: target.tenantId,
        ownerActorId: target.ownerActorId,
        computerId: target.computerId,
        agentId: target.agentId,
        runId: "look-run-bad",
        runtimeType: "codex",
        modelId: "codex-default",
        workspaceGrantId: target.workspaceGrantId,
        assignmentRevision: 1,
        policyMode: "default" as unknown as "read_only_sweep",
        prompt: "Should be blocked",
        maxDurationSec: 30,
      }),
    ).rejects.toMatchObject({
      name: "LocalLookAroundSweepError",
      code: "LOOK_AROUND_POLICY_MODE_INVALID",
    });
    expect(sent.length).toBe(initialSentCount);
  });

  it("refuses unverified BYOR runtimes for read_only_sweep fail-closed", async () => {
    const { gateway, sent } = await connectReadyComputer();
    const initialSentCount = sent.length;

    for (const runtimeType of [
      "gemini",
      "cursor",
      "opencode",
      "hermes",
      "dsh",
    ] as const) {
      await expect(
        gateway.runLookAroundSweep({
          tenantId: target.tenantId,
          ownerActorId: target.ownerActorId,
          computerId: target.computerId,
          agentId: target.agentId,
          runId: `look-run-${runtimeType}`,
          runtimeType,
          modelId: `${runtimeType}-default`,
          workspaceGrantId: target.workspaceGrantId,
          assignmentRevision: 1,
          policyMode: "read_only_sweep",
          prompt: "Should be rejected by capability gate",
          maxDurationSec: 30,
        }),
      ).rejects.toMatchObject({
        name: "LocalLookAroundSweepError",
        code: "LOOK_AROUND_RUNTIME_UNSUPPORTED",
      });
    }
    expect(sent.length).toBe(initialSentCount);
  });

  it("rejects offline computers and cross-owner dispatch", async () => {
    const { gateway } = await connectReadyComputer();

    await expect(
      gateway.runLookAroundSweep({
        tenantId: target.tenantId,
        ownerActorId: "actor-intruder",
        computerId: target.computerId,
        agentId: target.agentId,
        runId: "look-run-wrong-owner",
        runtimeType: "codex",
        modelId: "codex-default",
        workspaceGrantId: target.workspaceGrantId,
        assignmentRevision: 1,
        policyMode: "read_only_sweep",
        prompt: "Inspect",
        maxDurationSec: 30,
      }),
    ).rejects.toBeInstanceOf(LocalComputerNotFoundError);

    await expect(
      gateway.runLookAroundSweep({
        tenantId: target.tenantId,
        ownerActorId: target.ownerActorId,
        computerId: "computer-offline",
        agentId: target.agentId,
        runId: "look-run-offline",
        runtimeType: "codex",
        modelId: "codex-default",
        workspaceGrantId: target.workspaceGrantId,
        assignmentRevision: 1,
        policyMode: "read_only_sweep",
        prompt: "Inspect",
        maxDurationSec: 30,
      }),
    ).rejects.toBeInstanceOf(LocalComputerOfflineError);
  });

  it("cancels the active operation when maxDurationSec expires", async () => {
    const { gateway, connection, sent } = await connectReadyComputer();

    const runPromise = gateway.runLookAroundSweep({
      tenantId: target.tenantId,
      ownerActorId: target.ownerActorId,
      computerId: target.computerId,
      agentId: target.agentId,
      runId: "look-run-timeout",
      runtimeType: "codex",
      modelId: "codex-default",
      workspaceGrantId: target.workspaceGrantId,
      assignmentRevision: 1,
      policyMode: "read_only_sweep",
      prompt: "Long sweep",
      maxDurationSec: 1,
    });
    // Prevent unhandled rejection while waiting for cancel command.
    runPromise.catch(() => undefined);

    const start = await waitForOperationStart(sent);
    await connection.receive({
      type: "operation.accepted",
      protocol_version: start.protocol_version,
      host_access: start.host_access,
      tenant_id: start.tenant_id,
      registration_id: start.registration_id,
      assignment_revision: start.assignment_revision,
      runner_id: start.runner_id,
      agent_id: start.agent_id,
      operation_id: start.operation_id,
      connection_epoch: start.connection_epoch,
      runner_revision: start.runner_revision,
      generation: start.generation,
      execution_lease_id: start.execution_lease_id,
      workspace_grant_id: start.workspace_grant_id,
      runtime_type: start.runtime_type,
      execution_context_key: start.execution_context_key,
      runtime_instance_id: start.runtime_instance_id,
      context_view_ref: start.context_view_ref,
      seq: 1,
      command_id: start.command_id,
      runner_pid: 4242,
    });
    await vi.waitFor(
      () =>
        expect(
          sent.some(
            (frame) =>
              frame.type === "cancel" &&
              frame.target === "operation" &&
              frame.operation_id === start.operation_id,
          ),
        ).toBe(true),
      { timeout: 3_000 },
    );

    await connection.receive({
      type: "operation.cancelled",
      protocol_version: start.protocol_version,
      host_access: start.host_access,
      tenant_id: start.tenant_id,
      registration_id: start.registration_id,
      assignment_revision: start.assignment_revision,
      runner_id: start.runner_id,
      agent_id: start.agent_id,
      operation_id: start.operation_id,
      connection_epoch: start.connection_epoch,
      runner_revision: start.runner_revision,
      generation: start.generation,
      execution_lease_id: start.execution_lease_id,
      workspace_grant_id: start.workspace_grant_id,
      runtime_type: start.runtime_type,
      execution_context_key: start.execution_context_key,
      runtime_instance_id: start.runtime_instance_id,
      context_view_ref: start.context_view_ref,
      seq: 2,
      reason: "look_around_timeout",
    });

    await expect(runPromise).rejects.toBeInstanceOf(LocalLookAroundSweepError);
    await expect(runPromise).rejects.toMatchObject({
      code: "LOOK_AROUND_TIMEOUT",
    });
  });

  it("enforces policy_mode read_only_sweep at the HTTP endpoint and maps offline errors to 503", async () => {
    const app = new Hono();
    const runLookAroundSweep = vi.fn(async () => {
      throw new LocalComputerOfflineError();
    });
    const handlers = createLocalComputerRouteHandlers({
      localComputerManagement: {
        removeLocalComputer: vi.fn(),
        runLocalComputerMutation: vi.fn(),
        requireLocalPlacement: vi.fn(),
        runLookAroundSweep,
      },
      pathId: (c, name) => c.req.param(name) ?? "",
      readJsonBody: async (c) => c.req.json(),
    });
    registerLocalComputerLookAroundRoutes(app, handlers);
    app.onError((error, context) => {
      const status =
        "status" in error && typeof error.status === "number"
          ? error.status
          : 500;
      const code =
        "errorCode" in error && typeof error.errorCode === "string"
          ? error.errorCode
          : "INTERNAL";
      return context.json(
        { error: { code, message: error.message } },
        status as 400 | 500 | 503,
      );
    });

    const badRes = await app.request(
      "/v1/tenants/t1/owners/o1/local-computers/c1/look-around:run",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          run_id: "run-1",
          agent_id: "agent-1",
          runtime_type: "codex",
          model_id: "codex-default",
          workspace_grant_id: "grant-1",
          assignment_revision: 1,
          policy_mode: "default",
          prompt: "hello",
        }),
      },
    );
    expect(badRes.status).toBe(400);
    expect(runLookAroundSweep).not.toHaveBeenCalled();

    const offlineRes = await app.request(
      "/v1/tenants/t1/owners/o1/local-computers/c1/look-around:run",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          run_id: "run-1",
          agent_id: "agent-1",
          runtime_type: "codex",
          model_id: "codex-default",
          workspace_grant_id: "grant-1",
          assignment_revision: 1,
          policy_mode: "read_only_sweep",
          prompt: "Inspect repos",
        }),
      },
    );
    expect(offlineRes.status).toBe(503);
    const offlineJson = (await offlineRes.json()) as {
      error: { code: string };
    };
    expect(offlineJson.error.code).toBe("LOCAL_COMPUTER_OFFLINE");
  });

  it("revokes Look Around Run Tokens when a sweep completes", async () => {
    const computerRegistry = createTestLocalComputerRegistry();
    computerRegistry.enroll({
      computerId: target.computerId,
      tenantId: target.tenantId,
      ownerActorId: target.ownerActorId,
    });
    const revokeRunTokens = vi.fn(async () => undefined);
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 60_000,
      computerRegistry,
      agentCliCredentialIssuer: {
        profile: (id) => ({
          url: "https://teamhub.example",
          tenantId: id.tenantId,
          agentId: id.agentId,
        }),
        issue: async () => "current",
        revokeRunTokens,
      },
    });
    const sent: AgentToDaemonEnvelope[] = [];
    const connection = await gateway.acceptConnection(
      {
        runnerId: target.computerId,
        credentialGeneration: 0,
        tenantOwners: [
          { tenantId: target.tenantId, ownerActorId: target.ownerActorId },
        ],
      },
      {
        type: "runner.hello",
        platform: "darwin",
        protocol_version: "2",
        daemon_version: "dev",
        ...currentRunnerIdentity(),
        capabilities: [...CURRENT_RUNNER_CAPABILITIES],
        runner_id: target.computerId,
        display_name: "Look Around Mac",
        connection_nonce: "nonce-look-revoke",
        sent_at: new Date().toISOString(),
        runtimes: ["codex"],
        runtime_diagnostics: runtimeDiagnostics(),
        workspace_grants: [
          {
            grant_id: target.workspaceGrantId,
            tenant_id: target.tenantId,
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
            queueMicrotask(() => {
              void connection.receive({
                type: "agent_runner.state",
                state: "ready",
                protocol_version: "2",
                command_id: envelope.command_id,
                tenant_id: envelope.tenant_id,
                registration_id: envelope.registration_id,
                assignment_revision: envelope.assignment_revision,
                runner_id: envelope.runner_id,
                agent_id: envelope.agent_id,
                connection_epoch: envelope.connection_epoch,
                runner_revision: envelope.runner_revision,
                runner_pid: 100,
                cli_credential: {
                  assignment_revision: envelope.assignment_revision,
                  profile: {
                    url: "https://teamhub.example",
                    tenant_id: target.tenantId,
                    agent_id: target.agentId,
                  },
                  sha256: "a".repeat(64),
                },
              });
            });
          }
        }),
        close: vi.fn(),
      },
    );
    connections.push(connection);

    const runPromise = gateway.runLookAroundSweep({
      tenantId: target.tenantId,
      ownerActorId: target.ownerActorId,
      computerId: target.computerId,
      agentId: target.agentId,
      runId: "look-run-revoke-1",
      runtimeType: "codex",
      modelId: "codex-default",
      workspaceGrantId: target.workspaceGrantId,
      assignmentRevision: 1,
      policyMode: "read_only_sweep",
      prompt: "Inspect repo",
      maxDurationSec: 60,
    });
    const start = await waitForOperationStart(sent);
    await connection.receive({
      type: "operation.accepted",
      protocol_version: start.protocol_version,
      host_access: start.host_access,
      tenant_id: start.tenant_id,
      registration_id: start.registration_id,
      assignment_revision: start.assignment_revision,
      runner_id: start.runner_id,
      agent_id: start.agent_id,
      operation_id: start.operation_id,
      connection_epoch: start.connection_epoch,
      runner_revision: start.runner_revision,
      generation: start.generation,
      execution_lease_id: start.execution_lease_id,
      workspace_grant_id: start.workspace_grant_id,
      runtime_type: start.runtime_type,
      execution_context_key: start.execution_context_key,
      runtime_instance_id: start.runtime_instance_id,
      context_view_ref: start.context_view_ref,
      seq: 1,
      command_id: start.command_id,
      runner_pid: 4242,
    });
    await connection.receive({
      type: "operation.completed",
      protocol_version: start.protocol_version,
      host_access: start.host_access,
      tenant_id: start.tenant_id,
      registration_id: start.registration_id,
      assignment_revision: start.assignment_revision,
      runner_id: start.runner_id,
      agent_id: start.agent_id,
      operation_id: start.operation_id,
      connection_epoch: start.connection_epoch,
      runner_revision: start.runner_revision,
      generation: start.generation,
      execution_lease_id: start.execution_lease_id,
      workspace_grant_id: start.workspace_grant_id,
      runtime_type: start.runtime_type,
      execution_context_key: start.execution_context_key,
      runtime_instance_id: start.runtime_instance_id,
      context_view_ref: start.context_view_ref,
      seq: 2,
      result: {
        type: "run",
        final_response: "Done",
        session: { threadId: "thread-look-revoke" },
      },
    });
    await runPromise;
    expect(revokeRunTokens).toHaveBeenCalledWith(
      { tenantId: target.tenantId, agentId: target.agentId },
      { runId: "look-run-revoke-1" },
      undefined,
    );
  });

  describe("maxDurationSec timeout ceiling alignment (up to 1800s)", () => {
    const createControllableLookAround = () => {
      let resolveResult!: (value: {
        type: "run";
        final_response: string;
        session: { threadId: string };
      }) => void;
      let rejectResult!: (reason?: unknown) => void;
      const result = new Promise<{
        type: "run";
        final_response: string;
        session: { threadId: string };
      }>((resolve, reject) => {
        resolveResult = resolve;
        rejectResult = reject;
      });
      const cancel = vi.fn(async (reason: string) => {
        rejectResult(new Error(`cancelled: ${reason}`));
      });
      const operation: RunnerOperation = {
        operationId: "op-look-duration",
        events: {
          async *[Symbol.asyncIterator]() {
            // No streamed events required for timeout tests.
          },
        },
        result,
        input: vi.fn(),
        cancel,
      };
      const startOperation = vi.fn(async () => operation);
      const lookAround = new RunnerLookAround({
        getConnection: () => ({
          connected: true,
          operationReconciled: true,
          tenantOwners: new Map([[target.tenantId, target.ownerActorId]]),
        }),
        ensureReadyLocalAgentRunner: vi.fn(async () => 1),
        startOperation,
        createOfflineError: () => new LocalComputerOfflineError(),
        createNotFoundError: () => new LocalComputerNotFoundError(),
      });
      return { lookAround, cancel, resolveResult, startOperation };
    };

    it("honors maxDurationSec=1800 without timing out at 900s and times out at 1800s", async () => {
      expect(MAX_LOOK_AROUND_MAX_DURATION_SEC).toBe(1800);
      vi.useFakeTimers();
      try {
        const { lookAround, cancel, startOperation } =
          createControllableLookAround();
        const runPromise = lookAround.runSweep({
          tenantId: target.tenantId,
          ownerActorId: target.ownerActorId,
          computerId: target.computerId,
          agentId: target.agentId,
          runId: "look-run-1800",
          runtimeType: "codex",
          modelId: "codex-default",
          workspaceGrantId: target.workspaceGrantId,
          assignmentRevision: 1,
          policyMode: "read_only_sweep",
          prompt: "Inspect repo",
          maxDurationSec: 1800,
        });
        // Prevent unhandled rejection when timer advances to 1800s.
        runPromise.catch(() => undefined);

        await vi.waitFor(() => expect(startOperation).toHaveBeenCalledTimes(1));

        // Must NOT time out at the legacy 900s cap or just before 1800s.
        await vi.advanceTimersByTimeAsync(900_000);
        expect(cancel).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(899_000);
        expect(cancel).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1_000);
        expect(cancel).toHaveBeenCalledWith("look_around_timeout");
        await expect(runPromise).rejects.toMatchObject({
          name: "LocalLookAroundSweepError",
          code: "LOOK_AROUND_TIMEOUT",
          message: "Look Around sweep timed out after 1800s",
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it("completes a sweep running past 900s when within maxDurationSec=1800", async () => {
      vi.useFakeTimers();
      try {
        const { lookAround, cancel, resolveResult, startOperation } =
          createControllableLookAround();
        const runPromise = lookAround.runSweep({
          tenantId: target.tenantId,
          ownerActorId: target.ownerActorId,
          computerId: target.computerId,
          agentId: target.agentId,
          runId: "look-run-1200-ok",
          runtimeType: "codex",
          modelId: "codex-default",
          workspaceGrantId: target.workspaceGrantId,
          assignmentRevision: 1,
          policyMode: "read_only_sweep",
          prompt: "Inspect repo",
          maxDurationSec: 1800,
        });

        await vi.waitFor(() => expect(startOperation).toHaveBeenCalledTimes(1));

        await vi.advanceTimersByTimeAsync(1_200_000);
        expect(cancel).not.toHaveBeenCalled();

        resolveResult({
          type: "run",
          final_response: "Completed at 1200s",
          session: { threadId: "thread-1200" },
        });
        await expect(runPromise).resolves.toEqual({
          runId: "look-run-1200-ok",
          operationId: "op-look-duration",
          finalResponse: "Completed at 1200s",
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it("clamps maxDurationSec above 1800 down to 1800s", async () => {
      vi.useFakeTimers();
      try {
        const { lookAround, cancel, startOperation } =
          createControllableLookAround();
        const runPromise = lookAround.runSweep({
          tenantId: target.tenantId,
          ownerActorId: target.ownerActorId,
          computerId: target.computerId,
          agentId: target.agentId,
          runId: "look-run-clamp-2400",
          runtimeType: "codex",
          modelId: "codex-default",
          workspaceGrantId: target.workspaceGrantId,
          assignmentRevision: 1,
          policyMode: "read_only_sweep",
          prompt: "Inspect repo",
          maxDurationSec: 2400,
        });
        runPromise.catch(() => undefined);

        await vi.waitFor(() => expect(startOperation).toHaveBeenCalledTimes(1));

        await vi.advanceTimersByTimeAsync(1_799_000);
        expect(cancel).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1_000);
        expect(cancel).toHaveBeenCalledWith("look_around_timeout");
        await expect(runPromise).rejects.toMatchObject({
          name: "LocalLookAroundSweepError",
          code: "LOOK_AROUND_TIMEOUT",
          message: "Look Around sweep timed out after 1800s",
        });
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
