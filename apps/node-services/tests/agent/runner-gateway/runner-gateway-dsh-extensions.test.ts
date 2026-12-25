import type { AgentToDaemonEnvelope } from "@linger/wire-contracts/runner-gateway/types";
import { parseDaemonToAgentEnvelope } from "@linger/wire-contracts/runner-gateway/validator";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalComputerCapabilityError } from "../../../src/agent/runner-gateway/local-computer-management.js";
import type { RunnerGatewayConnection } from "../../../src/agent/runner-gateway/runner-gateway.js";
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
  computerId: "computer-dsh-ext",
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
      connection_nonce: "nonce-dsh-ext-1",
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

describe("Runner Gateway DeepSeek Harness extensions forward compatibility", () => {
  it("advertises dsh_extensions in runner.welcome service_features", async () => {
    const { sent } = await connectComputer("0.86.0");
    const welcome = sent.find((env) => env.type === "runner.welcome");
    expect(welcome).toBeDefined();
    if (welcome?.type === "runner.welcome") {
      expect(welcome.service_features).toContain("dsh_extensions");
    }
  });

  it.each([
    "dsh_extensions_list",
    "dsh_extensions_set_enabled",
    "dsh_extensions_install",
    "dsh_extensions_uninstall",
    "dsh_extensions_probe",
    "dsh_extensions_refresh_market",
  ] as const)(
    "fails closed for %s on same-version 0.86.0 Daemons that have not positively advertised dsh_extensions_supported",
    async (action) => {
      const { gateway, sent } = await connectComputer("0.86.0");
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

  it("dispatches dsh_extensions_list once a Daemon positively advertises dsh_extensions_supported via runtime_diagnostics and revokes on false", async () => {
    const { gateway, connection, sent } = await connectComputer("0.86.0");

    // Advertise positive capability post-welcome via runner.runtime_diagnostics.
    await connection.receive(
      parseDaemonToAgentEnvelope({
        type: "runner.runtime_diagnostics",
        protocol_version: "2",
        runner_id: target.computerId,
        sent_at: new Date().toISOString(),
        revision: 1,
        runtime_diagnostics: runtimeDiagnostics(),
        dsh_extensions_supported: true,
      }),
    );

    const pending = gateway.localAiControl({
      ...target,
      action: "dsh_extensions_list",
    });

    await vi.waitFor(() =>
      expect(
        sent.some(
          (env) =>
            env.type === "execute" &&
            env.kind === "local_ai_control" &&
            env.action === "dsh_extensions_list",
        ),
      ).toBe(true),
    );
    const cmd = sent.find(
      (env) => env.type === "execute" && env.kind === "local_ai_control",
    );
    if (!cmd || cmd.type !== "execute" || cmd.kind !== "local_ai_control") {
      throw new Error("expected local_ai_control command");
    }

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
        result: {
          dsh_installed: true,
          extensions: [],
          mcp_servers: [],
          skills: [],
        },
      }),
    );

    await expect(pending).resolves.toEqual({
      action: "dsh_extensions_list",
      result: {
        dsh_installed: true,
        extensions: [],
        mcp_servers: [],
        skills: [],
      },
    });

    // Explicit false revokes capability cleanly.
    await connection.receive(
      parseDaemonToAgentEnvelope({
        type: "runner.heartbeat",
        protocol_version: "2",
        runner_id: target.computerId,
        sent_at: new Date().toISOString(),
        active_operation_ids: [],
        dsh_extensions_supported: false,
      }),
    );
    await expect(
      gateway.localAiControl({
        ...target,
        action: "dsh_extensions_list",
      }),
    ).rejects.toThrow(LocalComputerCapabilityError);
  });

  it("also enables dsh_extensions capability when positively advertised via runner.heartbeat", async () => {
    const { gateway, connection, sent } = await connectComputer("0.86.0");

    await connection.receive(
      parseDaemonToAgentEnvelope({
        type: "runner.heartbeat",
        protocol_version: "2",
        runner_id: target.computerId,
        sent_at: new Date().toISOString(),
        active_operation_ids: [],
        dsh_extensions_supported: true,
      }),
    );

    const pending = gateway.localAiControl({
      ...target,
      action: "dsh_extensions_probe",
      payload: {},
    });
    await vi.waitFor(() =>
      expect(
        sent.some(
          (env) =>
            env.type === "execute" &&
            env.kind === "local_ai_control" &&
            env.action === "dsh_extensions_probe",
        ),
      ).toBe(true),
    );
    const cmd = sent.find(
      (env) => env.type === "execute" && env.kind === "local_ai_control",
    );
    if (!cmd || cmd.type !== "execute" || cmd.kind !== "local_ai_control") {
      throw new Error("expected local_ai_control command");
    }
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
        result: { passed: true },
      }),
    );
    await expect(pending).resolves.toEqual({
      action: "dsh_extensions_probe",
      result: { passed: true },
    });
  });
});

describe("Runner Gateway CLI tool negotiation", () => {
  it.each([
    "cli_tools_status",
    "cli_tools_start_job",
    "cli_tools_get_job",
    "cli_tools_cancel_job",
  ] as const)("requires an explicit advertisement for %s", async (action) => {
    const { gateway, connection, sent } = await connectComputer("0.86.0");
    expect(
      sent.find((env) => env.type === "runner.welcome")?.service_features,
    ).toContain("cli_tools");
    const invoke = () => gateway.localAiControl({ ...target, action });
    await expect(invoke()).rejects.toMatchObject({
      code: "CLI_TOOLS_UNSUPPORTED_DAEMON",
    });
    expect(sent.some((env) => env.type === "execute")).toBe(false);
    const advertise = (supported: boolean) =>
      connection.receive(
        parseDaemonToAgentEnvelope({
          type: "runner.runtime_diagnostics",
          protocol_version: "2",
          runner_id: target.computerId,
          sent_at: new Date().toISOString(),
          revision: supported ? 1 : 2,
          runtime_diagnostics: runtimeDiagnostics(),
          cli_tools_supported: supported,
        }),
      );
    await advertise(true);
    const pending = invoke();
    await vi.waitFor(() =>
      expect(sent.some((env) => env.type === "execute")).toBe(true),
    );
    const cmd = sent.find(
      (env) => env.type === "execute" && env.kind === "local_ai_control",
    );
    if (cmd?.type !== "execute" || cmd.kind !== "local_ai_control")
      throw new Error("missing command");
    expect(cmd.action).toBe(action);
    await connection.receive(
      parseDaemonToAgentEnvelope({
        ...cmd,
        type: "executed",
        outcome: "succeeded",
        result: { ok: true },
      }),
    );
    await expect(pending).resolves.toEqual({ action, result: { ok: true } });
    await advertise(false);
    await expect(invoke()).rejects.toMatchObject({
      code: "CLI_TOOLS_UNSUPPORTED_DAEMON",
    });
  });
});
