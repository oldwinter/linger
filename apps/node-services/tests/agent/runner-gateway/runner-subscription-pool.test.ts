import type {
  AgentToDaemonEnvelope,
  CapabilitySubscriptionPoolSync,
  RunnerWelcome,
  SubscriptionProfileConfig,
  SubscriptionProfileRuntimeState,
} from "@linger/wire-contracts/runner-gateway/types";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LocalComputerCapabilityError,
  LocalComputerNotFoundError,
  LocalComputerOfflineError,
  LocalSubscriptionPoolSyncError,
} from "../../../src/agent/runner-gateway/local-computer-management.js";
import {
  RunnerGatewayProtocolError,
  type RunnerGatewayConnection,
} from "../../../src/agent/runner-gateway/runner-gateway.js";
import type {
  TeamHubSubscriptionPoolClient,
  TeamHubSubscriptionPoolSnapshot,
  TeamHubSubscriptionPoolTelemetryReport,
} from "../../../src/agent/runner-gateway/teamhub-subscription-pool-client.js";
import {
  createLocalComputerRouteHandlers,
  registerLocalComputerSubscriptionPoolRoutes,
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
  computerId: "computer-sub-1",
  tenantId: "tenant-1",
  ownerActorId: "actor-1",
} as const;

const sampleProfileConfig: SubscriptionProfileConfig = {
  id: "sub-1",
  runtime: "claude",
  label: "Work Max",
  home_dir: "~/.claude-work",
  priority: 1,
  enabled: true,
};

const sampleRuntimeState: SubscriptionProfileRuntimeState = {
  id: "sub-1",
  runtime: "claude",
  status: "rate_limited",
  cooldown_until: "2026-12-04T22:00:00Z",
  last_error: "5-hour usage limit reached",
  usage: {
    input_tokens: 1500,
    output_tokens: 450,
    cache_read_tokens: 200,
    requests: 4,
  },
  updated_at: "2026-12-04T20:00:00Z",
};

const isSyncCommand = (
  frame: AgentToDaemonEnvelope,
): frame is CapabilitySubscriptionPoolSync =>
  frame.type === "execute" && frame.kind === "subscription_pool_sync";

const connectComputer = async (options?: {
  daemonVersion?: string;
  subscriptionPoolClient?: TeamHubSubscriptionPoolClient;
  autoAckSync?: (
    cmd: CapabilitySubscriptionPoolSync,
    connection: RunnerGatewayConnection,
  ) => void;
}) => {
  const computerRegistry = createTestLocalComputerRegistry();
  computerRegistry.enroll({ ...target });
  const gateway = createTestRunnerGateway({
    heartbeatIntervalMs: 60_000,
    computerRegistry,
    ...(options?.subscriptionPoolClient
      ? { subscriptionPoolClient: options.subscriptionPoolClient }
      : {}),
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
      display_name: "Sub Pool Mac",
      connection_nonce: "nonce-sub-1",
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
        if (isSyncCommand(envelope) && options?.autoAckSync) {
          const ack = options.autoAckSync;
          void connectionReady.then((conn) => ack(envelope, conn));
        }
      }),
      close,
    },
  );
  resolveConnection(connection);
  connections.push(connection);
  return { gateway, connection, sent, close };
};

