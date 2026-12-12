import type {
  AgentToDaemonEnvelope,
  CapabilityLookAroundProbe,
  OperationStart,
  RunnerWelcome,
} from "@linger/wire-contracts/runner-gateway/types";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createLocalComputerRouteHandlers,
  registerLocalComputerLookAroundProbeRoutes,
  registerLocalComputerLookAroundRoutes,
} from "../../../src/agent/executor/http/local-computer-http.js";
import { LocalComputerCapabilityError } from "../../../src/agent/runner-gateway/local-computer-management.js";
import type { RunnerGatewayConnection } from "../../../src/agent/runner-gateway/runner-gateway.js";
import { createTestLocalComputerRegistry } from "../test-support/local-computer-registry.js";
import {
  CURRENT_RUNNER_CAPABILITIES,
  currentRunnerIdentity,
} from "../test-support/runner-capabilities.js";
import { createTestRunnerGateway } from "../test-support/runner-gateway.js";
import { runtimeDiagnostics } from "./runtime-diagnostics-fixture.js";

const activeConnections: RunnerGatewayConnection[] = [];
afterEach(() => {
  for (const conn of activeConnections.splice(0)) conn.disconnect();
});

const fixture = {
  computerId: "computer-probe-1",
  tenantId: "tenant-1",
  ownerActorId: "actor-1",
  agentId: "agent-probe-1",
  workspaceGrantId: "grant-owner-1",
} as const;

const isProbeFrame = (
  frame: AgentToDaemonEnvelope,
): frame is CapabilityLookAroundProbe =>
  frame.type === "execute" && frame.kind === "look_around_probe";

const connectProbeComputer = async (options?: {
  daemonVersion?: string;
  onProbe?: (
    cmd: CapabilityLookAroundProbe,
    conn: RunnerGatewayConnection,
  ) => void;
}) => {
  const computerRegistry = createTestLocalComputerRegistry();
  computerRegistry.enroll({
    computerId: fixture.computerId,
    tenantId: fixture.tenantId,
    ownerActorId: fixture.ownerActorId,
  });
  const gateway = createTestRunnerGateway({
    heartbeatIntervalMs: 60_000,
    computerRegistry,
  });
  const sent: AgentToDaemonEnvelope[] = [];
  const diagnostics = runtimeDiagnostics();
  const codexDiag = diagnostics.find((diag) => diag.type === "codex")!;
  codexDiag.models = [
    {
      id: "gpt-5.4",
      label: "GPT-5.4",
      is_default: true,
      allowed_reasoning_effort: [],
      link: "subscription" as const,
    },
    {
      id: "gpt-5.4-mini",
      label: "GPT-5.4 Mini",
      allowed_reasoning_effort: [],
      link: "subscription" as const,
    },
  ];
  const connection = await gateway.acceptConnection(
    {
      runnerId: fixture.computerId,
      credentialGeneration: 0,
      tenantOwners: [
        { tenantId: fixture.tenantId, ownerActorId: fixture.ownerActorId },
      ],
    },
    {
      type: "runner.hello",
      platform: "darwin",
      protocol_version: "2",
      daemon_version: options?.daemonVersion ?? "0.81.0",
      ...currentRunnerIdentity(),
      capabilities: [...CURRENT_RUNNER_CAPABILITIES],
      runner_id: fixture.computerId,
      display_name: "Probe Mac",
      connection_nonce: "nonce-probe-1",
      sent_at: new Date().toISOString(),
      runtimes: ["codex"],
      runtime_diagnostics: diagnostics,
      workspace_grants: [
        {
          grant_id: fixture.workspaceGrantId,
          tenant_id: fixture.tenantId,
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
              runner_pid: 42,
            });
          });
        }
        if (isProbeFrame(envelope) && options?.onProbe) {
          queueMicrotask(() => options.onProbe?.(envelope, connection));
        }
      }),
      close: vi.fn(),
    },
  );
  activeConnections.push(connection);
  return { gateway, connection, sent };
};

const createTestApp = (gateway: ReturnType<typeof createTestRunnerGateway>) => {
  const app = new Hono();
  const handlers = createLocalComputerRouteHandlers({
    localComputerManagement: gateway,
    pathId: (c, name) => c.req.param(name) ?? "",
    readJsonBody: async (c) => c.req.json(),
  });
  registerLocalComputerLookAroundProbeRoutes(app, handlers);
  registerLocalComputerLookAroundRoutes(app, handlers);
  app.onError((err, c) => {
    const httpErr = err as unknown as { status?: number; errorCode?: string };
    const status =
      typeof httpErr.status === "number"
        ? (httpErr.status as 400 | 409 | 429 | 502 | 503)
        : 500;
    const code = httpErr.errorCode ?? "INTERNAL_ERROR";
    return c.json({ error: { code, message: err.message } }, status);
  });
  return app;
};

