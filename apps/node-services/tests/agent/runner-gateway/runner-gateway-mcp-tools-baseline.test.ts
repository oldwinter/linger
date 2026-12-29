import type { AgentToDaemonEnvelope } from "@linger/wire-contracts/runner-gateway/types";
import { parseDaemonToAgentEnvelope } from "@linger/wire-contracts/runner-gateway/validator";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createLocalComputerRouteHandlers,
  LocalComputerHttpError,
  registerLocalComputerAiControlRoutes,
} from "../../../src/agent/executor/http/local-computer-http.js";
import {
  LocalAiControlError,
  LocalComputerCapabilityError,
  type LocalComputerManagement,
} from "../../../src/agent/runner-gateway/local-computer-management.js";
import type { RunnerGatewayConnection } from "../../../src/agent/runner-gateway/runner-gateway.js";
import {
  RunnerOperationState,
  type RunnerOperationTarget,
} from "../../../src/agent/runner-gateway/runner-operation.js";
import { filterOperationTargetForDaemon } from "../../../src/agent/runner-gateway/runner-operations.js";
import { createTestLocalComputerRegistry } from "../test-support/local-computer-registry.js";
import { createTestRunnerGateway } from "../test-support/runner-gateway.js";
import {
  CURRENT_RUNNER_CAPABILITIES,
  currentRunnerIdentity,
} from "../test-support/runner-capabilities.js";
import { runtimeDiagnostics } from "./runtime-diagnostics-fixture.js";

const connections: RunnerGatewayConnection[] = [];
afterEach(() => {
  for (const connection of connections.splice(0)) connection.disconnect();
});

const target = {
  computerId: "computer-mcp-baseline",
  tenantId: "tenant-1",
  ownerActorId: "actor-1",
} as const;

const connectComputer = async (daemonVersion: string) => {
  const computerRegistry = createTestLocalComputerRegistry();
  computerRegistry.enroll({ ...target });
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
      daemon_version: daemonVersion,
      ...currentRunnerIdentity(),
      capabilities: [...CURRENT_RUNNER_CAPABILITIES],
      runner_id: target.computerId,
      display_name: "Studio",
      connection_nonce: "nonce-mcp-baseline-1",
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
      }),
      close: vi.fn(),
    },
  );
  connections.push(connection);
  return { gateway, connection, sent };
};

const makeCodexResumeTargetWithMcp = (): RunnerOperationTarget => ({
  runnerId: target.computerId,
  tenantId: target.tenantId,
  ownerActorId: target.ownerActorId,
  agentId: "agent-1",
  workspaceGrantId: "grant-1",
  executionContextKey: "ctx-1",
  runtimeInstanceId: "rt-1",
  contextViewRef: {
    view_digest: "a".repeat(64),
  },
  request: {
    kind: "run.start",
    runtime: {
      type: "codex",
    },
    session_options: {
      thread_name: "Reviewer",
    },
    session: {
      threadId: "thread_existing_123",
    },
    input: { type: "text", text: "continue" },
    run_context: {
      execution_run_ref: "run-ref-1",
      source_inbox_ids: ["room:room-1"],
    },
    run_resources: {
      mcp_servers: [
        {
          name: "github",
          server_id: "mcp_gh_1",
          transport: "streamable_http",
          endpoint_fingerprint: `sha256:${"f".repeat(64)}`,
          relay_url: "http://127.0.0.1:4010/mcp/github",
          relay_token: "t".repeat(40),
          tool_names: ["list_issues"],
          expires_at: "2026-12-29T00:00:00.000Z",
        },
      ],
    },
  },
});

