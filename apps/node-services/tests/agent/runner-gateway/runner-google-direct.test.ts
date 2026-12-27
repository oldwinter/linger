import type {
  AgentToDaemonEnvelope,
  CapabilityGoogleDirect,
  GoogleDirectTokenHealth,
  RunnerWelcome,
} from "@linger/wire-contracts/runner-gateway/types";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LocalComputerCapabilityError,
  LocalComputerNotFoundError,
  LocalComputerOfflineError,
  LocalGoogleDirectError,
} from "../../../src/agent/runner-gateway/local-computer-management.js";
import {
  RunnerGatewayProtocolError,
  type RunnerGatewayConnection,
} from "../../../src/agent/runner-gateway/runner-gateway.js";
import {
  createLocalComputerRouteHandlers,
  LocalComputerHttpError,
  registerLocalComputerGoogleDirectRoutes,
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
  computerId: "computer-gdirect-1",
  tenantId: "tenant-1",
  ownerActorId: "actor-1",
} as const;

const sampleHealth: GoogleDirectTokenHealth = {
  configured: true,
  connected: true,
  token_healthy: true,
  needs_reauth: false,
  has_refresh_token: true,
  account_email: "owner@example.test",
  scopes: ["gmail.readonly", "calendar.readonly"],
  services: ["gmail", "google_calendar"],
  token_expires_at: "2026-12-04T23:00:00Z",
  observed_at: "2026-12-04T22:00:00Z",
};

const isGoogleDirectCommand = (
  frame: AgentToDaemonEnvelope,
): frame is CapabilityGoogleDirect =>
  frame.type === "execute" && frame.kind === "google_direct";

