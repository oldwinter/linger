import type {
  AgentToDaemonEnvelope,
  CapabilityRoutinePrecheck,
  RoutinePrecheckResult,
  RunnerWelcome,
} from "@linger/wire-contracts/runner-gateway/types";
import { parseDaemonToAgentEnvelope } from "@linger/wire-contracts/runner-gateway/validator";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LocalComputerCapabilityError,
  LocalComputerNotFoundError,
  LocalComputerOfflineError,
  LocalRoutinePrecheckError,
} from "../../../src/agent/runner-gateway/local-computer-management.js";
import { type RunnerGatewayConnection } from "../../../src/agent/runner-gateway/runner-gateway.js";
import {
  createLocalComputerRouteHandlers,
  LocalComputerHttpError,
  registerLocalComputerRoutinePrecheckRoutes,
} from "../../../src/agent/executor/http/local-computer-http.js";
import { createTestLocalComputerRegistry } from "../test-support/local-computer-registry.js";
import { createTestRunnerGateway } from "../test-support/runner-gateway.js";
import { runtimeDiagnostics } from "./runtime-diagnostics-fixture.js";
import {
  CURRENT_RUNNER_CAPABILITIES,
  currentRunnerIdentity,
} from "../test-support/runner-capabilities.js";

const connections: RunnerGatewayConnection[] = [];
afterEach(() => {
  for (const connection of connections.splice(0)) connection.disconnect();
});

const target = {
  computerId: "computer-precheck-1",
  tenantId: "tenant-1",
  ownerActorId: "actor-1",
  workspaceGrantId: "grant-owner-1",
} as const;

const sampleResult: RoutinePrecheckResult = {
  passed: true,
  exit_code: 0,
  output: "M apps/teamhub/internal/reminder/scheduler.go",
  truncated: false,
  duration_ms: 18,
};

const isRoutinePrecheckCommand = (
  frame: AgentToDaemonEnvelope,
): frame is CapabilityRoutinePrecheck =>
  frame.type === "execute" && frame.kind === "routine_precheck";

const connectComputer = async (options?: {
  daemonVersion?: string;
  includeGrant?: boolean;
  onCommand?: (
    cmd: CapabilityRoutinePrecheck,
    connection: RunnerGatewayConnection,
  ) => void;
}) => {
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
  const close = vi.fn();
  let resolveConnection!: (conn: RunnerGatewayConnection) => void;
  const connectionReady = new Promise<RunnerGatewayConnection>((resolve) => {
    resolveConnection = resolve;
  });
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
      daemon_version: options?.daemonVersion ?? "0.87.0",
      ...currentRunnerIdentity(),
      capabilities: [...CURRENT_RUNNER_CAPABILITIES],
      runner_id: target.computerId,
      display_name: "Precheck Mac",
      connection_nonce: "nonce-precheck-1",
      sent_at: new Date().toISOString(),
      runtimes: ["codex"],
      runtime_diagnostics: runtimeDiagnostics(),
      workspace_grants:
        options?.includeGrant === false
          ? []
          : [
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
        if (isRoutinePrecheckCommand(envelope) && options?.onCommand) {
          const handler = options.onCommand;
          void connectionReady.then((conn) => handler(envelope, conn));
        }
      }),
      close,
    },
  );
  resolveConnection(connection);
  connections.push(connection);
  return { gateway, connection, sent, close };
};