describe("Runner Gateway MCP tools baseline mixed-version compatibility", () => {
  it("advertises mcp_tools_baseline in runner.welcome service_features", async () => {
    const { sent } = await connectComputer("0.87.0");
    const welcome = sent.find((env) => env.type === "runner.welcome");
    expect(welcome).toBeDefined();
    if (welcome?.type === "runner.welcome") {
      expect(welcome.service_features).toContain("mcp_tools_baseline");
    }
  });

  it.each([
    "mcp_tools_baseline_list",
    "mcp_tools_baseline_approve",
    "mcp_tools_baseline_reject",
  ] as const)(
    "fails closed for %s on Daemons that have not positively advertised mcp_tools_baseline_supported",
    async (action) => {
      const { gateway, sent } = await connectComputer("0.87.0");
      await expect(
        gateway.localAiControl({
          ...target,
          action,
          payload: {},
        }),
      ).rejects.toThrow(LocalComputerCapabilityError);
      expect(
        sent.filter(
          (env) => env.type === "execute" && env.kind === "local_ai_control",
        ),
      ).toHaveLength(0);
    },
  );

  it("dispatches mcp_tools_baseline_list once Daemon advertises mcp_tools_baseline_supported and revokes on false", async () => {
    const { gateway, connection, sent } = await connectComputer("0.87.0");

    await connection.receive(
      parseDaemonToAgentEnvelope({
        type: "runner.runtime_diagnostics",
        protocol_version: "2",
        runner_id: target.computerId,
        sent_at: new Date().toISOString(),
        revision: 1,
        runtime_diagnostics: runtimeDiagnostics(),
        mcp_tools_baseline_supported: true,
      }),
    );

    const pending = gateway.localAiControl({
      ...target,
      action: "mcp_tools_baseline_list",
    });

    await vi.waitFor(() =>
      expect(
        sent.some(
          (env) =>
            env.type === "execute" &&
            env.kind === "local_ai_control" &&
            env.action === "mcp_tools_baseline_list",
        ),
      ).toBe(true),
    );
    const cmd = sent.find(
      (env) =>
        env.type === "execute" &&
        env.kind === "local_ai_control" &&
        env.action === "mcp_tools_baseline_list",
    );
    expect(cmd).toBeDefined();
    if (cmd?.type === "execute" && cmd.kind === "local_ai_control") {
      await connection.receive(
        parseDaemonToAgentEnvelope({
          type: "executed",
          kind: "local_ai_control",
          protocol_version: cmd.protocol_version,
          command_id: cmd.command_id,
          runner_id: cmd.runner_id,
          tenant_id: cmd.tenant_id,
          owner_actor_id: cmd.owner_actor_id,
          connection_epoch: cmd.connection_epoch,
          expires_at: cmd.expires_at,
          action: cmd.action,
          outcome: "succeeded",
          result: { fail_closed: false, approved: [], pending: [] },
        }),
      );
    }
    const result = await pending;
    expect(result.action).toBe("mcp_tools_baseline_list");

    // Heartbeat reporting false revokes capability cleanly.
    await connection.receive(
      parseDaemonToAgentEnvelope({
        type: "runner.heartbeat",
        protocol_version: "2",
        runner_id: target.computerId,
        sent_at: new Date().toISOString(),
        active_operation_ids: [],
        mcp_tools_baseline_supported: false,
      }),
    );
    await expect(
      gateway.localAiControl({
        ...target,
        action: "mcp_tools_baseline_list",
      }),
    ).rejects.toThrow(LocalComputerCapabilityError);
  });

  it("strips server_id, transport, and endpoint_fingerprint on BOTH prepare and operation.start for legacy Daemons resuming a Codex MCP thread", () => {
    const rawTarget = makeCodexResumeTargetWithMcp();

    // Legacy Daemon (supportsMcpToolsBaseline = false): all 3 new fields MUST
    // be omitted from both operation.start and operation.prepare!
    const legacyTarget = filterOperationTargetForDaemon(
      rawTarget,
      "0.87.0",
      0,
      false,
    );
    const legacyOp = new RunnerOperationState({
      target: legacyTarget,
      connectionEpoch: 1,
      runnerRevision: 1,
      createId: () => "id-legacy-1",
      send: async () => {},
      cancelTimeoutMs: 5_000,
      runtimeAssignment: {
        registrationId: "reg-1",
        assignmentRevision: 1,
      },
    });
    const legacyPrepare = legacyOp.prepareCommand();
    expect(legacyPrepare).toBeDefined();

    const legacyAllowedKeys = [
      "expires_at",
      "name",
      "relay_token",
      "relay_url",
      "tool_names",
    ];
    for (const descriptor of [
      legacyOp.start.request.run_resources.mcp_servers[0],
      legacyPrepare?.mcp_relays[0],
    ]) {
      expect(descriptor).toBeDefined();
      expect(Object.keys(descriptor!).sort()).toEqual(legacyAllowedKeys);
      expect("server_id" in descriptor!).toBe(false);
      expect("transport" in descriptor!).toBe(false);
      expect("endpoint_fingerprint" in descriptor!).toBe(false);
    }

    // Modern Daemon (supportsMcpToolsBaseline = true): all 3 identity fields preserved.
    const modernTarget = filterOperationTargetForDaemon(
      rawTarget,
      "0.87.0",
      0,
      true,
    );
    const modernOp = new RunnerOperationState({
      target: modernTarget,
      connectionEpoch: 1,
      runnerRevision: 1,
      createId: () => "id-modern-1",
      send: async () => {},
      cancelTimeoutMs: 5_000,
      runtimeAssignment: {
        registrationId: "reg-1",
        assignmentRevision: 1,
      },
    });
    const modernPrepare = modernOp.prepareCommand();
    expect(modernPrepare?.mcp_relays[0]?.server_id).toBe("mcp_gh_1");
    expect(modernPrepare?.mcp_relays[0]?.transport).toBe("streamable_http");
    expect(modernPrepare?.mcp_relays[0]?.endpoint_fingerprint).toBe(
      `sha256:${"f".repeat(64)}`,
    );
  });

  it("maps MCP_BASELINE_DIGEST_MISMATCH to HTTP 409 and storage failures to HTTP 503", async () => {
    const cases: readonly {
      readonly code: string;
      readonly wantStatus: number;
    }[] = [
      { code: "MCP_BASELINE_DIGEST_MISMATCH", wantStatus: 409 },
      { code: "MCP_BASELINE_STORE_CORRUPTED", wantStatus: 503 },
      { code: "BASELINE_PERSIST_FAILED", wantStatus: 503 },
      { code: "MCP_BASELINE_UNAVAILABLE", wantStatus: 503 },
    ];
    for (const tc of cases) {
      const handlers = createLocalComputerRouteHandlers({
        localComputerManagement: {
          localAiControl: async () => {
            throw new LocalAiControlError(tc.code, `${tc.code} failed`, false);
          },
        } as unknown as LocalComputerManagement,
        pathId: (context, name) => context.req.param(name) ?? "",
        readJsonBody: (context) => context.req.json(),
      });
      const app = new Hono();
      registerLocalComputerAiControlRoutes(app, handlers);
      app.onError((error, context) =>
        error instanceof LocalComputerHttpError
          ? context.json(
              {
                error: {
                  code: error.errorCode,
                  message: error.message,
                },
              },
              error.status,
            )
          : context.json({ error: { code: "internal" } }, 500),
      );

      const response = await app.request(
        "/v1/tenants/tenant-1/owners/actor-1/local-computers/computer-1/local-ai-control",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            action: "mcp_tools_baseline_approve",
            payload: {},
          }),
        },
      );
      expect(response.status).toBe(tc.wantStatus);
      const body = (await response.json()) as {
        error?: { code?: string };
      };
      expect(body.error?.code).toBe(tc.code);
    }
  });
});