const connectComputer = async (options?: {
  daemonVersion?: string;
  onCommand?: (
    cmd: CapabilityGoogleDirect,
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
      display_name: "Google Direct Mac",
      connection_nonce: "nonce-gdirect-1",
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
        if (isGoogleDirectCommand(envelope) && options?.onCommand) {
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

describe("RunnerGoogleDirect RPC bridge", () => {
  it("advertises google_direct service_feature and returns secret-free result plus token health", async () => {
    const { gateway, sent } = await connectComputer({
      onCommand: (cmd, connection) => {
        void connection.receive({
          type: "executed",
          kind: "google_direct",
          action: cmd.action,
          outcome: "succeeded",
          protocol_version: cmd.protocol_version,
          command_id: cmd.command_id,
          runner_id: cmd.runner_id,
          tenant_id: cmd.tenant_id,
          owner_actor_id: cmd.owner_actor_id,
          connection_epoch: cmd.connection_epoch,
          expires_at: cmd.expires_at,
          result: { messages: [{ id: "m1", threadId: "t1" }] },
          token_health: sampleHealth,
        });
      },
    });

    const welcome = sent.find(
      (frame): frame is RunnerWelcome => frame.type === "runner.welcome",
    );
    expect(welcome?.service_features).toContain("google_direct");

    const outcome = await gateway.executeGoogleDirect({
      tenantId: target.tenantId,
      ownerActorId: target.ownerActorId,
      computerId: target.computerId,
      action: "gmail_list",
      arguments: { query: "from:boss", max_results: 5 },
    });

    const command = sent.find(isGoogleDirectCommand);
    expect(command).toBeDefined();
    expect(command?.action).toBe("gmail_list");
    expect(command?.arguments).toEqual({ query: "from:boss", max_results: 5 });
    expect(outcome).toEqual({
      action: "gmail_list",
      result: { messages: [{ id: "m1", threadId: "t1" }] },
      tokenHealth: sampleHealth,
    });
  });

  it("gates older Daemons cleanly during rolling upgrades without sending unknown frames", async () => {
    const { gateway, sent } = await connectComputer({
      daemonVersion: "0.75.0",
    });

    const welcome = sent.find(
      (frame): frame is RunnerWelcome => frame.type === "runner.welcome",
    );
    expect(welcome?.service_features).not.toContain("google_direct");

    await expect(
      gateway.executeGoogleDirect({
        tenantId: target.tenantId,
        ownerActorId: target.ownerActorId,
        computerId: target.computerId,
        action: "status",
      }),
    ).rejects.toBeInstanceOf(LocalComputerCapabilityError);
    expect(sent.filter(isGoogleDirectCommand)).toHaveLength(0);
  });

  it("rejects ownership mismatches and offline Computers before dispatching RPCs", async () => {
    const { gateway, connection, sent } = await connectComputer();

    await expect(
      gateway.executeGoogleDirect({
        tenantId: target.tenantId,
        ownerActorId: "intruder-actor",
        computerId: target.computerId,
        action: "status",
      }),
    ).rejects.toBeInstanceOf(LocalComputerNotFoundError);
    expect(sent.filter(isGoogleDirectCommand)).toHaveLength(0);

    connection.disconnect();
    await expect(
      gateway.executeGoogleDirect({
        tenantId: target.tenantId,
        ownerActorId: target.ownerActorId,
        computerId: target.computerId,
        action: "status",
      }),
    ).rejects.toBeInstanceOf(LocalComputerOfflineError);
  });

  it("preserves token_health on Daemon failure and rejects spoofed outcome identities", async () => {
    const revokedHealth: GoogleDirectTokenHealth = {
      ...sampleHealth,
      token_healthy: false,
      needs_reauth: true,
      last_error: "Google OAuth refresh token was revoked or expired",
    };
    const { gateway, connection } = await connectComputer({
      onCommand: (cmd, conn) => {
        void conn.receive({
          type: "executed",
          kind: "google_direct",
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
            code: "GOOGLE_DIRECT_TOKEN_REVOKED",
            message: "Reconnect Google Direct OAuth.",
            retryable: false,
          },
          token_health: revokedHealth,
        });
      },
    });

    await expect(
      gateway.executeGoogleDirect({
        tenantId: target.tenantId,
        ownerActorId: target.ownerActorId,
        computerId: target.computerId,
        action: "gmail_list",
      }),
    ).rejects.toMatchObject({
      name: "LocalGoogleDirectError",
      code: "GOOGLE_DIRECT_TOKEN_REVOKED",
      retryable: false,
      tokenHealth: revokedHealth,
    });

    // Spoofed owner_actor_id in outcome triggers protocol error and closes connection.
    const { connection: spoofConn, close } = await connectComputer();
    await expect(
      spoofConn.receive({
        type: "executed",
        kind: "google_direct",
        action: "status",
        outcome: "succeeded",
        protocol_version: "2",
        command_id: "cmd-spoof",
        runner_id: target.computerId,
        tenant_id: target.tenantId,
        owner_actor_id: "spoofed-owner",
        connection_epoch: 1,
        expires_at: "2026-12-04T23:00:00Z",
        result: {},
        token_health: sampleHealth,
      }),
    ).rejects.toBeInstanceOf(RunnerGatewayProtocolError);
    expect(close).toHaveBeenCalledWith(1002, "Runner protocol violation");
    void connection;
  });

  it("rejects in-flight RPCs as offline when the Daemon disconnects", async () => {
    const { gateway, connection } = await connectComputer();
    const pending = gateway.executeGoogleDirect({
      tenantId: target.tenantId,
      ownerActorId: target.ownerActorId,
      computerId: target.computerId,
      action: "drive_list_files",
    });
    connection.disconnect();
    await expect(pending).rejects.toBeInstanceOf(LocalComputerOfflineError);
  });

  it("routes HTTP google-direct:execute requests and preserves token_health on error responses", async () => {
    const revokedHealth: GoogleDirectTokenHealth = {
      ...sampleHealth,
      token_healthy: false,
      needs_reauth: true,
    };
    const app = new Hono();
    app.onError((err, c) => {
      if (err instanceof LocalComputerHttpError) {
        return c.json(
          { error: { code: err.errorCode, message: err.message } },
          err.status,
        );
      }
      return c.json({ error: { code: "internal", message: err.message } }, 500);
    });
    const executeGoogleDirect = vi
      .fn()
      .mockResolvedValueOnce({
        action: "drive_list_files",
        result: { files: [{ id: "f-1", name: "Spec" }] },
        tokenHealth: sampleHealth,
      })
      .mockRejectedValueOnce(
        new LocalGoogleDirectError(
          "GOOGLE_DIRECT_TOKEN_REVOKED",
          "Token revoked",
          false,
          revokedHealth,
        ),
      );
    const handlers = createLocalComputerRouteHandlers({
      localComputerManagement: {
        removeLocalComputer: vi.fn(),
        runLocalComputerMutation: vi.fn(),
        requireLocalPlacement: vi.fn(),
        executeGoogleDirect,
      },
      pathId: (c, name) => c.req.param(name) ?? "",
      readJsonBody: async (c) => c.req.json(),
    });
    registerLocalComputerGoogleDirectRoutes(app, handlers);

    const path = `/v1/tenants/${target.tenantId}/owners/${target.ownerActorId}/local-computers/${target.computerId}/google-direct:execute`;

    const okRes = await app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "drive_list_files",
        arguments: { query: "trashed = false" },
      }),
    });
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("cache-control")).toBe("no-store");
    expect(await okRes.json()).toEqual({
      action: "drive_list_files",
      result: { files: [{ id: "f-1", name: "Spec" }] },
      token_health: sampleHealth,
    });

    const errRes = await app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "gmail_list" }),
    });
    expect(errRes.status).toBe(409);
    expect(await errRes.json()).toEqual({
      error: {
        code: "GOOGLE_DIRECT_TOKEN_REVOKED",
        message: "Token revoked",
        retryable: false,
      },
      token_health: revokedHealth,
    });

    const invalidRes = await app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "invalid_action" }),
    });
    expect(invalidRes.status).toBe(400);
  });
});
