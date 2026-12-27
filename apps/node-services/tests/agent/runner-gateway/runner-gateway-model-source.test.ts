import type {
  AgentToDaemonEnvelope,
  CapabilityModelSource,
} from "@linger/wire-contracts/runner-gateway/types";
import { afterEach, describe, expect, it, vi } from "vitest";

import { LocalComputerCapabilityError } from "../../../src/agent/runner-gateway/local-computer-management.js";
import { type RunnerGatewayConnection } from "../../../src/agent/runner-gateway/runner-gateway.js";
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

const connect = async (daemonVersion: string) => {
  const gateway = createTestRunnerGateway({ heartbeatIntervalMs: 60_000 });
  const sent: AgentToDaemonEnvelope[] = [];
  const connection = await gateway.acceptConnection(
    {
      runnerId: "computer-local",
      credentialGeneration: 0,
      tenantOwners: [{ tenantId: "tenant-1", ownerActorId: "actor-1" }],
    },
    {
      type: "runner.hello",
      platform: "darwin",
      protocol_version: "2",
      daemon_version: daemonVersion,
      ...currentRunnerIdentity(),
      capabilities: [...CURRENT_RUNNER_CAPABILITIES],
      runner_id: "computer-local",
      display_name: "Alice's Mac",
      connection_nonce: "nonce-1",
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

const isModelSourceCommand = (
  frame: AgentToDaemonEnvelope,
): frame is CapabilityModelSource =>
  frame.type === "execute" && frame.kind === "model_source";

const target = {
  computerId: "computer-local",
  tenantId: "tenant-1",
  ownerActorId: "actor-1",
} as const;

describe("Runner Gateway model source", () => {
  it.each(["0.87.0", "0.54.0"])(
    "sends the command to Computer %s",
    async (version) => {
      const { gateway, connection, sent } = await connect(version);
      const reading = gateway.modelSource({ ...target, action: "status" });
      await vi.waitFor(() =>
        expect(sent.some(isModelSourceCommand)).toBe(true),
      );
      const request = sent.find(isModelSourceCommand);
      if (!request) throw new Error("Missing model source command");
      await connection.receive({
        type: "executed",
        kind: "model_source",
        outcome: "succeeded",
        protocol_version: request.protocol_version,
        command_id: request.command_id,
        runner_id: request.runner_id,
        tenant_id: request.tenant_id,
        owner_actor_id: request.owner_actor_id,
        connection_epoch: request.connection_epoch,
        expires_at: request.expires_at,
        action: "status",
      });
      await expect(reading).resolves.toEqual({});
    },
  );

  // An older Computer closes the connection on a command it cannot decode.
  it("refuses an older Computer before sending", async () => {
    const { gateway, sent } = await connect("0.53.0");
    await expect(
      gateway.modelSource({ ...target, action: "status" }),
    ).rejects.toBeInstanceOf(LocalComputerCapabilityError);
    expect(sent.some(isModelSourceCommand)).toBe(false);
  });

  // A Computer before 0.56.0 closes the connection on a BYOK path, endpoint
  // or protocol, so it gets only commands without a BYOK input.
  it("refuses a BYOK input to a Computer that predates BYOK paths", async () => {
    const { gateway, sent } = await connect("0.55.0");
    await expect(
      gateway.modelSource({
        ...target,
        action: "models",
        byok: {
          base_url: "https://open.bigmodel.cn",
          path: "/api/paas/v4",
          endpoint: "/chat/completions",
          protocol: "openai-chat",
        },
      }),
    ).rejects.toBeInstanceOf(LocalComputerCapabilityError);
    expect(sent.some(isModelSourceCommand)).toBe(false);
  });

  it.each(["0.81.0", "0.82.0", "0.83.0", "dev"])(
    "negotiates independent endpoints with Computer %s",
    async (version) => {
      const { gateway, sent, connection } = await connect(version);
      const welcome = sent.find((frame) => frame.type === "runner.welcome");
      const features =
        welcome && "service_features" in welcome
          ? welcome.service_features
          : [];
      const input = {
        base_url: "https://studio.example.org",
        path: "/v1",
        endpoint: "/chat/completions",
        protocol: "openai-chat",
        model_id: "qwen",
      } as const;
      const pending = gateway.modelSource({
        ...target,
        action: "apply",
        mode: "local",
        runtime: "pi",
        selfHosted: input,
        kitAudio: false,
      });
      if (version === "0.81.0" || version === "0.82.0") {
        expect(features).not.toContain("self_hosted_models");
        await expect(pending).rejects.toBeInstanceOf(
          LocalComputerCapabilityError,
        );
        expect(sent.some(isModelSourceCommand)).toBe(false);
        return;
      }
      expect(features).toContain("self_hosted_models");
      await vi.waitFor(() =>
        expect(sent.some(isModelSourceCommand)).toBe(true),
      );
      const request = sent.find(isModelSourceCommand);
      if (!request) throw new Error("Missing model source command");
      expect(request.self_hosted).toEqual(input);
      expect(request.kit_audio).toBe(false);
      expect(request.byok).toBeUndefined();
      await connection.receive({
        type: "executed",
        kind: "model_source",
        outcome: "succeeded",
        protocol_version: request.protocol_version,
        command_id: request.command_id,
        runner_id: request.runner_id,
        tenant_id: request.tenant_id,
        owner_actor_id: request.owner_actor_id,
        connection_epoch: request.connection_epoch,
        expires_at: request.expires_at,
        action: "apply",
      });
      await expect(pending).resolves.toEqual({});
    },
  );

  it("negotiates removing a saved endpoint without sending any credentials", async () => {
    for (const version of ["0.82.0", "0.83.0"]) {
      const { gateway, sent, connection } = await connect(version);
      const pending = gateway.modelSource({
        ...target,
        action: "apply",
        mode: "byok",
        forgetSelfHosted: true,
      });
      if (version === "0.82.0") {
        await expect(pending).rejects.toBeInstanceOf(
          LocalComputerCapabilityError,
        );
        expect(sent.some(isModelSourceCommand)).toBe(false);
        continue;
      }
      await vi.waitFor(() =>
        expect(sent.some(isModelSourceCommand)).toBe(true),
      );
      const request = sent.find(isModelSourceCommand);
      if (!request) throw new Error("Missing removal command");
      expect(request.forget_self_hosted).toBe(true);
      expect(request.byok).toBeUndefined();
      expect(request.self_hosted).toBeUndefined();
      await connection.receive({
        type: "executed",
        kind: "model_source",
        outcome: "succeeded",
        protocol_version: request.protocol_version,
        command_id: request.command_id,
        runner_id: request.runner_id,
        tenant_id: request.tenant_id,
        owner_actor_id: request.owner_actor_id,
        connection_epoch: request.connection_epoch,
        expires_at: request.expires_at,
        action: "apply",
      });
      await expect(pending).resolves.toEqual({});
    }
  });

  it("advertises byok_concurrency in runner.welcome and gates byok.concurrency at 0.77.0", async () => {
    const legacy = await connect("0.76.0");
    const legacyWelcome = legacy.sent.find(
      (frame) => frame.type === "runner.welcome",
    );
    expect(
      legacyWelcome && "service_features" in legacyWelcome
        ? legacyWelcome.service_features
        : [],
    ).toContain("byok_concurrency");

    await expect(
      legacy.gateway.modelSource({
        ...target,
        action: "apply",
        mode: "byok",
        runtime: "pi",
        byok: {
          base_url: "http://127.0.0.1:8080",
          path: "/v1",
          endpoint: "/chat/completions",
          protocol: "openai-chat",
          model_id: "demo",
          concurrency: 4,
        },
      }),
    ).rejects.toBeInstanceOf(LocalComputerCapabilityError);
    expect(legacy.sent.some(isModelSourceCommand)).toBe(false);

    for (const version of ["0.77.0", "0.87.0"]) {
      const current = await connect(version);
      const pending = current.gateway.modelSource({
        ...target,
        action: "apply",
        mode: "byok",
        runtime: "pi",
        byok: {
          base_url: "http://127.0.0.1:8080",
          path: "/v1",
          endpoint: "/chat/completions",
          protocol: "openai-chat",
          model_id: "demo",
          concurrency: 4,
        },
      });
      await vi.waitFor(() =>
        expect(current.sent.some(isModelSourceCommand)).toBe(true),
      );
      const request = current.sent.find(isModelSourceCommand);
      if (!request) throw new Error("Missing model source command");
      expect(request.byok?.concurrency).toBe(4);
      await current.connection.receive({
        type: "executed",
        kind: "model_source",
        outcome: "succeeded",
        protocol_version: request.protocol_version,
        command_id: request.command_id,
        runner_id: request.runner_id,
        tenant_id: request.tenant_id,
        owner_actor_id: request.owner_actor_id,
        connection_epoch: request.connection_epoch,
        expires_at: request.expires_at,
        action: "apply",
      });
      await expect(pending).resolves.toEqual({});
    }
  });

  it("advertises antigravity_model_source in runner.welcome and gates runtime antigravity at 0.79.0", async () => {
    const legacy = await connect("0.78.0");
    const legacyWelcome = legacy.sent.find(
      (frame) => frame.type === "runner.welcome",
    );
    expect(
      legacyWelcome && "service_features" in legacyWelcome
        ? legacyWelcome.service_features
        : [],
    ).toContain("antigravity_model_source");

    await expect(
      legacy.gateway.modelSource({
        ...target,
        action: "apply",
        mode: "subscription",
        runtime: "antigravity",
      }),
    ).rejects.toBeInstanceOf(LocalComputerCapabilityError);
    expect(legacy.sent.some(isModelSourceCommand)).toBe(false);

    for (const version of ["0.79.0", "0.87.0"]) {
      const current = await connect(version);
      const pending = current.gateway.modelSource({
        ...target,
        action: "apply",
        mode: "subscription",
        runtime: "antigravity",
      });
      await vi.waitFor(() =>
        expect(current.sent.some(isModelSourceCommand)).toBe(true),
      );
      const request = current.sent.find(isModelSourceCommand);
      if (!request) throw new Error("Missing model source command");
      expect(request.runtime).toBe("antigravity");
      await current.connection.receive({
        type: "executed",
        kind: "model_source",
        outcome: "succeeded",
        protocol_version: request.protocol_version,
        command_id: request.command_id,
        runner_id: request.runner_id,
        tenant_id: request.tenant_id,
        owner_actor_id: request.owner_actor_id,
        connection_epoch: request.connection_epoch,
        expires_at: request.expires_at,
        action: "apply",
        status: {
          mode: "subscription",
          runtime: "antigravity",
          runtime_model: "",
          byok: { configured: false, key_saved: false },
        },
      });
      await expect(pending).resolves.toMatchObject({
        status: { mode: "subscription", runtime: "antigravity" },
      });
    }
  });

  it("negotiates byok.display_name by explicit capability flag (supports 0.82.0 + capability, rejects legacy without silent downgrade)", async () => {
    // 1. Legacy 0.82.0 Daemon (no byok_display_name capability reported):
    //    - Setting a non-empty display_name MUST be rejected with
    //      LocalComputerCapabilityError before sending (never silently stripped
    //      into a full upstream probe that wipes manual concurrency).
    //    - Normal BYOK requests without display_name continue working and
    //      report byok_display_name_supported: false.
    const legacy = await connect("0.82.0");
    await expect(
      legacy.gateway.modelSource({
        ...target,
        action: "apply",
        mode: "byok",
        runtime: "pi",
        byok: {
          base_url: "https://api.example.com",
          path: "/v1",
          endpoint: "/chat/completions",
          protocol: "openai-chat",
          model_id: "vendor/long-model-id",
          display_name: "Friendly Alias",
          reuse_saved_key: true,
        },
      }),
    ).rejects.toBeInstanceOf(LocalComputerCapabilityError);
    expect(legacy.sent.some(isModelSourceCommand)).toBe(false);

    const legacyNormal = legacy.gateway.modelSource({
      ...target,
      action: "apply",
      mode: "byok",
      runtime: "pi",
      byok: {
        base_url: "https://api.example.com",
        path: "/v1",
        endpoint: "/chat/completions",
        protocol: "openai-chat",
        model_id: "vendor/long-model-id",
        reuse_saved_key: true,
      },
    });
    await vi.waitFor(() =>
      expect(legacy.sent.some(isModelSourceCommand)).toBe(true),
    );
    const legacyReq = legacy.sent.find(isModelSourceCommand);
    if (!legacyReq) throw new Error("Missing legacy model source command");
    expect(legacyReq.byok).not.toHaveProperty("display_name");
    await legacy.connection.receive({
      type: "executed",
      kind: "model_source",
      outcome: "succeeded",
      protocol_version: legacyReq.protocol_version,
      command_id: legacyReq.command_id,
      runner_id: legacyReq.runner_id,
      tenant_id: legacyReq.tenant_id,
      owner_actor_id: legacyReq.owner_actor_id,
      connection_epoch: legacyReq.connection_epoch,
      expires_at: legacyReq.expires_at,
      action: "apply",
      status: {
        mode: "byok",
        runtime: "pi",
        runtime_model: "localmodels-byok/vendor/long-model-id",
        byok: {
          configured: true,
          key_saved: true,
          model_id: "vendor/long-model-id",
          // Even if an unadvertised status response includes a display_name
          // field, capability negotiation MUST stay strictly fail-closed until
          // runner.runtime_diagnostics explicitly sets byok_display_name: true.
          display_name: "",
        },
      },
    });
    await expect(legacyNormal).resolves.toMatchObject({
      status: { byok_display_name_supported: false, mode: "byok" },
    });
    // Still fails closed on BOTH non-empty set AND explicit empty-string clear!
    for (const attemptedAlias of ["Still Blocked Alias", ""]) {
      await expect(
        legacy.gateway.modelSource({
          ...target,
          action: "apply",
          mode: "byok",
          runtime: "pi",
          byok: {
            base_url: "https://api.example.com",
            path: "/v1",
            endpoint: "/chat/completions",
            protocol: "openai-chat",
            model_id: "vendor/long-model-id",
            display_name: attemptedAlias,
            reuse_saved_key: true,
          },
        }),
      ).rejects.toBeInstanceOf(LocalComputerCapabilityError);
    }

    // 2. Current 0.82.0 (and dev) Daemon that advertises byok_display_name: true
    //    post-welcome on runner.runtime_diagnostics forwards both non-empty set
    //    AND explicit empty-string clear intact, reports byok_display_name_supported: true,
    //    and immediately blocks both set and clear if capability drops true -> false!
    for (const version of ["0.82.0", "0.87.0"]) {
      const current = await connect(version);
      await current.connection.receive({
        type: "runner.runtime_diagnostics",
        protocol_version: "2",
        runner_id: "computer-local",
        sent_at: new Date().toISOString(),
        revision: 1,
        runtime_diagnostics: runtimeDiagnostics(),
        byok_display_name: true,
      });

      const pending = current.gateway.modelSource({
        ...target,
        action: "apply",
        mode: "byok",
        runtime: "pi",
        byok: {
          base_url: "https://api.example.com",
          path: "/v1",
          endpoint: "/chat/completions",
          protocol: "openai-chat",
          model_id: "vendor/long-model-id",
          display_name: "Friendly Alias",
          reuse_saved_key: true,
        },
      });
      await vi.waitFor(() =>
        expect(current.sent.some(isModelSourceCommand)).toBe(true),
      );
      const req = current.sent.find(isModelSourceCommand);
      if (!req) throw new Error("Missing current model source command");
      expect(req.byok?.display_name).toBe("Friendly Alias");
      expect(req.byok?.model_id).toBe("vendor/long-model-id");
      await current.connection.receive({
        type: "executed",
        kind: "model_source",
        outcome: "succeeded",
        protocol_version: req.protocol_version,
        command_id: req.command_id,
        runner_id: req.runner_id,
        tenant_id: req.tenant_id,
        owner_actor_id: req.owner_actor_id,
        connection_epoch: req.connection_epoch,
        expires_at: req.expires_at,
        action: "apply",
        status: {
          mode: "byok",
          runtime: "pi",
          runtime_model: "localmodels-byok/vendor/long-model-id",
          byok: {
            configured: true,
            key_saved: true,
            model_id: "vendor/long-model-id",
            display_name: "Friendly Alias",
          },
        },
      });
      await expect(pending).resolves.toMatchObject({
        status: {
          byok: { display_name: "Friendly Alias" },
          byok_display_name_supported: true,
        },
      });

      // Explicit clear ("") forwards display_name: "" when capability is true.
      const clearPending = current.gateway.modelSource({
        ...target,
        action: "apply",
        mode: "byok",
        runtime: "pi",
        byok: {
          base_url: "https://api.example.com",
          path: "/v1",
          endpoint: "/chat/completions",
          protocol: "openai-chat",
          model_id: "vendor/long-model-id",
          display_name: "",
          reuse_saved_key: true,
        },
      });
      await vi.waitFor(() =>
        expect(current.sent.filter(isModelSourceCommand)).toHaveLength(2),
      );
      const clearReq = current.sent.filter(isModelSourceCommand)[1]!;
      expect(clearReq.byok?.display_name).toBe("");
      await current.connection.receive({
        type: "executed",
        kind: "model_source",
        outcome: "succeeded",
        protocol_version: clearReq.protocol_version,
        command_id: clearReq.command_id,
        runner_id: clearReq.runner_id,
        tenant_id: clearReq.tenant_id,
        owner_actor_id: clearReq.owner_actor_id,
        connection_epoch: clearReq.connection_epoch,
        expires_at: clearReq.expires_at,
        action: "apply",
        status: {
          mode: "byok",
          runtime: "pi",
          runtime_model: "localmodels-byok/vendor/long-model-id",
          byok: {
            configured: true,
            key_saved: true,
            model_id: "vendor/long-model-id",
          },
        },
      });
      await expect(clearPending).resolves.toMatchObject({
        status: { byok_display_name_supported: true },
      });

      // Capability drops true -> false: BOTH set and clear MUST immediately throw
      // LocalComputerCapabilityError without sending a degraded apply frame!
      await current.connection.receive({
        type: "runner.runtime_diagnostics",
        protocol_version: "2",
        runner_id: "computer-local",
        sent_at: new Date().toISOString(),
        revision: 2,
        runtime_diagnostics: runtimeDiagnostics(),
        byok_display_name: false,
      });
      const sentBeforeDrop = current.sent.filter(isModelSourceCommand).length;
      for (const attemptedAlias of ["After Drop", ""]) {
        await expect(
          current.gateway.modelSource({
            ...target,
            action: "apply",
            mode: "byok",
            runtime: "pi",
            byok: {
              base_url: "https://api.example.com",
              path: "/v1",
              endpoint: "/chat/completions",
              protocol: "openai-chat",
              model_id: "vendor/long-model-id",
              display_name: attemptedAlias,
              reuse_saved_key: true,
            },
          }),
        ).rejects.toBeInstanceOf(LocalComputerCapabilityError);
      }
      expect(current.sent.filter(isModelSourceCommand)).toHaveLength(
        sentBeforeDrop,
      );
    }
  });
});