describe("RunnerRoutinePrecheck RPC and HTTP bridge", () => {
  it("advertises routine_precheck service_feature and executes read-only prechecks end-to-end", async () => {
    const { gateway, sent } = await connectComputer({
      daemonVersion: "0.80.0",
      onCommand: (cmd, connection) => {
        void connection.receive({
          type: "executed",
          kind: "routine_precheck",
          outcome: "succeeded",
          protocol_version: cmd.protocol_version,
          command_id: cmd.command_id,
          runner_id: cmd.runner_id,
          tenant_id: cmd.tenant_id,
          owner_actor_id: cmd.owner_actor_id,
          connection_epoch: cmd.connection_epoch,
          expires_at: cmd.expires_at,
          result: sampleResult,
        });
      },
    });

    const welcome = sent.find(
      (frame): frame is RunnerWelcome => frame.type === "runner.welcome",
    );
    expect(welcome?.service_features).toContain("routine_precheck");

    const outcome = await gateway.executeRoutinePrecheck({
      tenantId: target.tenantId,
      ownerActorId: target.ownerActorId,
      computerId: target.computerId,
      workspaceGrantId: target.workspaceGrantId,
      command: "git status --porcelain",
      timeoutMs: 10_000,
    });

    const command = sent.find(isRoutinePrecheckCommand);
    expect(command?.workspace_grant_id).toBe(target.workspaceGrantId);
    expect(command?.command).toBe("git status --porcelain");
    expect(command?.timeout_ms).toBe(10_000);
    expect(outcome).toEqual(sampleResult);
  });

  it("refuses older Daemons below 0.80.0 without advertising or sending unknown frames", async () => {
    const { gateway, sent } = await connectComputer({
      daemonVersion: "0.79.0",
    });

    const welcome = sent.find(
      (frame): frame is RunnerWelcome => frame.type === "runner.welcome",
    );
    expect(welcome?.service_features).not.toContain("routine_precheck");

    await expect(
      gateway.executeRoutinePrecheck({
        tenantId: target.tenantId,
        ownerActorId: target.ownerActorId,
        computerId: target.computerId,
        workspaceGrantId: target.workspaceGrantId,
        command: "git status --porcelain",
      }),
    ).rejects.toBeInstanceOf(LocalComputerCapabilityError);
    expect(sent.filter(isRoutinePrecheckCommand)).toHaveLength(0);
  });

  it("enforces owner scope, workspace grant authorization, Daemon failures, and disconnects", async () => {
    const { gateway, connection } = await connectComputer({
      onCommand: (cmd, conn) => {
        if (cmd.command === "disconnect-me") {
          conn.disconnect();
          return;
        }
        void conn.receive({
          type: "executed",
          kind: "routine_precheck",
          outcome: "failed",
          protocol_version: cmd.protocol_version,
          command_id: cmd.command_id,
          runner_id: cmd.runner_id,
          tenant_id: cmd.tenant_id,
          owner_actor_id: cmd.owner_actor_id,
          connection_epoch: cmd.connection_epoch,
          expires_at: cmd.expires_at,
          error: {
            code: "ROUTINE_PRECHECK_TIMEOUT",
            message: "Timed out.",
            retryable: true,
          },
        });
      },
    });

    await expect(
      gateway.executeRoutinePrecheck({
        tenantId: target.tenantId,
        ownerActorId: "not-the-owner",
        computerId: target.computerId,
        workspaceGrantId: target.workspaceGrantId,
        command: "git status",
      }),
    ).rejects.toBeInstanceOf(LocalComputerNotFoundError);

    await expect(
      gateway.executeRoutinePrecheck({
        tenantId: target.tenantId,
        ownerActorId: target.ownerActorId,
        computerId: target.computerId,
        workspaceGrantId: "grant-unauthorized",
        command: "git status",
      }),
    ).rejects.toMatchObject({
      name: "LocalRoutinePrecheckError",
      code: "ROUTINE_PRECHECK_GRANT_UNAVAILABLE",
    });

    await expect(
      gateway.executeRoutinePrecheck({
        tenantId: target.tenantId,
        ownerActorId: target.ownerActorId,
        computerId: target.computerId,
        workspaceGrantId: target.workspaceGrantId,
        command: "git status",
      }),
    ).rejects.toMatchObject({
      name: "LocalRoutinePrecheckError",
      code: "ROUTINE_PRECHECK_TIMEOUT",
    });

    await expect(
      gateway.executeRoutinePrecheck({
        tenantId: target.tenantId,
        ownerActorId: target.ownerActorId,
        computerId: target.computerId,
        workspaceGrantId: target.workspaceGrantId,
        command: "disconnect-me",
      }),
    ).rejects.toBeInstanceOf(LocalComputerOfflineError);
    void connection;
  });

  it("rejects RoutinePrecheckResult frames with unexpected extra fields", () => {
    expect(() =>
      parseDaemonToAgentEnvelope({
        type: "executed",
        kind: "routine_precheck",
        outcome: "succeeded",
        protocol_version: "2",
        command_id: "cmd-1",
        runner_id: target.computerId,
        tenant_id: target.tenantId,
        owner_actor_id: target.ownerActorId,
        connection_epoch: 1,
        expires_at: "2026-12-12T12:00:00Z",
        result: {
          ...sampleResult,
          unexpected_field: true,
        },
      }),
    ).toThrow();
  });

  it("routes HTTP routine-precheck:execute requests and maps errors to contract status codes", async () => {
    const executeRoutinePrecheck = vi.fn();
    const handlers = createLocalComputerRouteHandlers({
      localComputerManagement: {
        executeRoutinePrecheck,
      } as never,
      pathId: (context, name) => context.req.param(name)!,
      readJsonBody: async (context) => context.req.json(),
    });
    const app = new Hono();
    app.onError((error, context) => {
      if (error instanceof LocalComputerHttpError) {
        return context.json(
          { error: { code: error.errorCode, message: error.message } },
          error.status,
        );
      }
      return context.json({ error: { code: "INTERNAL" } }, 500);
    });
    registerLocalComputerRoutinePrecheckRoutes(app, handlers);

    const path = `/v1/tenants/${target.tenantId}/owners/${target.ownerActorId}/local-computers/${target.computerId}/routine-precheck:execute`;

    executeRoutinePrecheck.mockResolvedValueOnce(sampleResult);
    const okRes = await app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        workspace_grant_id: target.workspaceGrantId,
        command: "git status --porcelain",
        timeout_ms: 15_000,
      }),
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual(sampleResult);

    const badRes = await app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        workspace_grant_id: target.workspaceGrantId,
        command: "   ",
      }),
    });
    expect(badRes.status).toBe(400);

    executeRoutinePrecheck.mockRejectedValueOnce(
      new LocalComputerCapabilityError("Local Computer must be updated"),
    );
    const unsupportedRes = await app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        workspace_grant_id: target.workspaceGrantId,
        command: "git status",
      }),
    });
    expect(unsupportedRes.status).toBe(409);
    expect(await unsupportedRes.json()).toMatchObject({
      error: { code: "ROUTINE_PRECHECK_UNSUPPORTED" },
    });

    executeRoutinePrecheck.mockRejectedValueOnce(
      new LocalRoutinePrecheckError(
        "ROUTINE_PRECHECK_TIMEOUT",
        "Timed out",
        true,
      ),
    );
    const timeoutRes = await app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        workspace_grant_id: target.workspaceGrantId,
        command: "git status",
      }),
    });
    expect(timeoutRes.status).toBe(504);

    executeRoutinePrecheck.mockRejectedValueOnce(
      new LocalComputerOfflineError(),
    );
    const offlineRes = await app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        workspace_grant_id: target.workspaceGrantId,
        command: "git status",
      }),
    });
    expect(offlineRes.status).toBe(503);
  });
});