describe("RunnerLookAroundProbe RPC, HTTP bridge, and model_override", () => {
  it("advertises look_around_probe for >= 0.81.0 and returns deterministic probe results over HTTP", async () => {
    const { gateway, sent } = await connectProbeComputer({
      daemonVersion: "0.81.0",
      onProbe: (cmd, conn) => {
        void conn.receive({
          type: "executed",
          kind: "look_around_probe",
          outcome: "succeeded",
          protocol_version: cmd.protocol_version,
          command_id: cmd.command_id,
          runner_id: cmd.runner_id,
          tenant_id: cmd.tenant_id,
          owner_actor_id: cmd.owner_actor_id,
          connection_epoch: cmd.connection_epoch,
          expires_at: cmd.expires_at,
          result: {
            awake: true,
            workspace_fingerprint: "a".repeat(64),
            repo_count: 2,
            gh_digest_included: false,
            duration_ms: 21,
          },
        });
      },
    });

    const welcome = sent.find(
      (frame): frame is RunnerWelcome => frame.type === "runner.welcome",
    );
    expect(welcome?.service_features).toContain("look_around_probe");

    const app = createTestApp(gateway);
    const res = await app.request(
      `/v1/tenants/${fixture.tenantId}/owners/${fixture.ownerActorId}/local-computers/${fixture.computerId}/look-around:probe`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          workspace_grant_id: fixture.workspaceGrantId,
          scope_repos: ["oldwinter/linger"],
          check_wake: true,
          include_gh: false,
          timeout_ms: 5000,
        }),
      },
    );
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      awake: true,
      workspace_fingerprint: "a".repeat(64),
      repo_count: 2,
      gh_digest_included: false,
      duration_ms: 21,
    });
  });

  it("refuses older Daemons below 0.81.0 with 409 LOOK_AROUND_PROBE_UNSUPPORTED without sending unknown frames", async () => {
    const { gateway, sent } = await connectProbeComputer({
      daemonVersion: "0.80.0",
    });

    const welcome = sent.find(
      (frame): frame is RunnerWelcome => frame.type === "runner.welcome",
    );
    expect(welcome?.service_features).not.toContain("look_around_probe");

    await expect(
      gateway.probeLookAround({
        tenantId: fixture.tenantId,
        ownerActorId: fixture.ownerActorId,
        computerId: fixture.computerId,
        workspaceGrantId: fixture.workspaceGrantId,
      }),
    ).rejects.toBeInstanceOf(LocalComputerCapabilityError);

    const app = createTestApp(gateway);
    const res = await app.request(
      `/v1/tenants/${fixture.tenantId}/owners/${fixture.ownerActorId}/local-computers/${fixture.computerId}/look-around:probe`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          workspace_grant_id: fixture.workspaceGrantId,
        }),
      },
    );
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("LOOK_AROUND_PROBE_UNSUPPORTED");
    expect(sent.some((frame) => isProbeFrame(frame))).toBe(false);
  });

  it("applies look_around model_override per operation without replacing the agent's primary model", async () => {
    const { gateway, connection, sent } = await connectProbeComputer({
      daemonVersion: "0.81.0",
    });

    const runPromise = gateway.runLookAroundSweep({
      tenantId: fixture.tenantId,
      ownerActorId: fixture.ownerActorId,
      computerId: fixture.computerId,
      agentId: fixture.agentId,
      runId: "look-override-1",
      runtimeType: "codex",
      modelId: "gpt-5.4",
      modelOverride: "gpt-5.4-mini",
      workspaceGrantId: fixture.workspaceGrantId,
      assignmentRevision: 1,
      policyMode: "read_only_sweep",
      prompt: "Inspect repo and submit suggestions.",
      maxDurationSec: 60,
    });

    await vi.waitFor(() =>
      expect(sent.some((frame) => frame.type === "operation.start")).toBe(true),
    );
    const start = sent.find(
      (frame): frame is OperationStart => frame.type === "operation.start",
    );
    expect(start).toBeDefined();
    expect(start?.request.runtime.model).toBe("gpt-5.4-mini");
    expect(start?.request.run_context.policy_mode).toBe("read_only_sweep");

    await connection.receive({
      type: "operation.accepted",
      protocol_version: start!.protocol_version,
      host_access: start!.host_access,
      tenant_id: start!.tenant_id,
      registration_id: start!.registration_id,
      assignment_revision: start!.assignment_revision,
      runner_id: start!.runner_id,
      agent_id: start!.agent_id,
      operation_id: start!.operation_id,
      connection_epoch: start!.connection_epoch,
      runner_revision: start!.runner_revision,
      generation: start!.generation,
      execution_lease_id: start!.execution_lease_id,
      workspace_grant_id: start!.workspace_grant_id,
      runtime_type: start!.runtime_type,
      execution_context_key: start!.execution_context_key,
      runtime_instance_id: start!.runtime_instance_id,
      context_view_ref: start!.context_view_ref,
      seq: 1,
      command_id: start!.command_id,
      runner_pid: 42,
    });
    await connection.receive({
      type: "operation.completed",
      protocol_version: start!.protocol_version,
      host_access: start!.host_access,
      tenant_id: start!.tenant_id,
      registration_id: start!.registration_id,
      assignment_revision: start!.assignment_revision,
      runner_id: start!.runner_id,
      agent_id: start!.agent_id,
      operation_id: start!.operation_id,
      connection_epoch: start!.connection_epoch,
      runner_revision: start!.runner_revision,
      generation: start!.generation,
      execution_lease_id: start!.execution_lease_id,
      workspace_grant_id: start!.workspace_grant_id,
      runtime_type: start!.runtime_type,
      execution_context_key: start!.execution_context_key,
      runtime_instance_id: start!.runtime_instance_id,
      context_view_ref: start!.context_view_ref,
      seq: 2,
      result: {
        type: "run",
        final_response: "No findings.",
        session: { threadId: "t-override-1" },
      },
    });

    const result = await runPromise;
    expect(result.finalResponse).toBe("No findings.");
  });

  it("gracefully falls back to the agent default model when look_around model_override is unavailable", async () => {
    const { gateway, connection, sent } = await connectProbeComputer({
      daemonVersion: "0.81.0",
    });

    const runPromise = gateway.runLookAroundSweep({
      tenantId: fixture.tenantId,
      ownerActorId: fixture.ownerActorId,
      computerId: fixture.computerId,
      agentId: fixture.agentId,
      runId: "look-override-fallback-1",
      runtimeType: "codex",
      modelId: "gpt-5.4",
      modelOverride: "nonexistent-cheap-model",
      workspaceGrantId: fixture.workspaceGrantId,
      assignmentRevision: 1,
      policyMode: "read_only_sweep",
      prompt: "Inspect repo and submit suggestions.",
      maxDurationSec: 60,
    });

    await vi.waitFor(() =>
      expect(sent.some((frame) => frame.type === "operation.start")).toBe(true),
    );
    const start = sent.find(
      (frame): frame is OperationStart => frame.type === "operation.start",
    );
    expect(start?.request.runtime.model).toBe("gpt-5.4");

    await connection.receive({
      type: "operation.accepted",
      protocol_version: start!.protocol_version,
      host_access: start!.host_access,
      tenant_id: start!.tenant_id,
      registration_id: start!.registration_id,
      assignment_revision: start!.assignment_revision,
      runner_id: start!.runner_id,
      agent_id: start!.agent_id,
      operation_id: start!.operation_id,
      connection_epoch: start!.connection_epoch,
      runner_revision: start!.runner_revision,
      generation: start!.generation,
      execution_lease_id: start!.execution_lease_id,
      workspace_grant_id: start!.workspace_grant_id,
      runtime_type: start!.runtime_type,
      execution_context_key: start!.execution_context_key,
      runtime_instance_id: start!.runtime_instance_id,
      context_view_ref: start!.context_view_ref,
      seq: 1,
      command_id: start!.command_id,
      runner_pid: 42,
    });
    await connection.receive({
      type: "operation.completed",
      protocol_version: start!.protocol_version,
      host_access: start!.host_access,
      tenant_id: start!.tenant_id,
      registration_id: start!.registration_id,
      assignment_revision: start!.assignment_revision,
      runner_id: start!.runner_id,
      agent_id: start!.agent_id,
      operation_id: start!.operation_id,
      connection_epoch: start!.connection_epoch,
      runner_revision: start!.runner_revision,
      generation: start!.generation,
      execution_lease_id: start!.execution_lease_id,
      workspace_grant_id: start!.workspace_grant_id,
      runtime_type: start!.runtime_type,
      execution_context_key: start!.execution_context_key,
      runtime_instance_id: start!.runtime_instance_id,
      context_view_ref: start!.context_view_ref,
      seq: 2,
      result: {
        type: "run",
        final_response: "Fallback done.",
        session: { threadId: "t-fallback-1" },
      },
    });

    await expect(runPromise).resolves.toMatchObject({
      finalResponse: "Fallback done.",
    });
  });
});