describe("RunnerSubscriptionPool bidirectional sync", () => {
  it("pushes config snapshots and cooldown resets to the Daemon and returns reconciled state", async () => {
    const { gateway, sent } = await connectComputer({
      autoAckSync: (cmd, connection) => {
        void connection.receive({
          type: "executed",
          kind: "subscription_pool_sync",
          outcome: "succeeded",
          protocol_version: cmd.protocol_version,
          command_id: cmd.command_id,
          runner_id: cmd.runner_id,
          tenant_id: cmd.tenant_id,
          owner_actor_id: cmd.owner_actor_id,
          connection_epoch: cmd.connection_epoch,
          expires_at: cmd.expires_at,
          profiles: [{ ...sampleRuntimeState, status: "ready" }],
        });
      },
    });

    const welcome = sent.find(
      (frame): frame is RunnerWelcome => frame.type === "runner.welcome",
    );
    expect(welcome?.service_features).toContain("subscription_pool_sync");

    const result = await gateway.syncSubscriptionPool({
      tenantId: target.tenantId,
      ownerActorId: target.ownerActorId,
      computerId: target.computerId,
      profiles: [sampleProfileConfig],
      resetProfileIds: ["sub-1"],
    });

    const command = sent.find(isSyncCommand);
    expect(command).toBeDefined();
    expect(command?.profiles).toEqual([sampleProfileConfig]);
    expect(command?.reset_profile_ids).toEqual(["sub-1"]);
    expect(result.profiles).toHaveLength(1);
    expect(result.profiles[0]?.status).toBe("ready");
  });

  it("relays Daemon telemetry snapshots with authenticated owner scope and drops stale revisions", async () => {
    const reported: TeamHubSubscriptionPoolTelemetryReport[] = [];
    const client: TeamHubSubscriptionPoolClient = {
      fetchAuthoritativeConfig: vi.fn(async () => ({
        tenantId: target.tenantId,
        ownerActorId: target.ownerActorId,
        computerId: target.computerId,
        profiles: [],
      })),
      reportTelemetry: vi.fn(async (report) => {
        reported.push(report);
      }),
    };

    const { connection } = await connectComputer({
      subscriptionPoolClient: client,
      autoAckSync: (cmd, conn) => {
        void conn.receive({
          type: "executed",
          kind: "subscription_pool_sync",
          outcome: "succeeded",
          protocol_version: cmd.protocol_version,
          command_id: cmd.command_id,
          runner_id: cmd.runner_id,
          tenant_id: cmd.tenant_id,
          owner_actor_id: cmd.owner_actor_id,
          connection_epoch: cmd.connection_epoch,
          expires_at: cmd.expires_at,
          profiles: [],
        });
      },
    });

    await connection.receive({
      type: "runner.subscription_pool",
      protocol_version: "2",
      runner_id: target.computerId,
      sent_at: "2026-12-04T20:00:00Z",
      revision: 2,
      profiles: [sampleRuntimeState],
    });
    // Stale revision (<= 2) must be ignored.
    await connection.receive({
      type: "runner.subscription_pool",
      protocol_version: "2",
      runner_id: target.computerId,
      sent_at: "2026-12-04T19:59:00Z",
      revision: 1,
      profiles: [{ ...sampleRuntimeState, status: "ready" }],
    });

    await vi.waitFor(() => expect(reported.length).toBe(1));
    expect(reported[0]).toMatchObject({
      tenantId: target.tenantId,
      ownerActorId: target.ownerActorId,
      computerId: target.computerId,
      revision: 2,
      profiles: [sampleRuntimeState],
    });
  });

  it("performs full reconnect reconciliation when a supported Computer connects", async () => {
    const reported: TeamHubSubscriptionPoolTelemetryReport[] = [];
    const snapshot: TeamHubSubscriptionPoolSnapshot = {
      tenantId: target.tenantId,
      ownerActorId: target.ownerActorId,
      computerId: target.computerId,
      profiles: [sampleProfileConfig],
    };
    const client: TeamHubSubscriptionPoolClient = {
      fetchAuthoritativeConfig: vi.fn(async () => snapshot),
      reportTelemetry: vi.fn(async (report) => {
        reported.push(report);
      }),
    };

    const { sent } = await connectComputer({
      daemonVersion: "0.75.0",
      subscriptionPoolClient: client,
      autoAckSync: (cmd, conn) => {
        void conn.receive({
          type: "executed",
          kind: "subscription_pool_sync",
          outcome: "succeeded",
          protocol_version: cmd.protocol_version,
          command_id: cmd.command_id,
          runner_id: cmd.runner_id,
          tenant_id: cmd.tenant_id,
          owner_actor_id: cmd.owner_actor_id,
          connection_epoch: cmd.connection_epoch,
          expires_at: cmd.expires_at,
          profiles: [sampleRuntimeState],
        });
      },
    });

    await vi.waitFor(() => expect(sent.some(isSyncCommand)).toBe(true));
    await vi.waitFor(() => expect(reported.length).toBe(1));
    expect(client.fetchAuthoritativeConfig).toHaveBeenCalledWith(
      target.computerId,
    );
    expect(reported[0]?.profiles).toEqual([sampleRuntimeState]);
  });

  it("enforces strict tenant/owner validation and surfaces Daemon failure codes", async () => {
    const { gateway, connection } = await connectComputer({
      autoAckSync: (cmd, conn) => {
        void conn.receive({
          type: "executed",
          kind: "subscription_pool_sync",
          outcome: "failed",
          protocol_version: cmd.protocol_version,
          command_id: cmd.command_id,
          runner_id: cmd.runner_id,
          tenant_id: cmd.tenant_id,
          owner_actor_id: cmd.owner_actor_id,
          connection_epoch: cmd.connection_epoch,
          expires_at: cmd.expires_at,
          error: {
            code: "SUBSCRIPTION_POOL_SYNC_INVALID",
            message: "bad home_dir",
            retryable: false,
          },
        });
      },
    });

    await expect(
      gateway.syncSubscriptionPool({
        tenantId: target.tenantId,
        ownerActorId: "actor-other",
        computerId: target.computerId,
        profiles: [sampleProfileConfig],
      }),
    ).rejects.toBeInstanceOf(LocalComputerNotFoundError);

    await expect(
      gateway.syncSubscriptionPool({
        tenantId: target.tenantId,
        ownerActorId: target.ownerActorId,
        computerId: "computer-missing",
        profiles: [sampleProfileConfig],
      }),
    ).rejects.toBeInstanceOf(LocalComputerOfflineError);

    await expect(
      gateway.syncSubscriptionPool({
        tenantId: target.tenantId,
        ownerActorId: target.ownerActorId,
        computerId: target.computerId,
        profiles: [sampleProfileConfig],
      }),
    ).rejects.toMatchObject({
      name: "LocalSubscriptionPoolSyncError",
      code: "SUBSCRIPTION_POOL_SYNC_INVALID",
    });

    // Cross-owner forged outcome frame triggers a protocol violation.
    await expect(
      connection.receive({
        type: "executed",
        kind: "subscription_pool_sync",
        outcome: "succeeded",
        protocol_version: "2",
        command_id: "forged-cmd",
        runner_id: target.computerId,
        tenant_id: target.tenantId,
        owner_actor_id: "actor-spoofed",
        connection_epoch: 1,
        expires_at: "2026-12-04T22:00:00Z",
        profiles: [],
      }),
    ).rejects.toBeInstanceOf(RunnerGatewayProtocolError);
  });

  it("falls back cleanly during rolling upgrades for Daemons below 0.75.0", async () => {
    const fetchAuthoritativeConfig = vi.fn();
    const client: TeamHubSubscriptionPoolClient = {
      fetchAuthoritativeConfig,
      reportTelemetry: vi.fn(),
    };

    const { gateway, sent } = await connectComputer({
      daemonVersion: "0.74.0",
      subscriptionPoolClient: client,
    });

    const welcome = sent.find(
      (frame): frame is RunnerWelcome => frame.type === "runner.welcome",
    );
    expect(welcome?.service_features).not.toContain("subscription_pool_sync");
    expect(fetchAuthoritativeConfig).not.toHaveBeenCalled();

    await expect(
      gateway.syncSubscriptionPool({
        tenantId: target.tenantId,
        ownerActorId: target.ownerActorId,
        computerId: target.computerId,
        profiles: [sampleProfileConfig],
      }),
    ).rejects.toBeInstanceOf(LocalComputerCapabilityError);
    expect(sent.some(isSyncCommand)).toBe(false);
  });

  it("maps unsupported and offline errors on the HTTP sync endpoint", async () => {
    const app = new Hono();
    const syncSubscriptionPool = vi
      .fn()
      .mockRejectedValueOnce(
        new LocalComputerCapabilityError("Upgrade required"),
      )
      .mockRejectedValueOnce(new LocalComputerOfflineError())
      .mockRejectedValueOnce(
        new LocalSubscriptionPoolSyncError(
          "SUBSCRIPTION_POOL_SYNC_FORBIDDEN",
          "Forbidden",
          false,
        ),
      );
    const handlers = createLocalComputerRouteHandlers({
      localComputerManagement: {
        removeLocalComputer: vi.fn(),
        runLocalComputerMutation: vi.fn(),
        requireLocalPlacement: vi.fn(),
        syncSubscriptionPool,
      },
      pathId: (c, name) => c.req.param(name) ?? "",
      readJsonBody: async (c) => c.req.json(),
    });
    registerLocalComputerSubscriptionPoolRoutes(app, handlers);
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
        status as 400 | 403 | 409 | 500 | 503,
      );
    });

    const body = JSON.stringify({ profiles: [sampleProfileConfig] });
    const reqInit = {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    };
    const path =
      "/v1/tenants/t1/owners/o1/local-computers/c1/subscription-accounts:sync";

    const unsupported = await app.request(path, reqInit);
    expect(unsupported.status).toBe(409);
    const offline = await app.request(path, reqInit);
    expect(offline.status).toBe(503);
    const forbidden = await app.request(path, reqInit);
    expect(forbidden.status).toBe(403);
  });
});
