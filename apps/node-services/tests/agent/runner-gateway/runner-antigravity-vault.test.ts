import type {
  AgentToDaemonEnvelope,
  AntigravityVaultSnapshot,
  CapabilityAntigravityVault,
  RunnerWelcome,
} from "@linger/wire-contracts/runner-gateway/types";
import { parseDaemonToAgentEnvelope } from "@linger/wire-contracts/runner-gateway/validator";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LocalAntigravityVaultError,
  LocalComputerCapabilityError,
  LocalComputerNotFoundError,
  LocalComputerOfflineError,
} from "../../../src/agent/runner-gateway/local-computer-management.js";
import { type RunnerGatewayConnection } from "../../../src/agent/runner-gateway/runner-gateway.js";
import {
  createLocalComputerRouteHandlers,
  LocalComputerHttpError,
  registerLocalComputerAntigravityVaultRoutes,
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
  computerId: "computer-agv-1",
  tenantId: "tenant-1",
  ownerActorId: "actor-1",
} as const;

const sampleSnapshot: AntigravityVaultSnapshot = {
  source: "orca",
  orca_installed: true,
  storage_mode: "orca",
  current_account: {
    present: true,
    account_id: "acct-alice-1",
    email: "alice@example.test",
    display_name: "alice@example.test",
    subject: "sub-alice-1",
    auth_method: "consumer",
    storage_mode: "orca",
  },
  accounts: [
    {
      id: "acct-alice-1",
      email: "alice@example.test",
      display_name: "alice@example.test",
      subject: "sub-alice-1",
      auth_method: "consumer",
      is_active: true,
      is_selected: true,
      quota_buckets: [
        {
          id: "gemini-5h",
          bucket: "gemini",
          window: "5h",
          used_percent: 13,
          resets_at: "2026-12-09T06:00:00Z",
        },
      ],
      created_at: "2026-12-09T01:00:00Z",
      updated_at: "2026-12-09T04:00:00Z",
    },
  ],
};

const isAntigravityVaultCommand = (
  frame: AgentToDaemonEnvelope,
): frame is CapabilityAntigravityVault =>
  frame.type === "execute" && frame.kind === "antigravity_vault";

