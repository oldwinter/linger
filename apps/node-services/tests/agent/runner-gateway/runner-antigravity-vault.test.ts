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
  storage_mode: "keychain",
  revision: "rev-keychain-1",
  current_account: {
    present: true,
    saved: true,
    account_id: "agvacct_0123456789abcdef01234567",
    email: "alice@example.test",
    display_name: "Alice Primary",
    subject: "sub-alice-1",
    auth_method: "oauth",
    account_key_hash: "hash-alice-1",
    storage_mode: "keychain",
    revision: "rev-keychain-1",
  },
  accounts: [
    {
      id: "agvacct_0123456789abcdef01234567",
      email: "alice@example.test",
      display_name: "Alice Primary",
      subject: "sub-alice-1",
      auth_method: "oauth",
      account_key_hash: "hash-alice-1",
      is_active: true,
      storage_mode: "keychain",
      priority: 1,
      enabled: true,
      status: "ready",
      bucket_cooldowns: {
        gemini: "2026-12-09T06:00:00Z",
      },
      usage: {
        input_tokens: 1200,
        output_tokens: 300,
        requests: 4,
      },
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
      daemon_version: options?.daemonVersion ?? "dev",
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

describe("RunnerAntigravityVault RPC bridge", () => {
  it("advertises antigravity_vault service_feature and executes Vault commands end-to-end", async () => {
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
      action: "select",
      accountId: "agvacct_0123456789abcdef01234567",
      expectedRevision: "rev-keychain-1",
    });

    const command = sent.find(isAntigravityVaultCommand);
    expect(command?.action).toBe("select");
    expect(command?.account_id).toBe("agvacct_0123456789abcdef01234567");
    expect(command?.expected_revision).toBe("rev-keychain-1");
    expect(outcome).toEqual({
      action: "select",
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
            code: "ANTIGRAVITY_ACCOUNT_ACTIVE",
            message: "Switch to another account first.",
            retryable: false,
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
        action: "remove",
        accountId: "agvacct_0123456789abcdef01234567",
      }),
    ).rejects.toMatchObject({
      name: "LocalAntigravityVaultError",
      code: "ANTIGRAVITY_ACCOUNT_ACTIVE",
    });
  });

  it("rejects any Vault wire frame attempting to smuggle raw token fields", () => {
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

  it("routes HTTP antigravity-vault:execute requests and maps error codes cleanly", async () => {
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

    executeAntigravityVault.mockRejectedValueOnce(
      new LocalAntigravityVaultError(
        "ANTIGRAVITY_ACCOUNT_ACTIVE",
        "Active account cannot be removed",
        false,
      ),
    );
    const conflictRes = await app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "remove",
        account_id: "agvacct_0123456789abcdef01234567",
      }),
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
