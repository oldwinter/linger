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

  it("mints a read_only_sweep th_run_* Run Token and forwards cli_run_context on dev daemons, stripping it on older daemons", async () => {
    const runToken = `th_run_eyJydW5faWQiOiJsb29rLXJ1bi10b2sifQ.${"s".repeat(43)}`;
    const expiresAt = "2026-12-05T12:15:00.000Z";
    const connectWithVersion = async (daemonVersion: string) => {
      const computerRegistry = createTestLocalComputerRegistry();
      computerRegistry.enroll({
        computerId: target.computerId,
        tenantId: target.tenantId,
        ownerActorId: target.ownerActorId,
      });
      const issueRunToken = vi.fn(async () => ({
        tokenId: "rtok_look_1",
        accessToken: runToken,
        runId: "look-run-tok",
        contextKind: "look_around" as const,
        contextId: "look-run-tok",
        policyMode: "read_only_sweep" as const,
        externalNonOwner: false,
        expiresAt,
      }));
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
          issueRunToken,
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
          daemon_version: daemonVersion,
          ...currentRunnerIdentity(),
          capabilities: [...CURRENT_RUNNER_CAPABILITIES],
          runner_id: target.computerId,
          display_name: "Look Around Mac",
          connection_nonce: `nonce-${daemonVersion}`,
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
                    sha256: "a".repeat(64),
                    profile: {
                      url: "https://teamhub.example",
                      tenant_id: envelope.tenant_id,
                      agent_id: envelope.agent_id,
                    },
                  },
                });
              });
            }
          }),
          close: vi.fn(),
        },
      );
      connections.push(connection);
      return { gateway, connection, sent, issueRunToken };
    };

    // 1. Current/dev Daemon receives run_token and look_around scope in cli_run_context.
    const devEnv = await connectWithVersion("dev");
    const devPromise = devEnv.gateway.runLookAroundSweep({
      tenantId: target.tenantId,
      ownerActorId: target.ownerActorId,
      computerId: target.computerId,
      agentId: target.agentId,
      runId: "look-run-tok",
      runtimeType: "codex",
      modelId: "codex-default",
      workspaceGrantId: target.workspaceGrantId,
      assignmentRevision: 1,
      policyMode: "read_only_sweep",
      prompt: "Inspect repo",
      maxDurationSec: 60,
    });
    const devStart = await waitForOperationStart(devEnv.sent);
    expect(devEnv.issueRunToken).toHaveBeenCalledWith(
      { tenantId: target.tenantId, agentId: target.agentId },
      {
        computerId: target.computerId,
        workspaceGrantId: target.workspaceGrantId,
      },
      {
        runId: "look-run-tok",
        contextKind: "look_around",
        contextId: "look-run-tok",
        policyMode: "read_only_sweep",
      },
      expect.any(AbortSignal),
    );
    expect(devStart.request.cli_run_context).toEqual({
      run_id: "look-run-tok",
      run_token: runToken,
      run_token_expires_at: expiresAt,
      scope: { kind: "look_around", id: "look-run-tok" },
    });
    const completeOperation = async (
      conn: RunnerGatewayConnection,
      start: OperationStart,
      finalResponse: string,
    ) => {
      await conn.receive({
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
      await conn.receive({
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
          final_response: finalResponse,
          session: { threadId: "thread-look-tok" },
        },
      });
    };

    await completeOperation(devEnv.connection, devStart, "done");
    await expect(devPromise).resolves.toMatchObject({
      runId: "look-run-tok",
      finalResponse: "done",
    });

    // 2. Older Daemon (0.76.0 < 0.77.0) has run_token and look_around scope stripped for wire compatibility.
    const oldEnv = await connectWithVersion("0.76.0");
    const oldPromise = oldEnv.gateway.runLookAroundSweep({
      tenantId: target.tenantId,
      ownerActorId: target.ownerActorId,
      computerId: target.computerId,
      agentId: target.agentId,
      runId: "look-run-tok",
      runtimeType: "codex",
      modelId: "codex-default",
      workspaceGrantId: target.workspaceGrantId,
      assignmentRevision: 1,
      policyMode: "read_only_sweep",
      prompt: "Inspect repo",
      maxDurationSec: 60,
    });
    const oldStart = await waitForOperationStart(oldEnv.sent);
    expect(oldStart.request.cli_run_context).toEqual({
      run_id: "look-run-tok",
    });
    await completeOperation(oldEnv.connection, oldStart, "done-old");
    await expect(oldPromise).resolves.toMatchObject({
      runId: "look-run-tok",
      finalResponse: "done-old",
    });
  });
});