const connectComputer = async (options?: {
  daemonVersion?: string;
  onCommand?: (
    cmd: CapabilityAntigravityVault,
    connection: RunnerGatewayConnection,
  ) => void;
}) => {
  const computerRegistry = createTestLocalComputerRegistry();
  computerRegistry.enroll({ ...target });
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
      display_name: "Antigravity Mac",
      connection_nonce: "nonce-agv-1",
      sent_at: new Date().toISOString(),
      runtimes: ["codex"],
      runtime_diagnostics: runtimeDiagnostics(),
      workspace_grants: [],
      agent_runners: [],
      active_operations: [],
    },
    {
      send: vi.fn(async (envelope: AgentToDaemonEnvelope) => {
        sent.push(envelope);
        if (isAntigravityVaultCommand(envelope) && options?.onCommand) {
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

describe("RunnerAntigravityVault read-only RPC bridge", () => {
  it("advertises antigravity_vault service_feature and executes read-only list end-to-end", async () => {
    const { gateway, sent } = await connectComputer({
      onCommand: (cmd, connection) => {
        void connection.receive({
          type: "executed",
          kind: "antigravity_vault",
          action: cmd.action,
          outcome: "succeeded",
          protocol_version: cmd.protocol_version,
          command_id: cmd.command_id,
          runner_id: cmd.runner_id,
          tenant_id: cmd.tenant_id,
          owner_actor_id: cmd.owner_actor_id,
          connection_epoch: cmd.connection_epoch,
          expires_at: cmd.expires_at,
          snapshot: sampleSnapshot,
        });
      },
    });

    const welcome = sent.find(
      (frame): frame is RunnerWelcome => frame.type === "runner.welcome",
    );
    expect(welcome?.service_features).toContain("antigravity_vault");

    const outcome = await gateway.executeAntigravityVault({
      tenantId: target.tenantId,
      ownerActorId: target.ownerActorId,
      computerId: target.computerId,
      action: "list",
    });

    const command = sent.find(isAntigravityVaultCommand);
    expect(command?.action).toBe("list");
    expect(outcome).toEqual({
      action: "list",
      snapshot: sampleSnapshot,
    });
  });

  it("refuses older Daemons below rolling-upgrade floor without sending unknown frames", async () => {
    const { gateway, sent } = await connectComputer({
      daemonVersion: "0.77.0",
    });

    const welcome = sent.find(
      (frame): frame is RunnerWelcome => frame.type === "runner.welcome",
    );
    expect(welcome?.service_features).not.toContain("antigravity_vault");

    await expect(
      gateway.executeAntigravityVault({
        tenantId: target.tenantId,
        ownerActorId: target.ownerActorId,
        computerId: target.computerId,
        action: "list",
      }),
    ).rejects.toBeInstanceOf(LocalComputerCapabilityError);
    expect(sent.filter(isAntigravityVaultCommand)).toHaveLength(0);
  });

  it("enforces owner scope and surfaces Daemon structured errors cleanly", async () => {
    const { gateway } = await connectComputer({
      onCommand: (cmd, connection) => {
        void connection.receive({
          type: "executed",
          kind: "antigravity_vault",
          action: cmd.action,
          outcome: "failed",
          protocol_version: cmd.protocol_version,
          command_id: cmd.command_id,
          runner_id: cmd.runner_id,
          tenant_id: cmd.tenant_id,
          owner_actor_id: cmd.owner_actor_id,
          connection_epoch: cmd.connection_epoch,
          expires_at: cmd.expires_at,
          error: {
            code: "ANTIGRAVITY_VAULT_TIMEOUT",
            message: "Timed out.",
            retryable: true,
          },
        });
      },
    });

    await expect(
      gateway.executeAntigravityVault({
        tenantId: target.tenantId,
        ownerActorId: "not-the-owner",
        computerId: target.computerId,
        action: "list",
      }),
    ).rejects.toBeInstanceOf(LocalComputerNotFoundError);

    await expect(
      gateway.executeAntigravityVault({
        tenantId: target.tenantId,
        ownerActorId: target.ownerActorId,
        computerId: target.computerId,
        action: "list",
      }),
    ).rejects.toMatchObject({
      name: "LocalAntigravityVaultError",
      code: "ANTIGRAVITY_VAULT_TIMEOUT",
    });
  });

  it("rejects any snapshot wire frame attempting to smuggle raw token fields", () => {
    expect(() =>
      parseDaemonToAgentEnvelope({
        type: "executed",
        kind: "antigravity_vault",
        action: "list",
        outcome: "succeeded",
        protocol_version: "2",
        command_id: "cmd-1",
        runner_id: target.computerId,
        tenant_id: target.tenantId,
        owner_actor_id: target.ownerActorId,
        connection_epoch: 1,
        expires_at: "2026-12-09T05:00:00Z",
        snapshot: {
          ...sampleSnapshot,
          accounts: [
            {
              ...sampleSnapshot.accounts[0],
              access_token: "ya29.must-be-rejected",
            },
          ],
        },
      }),
    ).toThrow();
  });

  it("routes HTTP antigravity-vault:execute read-only requests and rejects mutations", async () => {
    const executeAntigravityVault = vi.fn();
    const handlers = createLocalComputerRouteHandlers({
      localComputerManagement: {
        executeAntigravityVault,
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
    registerLocalComputerAntigravityVaultRoutes(app, handlers);

    const path = `/v1/tenants/${target.tenantId}/owners/${target.ownerActorId}/local-computers/${target.computerId}/antigravity-vault:execute`;

    executeAntigravityVault.mockResolvedValueOnce({
      action: "list",
      snapshot: sampleSnapshot,
    });
    const okRes = await app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "list" }),
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({
      action: "list",
      snapshot: sampleSnapshot,
    });

    const invalidRes = await app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "save_current" }),
    });
    expect(invalidRes.status).toBe(400);

    executeAntigravityVault.mockRejectedValueOnce(
      new LocalAntigravityVaultError(
        "ANTIGRAVITY_VAULT_UNSUPPORTED",
        "Unsupported",
        false,
      ),
    );
    const conflictRes = await app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "list" }),
    });
    expect(conflictRes.status).toBe(409);

    executeAntigravityVault.mockRejectedValueOnce(
      new LocalComputerOfflineError(),
    );
    const offlineRes = await app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "list" }),
    });
    expect(offlineRes.status).toBe(503);
  });
});
