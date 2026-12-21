import type {
  AgentToDaemonEnvelope,
  ModelInvoke,
  OperationStart,
} from "@linger/wire-contracts/runner-gateway/types";
import { describe, expect, it, vi } from "vitest";
import {
  admissionLimit,
  FAST_BACKGROUND_PRIORITY,
  isFastBackgroundCall,
  isOfflineBatchModelCall,
  modelCallPolicies,
} from "../../../src/model-tasks.js";
import { ModelQueue } from "../../../src/agent/runner-gateway/model-queue.js";
import { runtimeRegistrationId } from "../../../src/agent/runner-gateway/local-computer-registry.js";
import { createRuntimeModelCall } from "../../../src/runtime-model-call.js";
import { runtimeModelGateway } from "../../../src/agent/runner-gateway/runtime-model-gateway.js";
import { createTestLocalComputerRegistry } from "../test-support/local-computer-registry.js";
import {
  CURRENT_RUNNER_CAPABILITIES,
  currentRunnerIdentity,
} from "../test-support/runner-capabilities.js";
import { createTestRunnerGateway } from "../test-support/runner-gateway.js";
import {
  acceptReadyConnection,
  defaultAgentPlacement,
  hello,
  RecordingPeer,
} from "./runner-gateway-fixtures.js";
import { runtimeDiagnostics } from "./runtime-diagnostics-fixture.js";

describe("Background local runtime control (dual-lane queue, sampling passthrough, heterogeneous look_around)", () => {
  it("gives triage a fast lane ahead of offline batch tasks and lets it use the last slot on 2-slot endpoints", async () => {
    expect(modelCallPolicies.triage.priority).toBe(FAST_BACKGROUND_PRIORITY);
    expect(modelCallPolicies.triage.priority).toBeLessThan(
      modelCallPolicies.agent_memory.priority,
    );
    expect(isFastBackgroundCall("triage")).toBe(true);
    expect(isOfflineBatchModelCall("agent_memory")).toBe(true);
    expect(isOfflineBatchModelCall("triage")).toBe(false);
    expect(admissionLimit(2, FAST_BACKGROUND_PRIORITY, "triage", true)).toBe(2);
    expect(admissionLimit(2, 30, "agent_memory", true)).toBe(1);

    const queue = new ModelQueue(() => ({
      initial: 2,
      max: 2,
      pinned: true,
    }));
    const endpoint = {
      computerId: "comp-1",
      runtimeType: "pi" as const,
      model: "localmodels-lib-spark/Spark-X2.6-4B-Q4_K_M",
    };
    const signal = new AbortController().signal;

    // Batch lane takes slot 1 (softLimit=1); second batch queues, while fast triage takes slot 2 immediately.
    const batch1 = await queue.acquire(
      endpoint,
      {
        priority: modelCallPolicies.agent_memory.priority,
        kind: "agent_memory",
        key: "agent_memory:1",
      },
      signal,
    );

    let batch2Admitted = false;
    const batch2Promise = queue
      .acquire(
        endpoint,
        {
          priority: modelCallPolicies.agent_memory.priority,
          kind: "agent_memory",
          key: "agent_memory:2",
        },
        signal,
      )
      .then((lease) => {
        batch2Admitted = true;
        return lease;
      });

    const triageLease = await queue.acquire(
      endpoint,
      {
        priority: modelCallPolicies.triage.priority,
        kind: "triage",
        key: "triage:urgent",
      },
      signal,
    );
    expect(batch2Admitted).toBe(false);

    triageLease.release({ outcome: "completed" });
    batch1.release({ outcome: "completed" });
    const batch2 = await batch2Promise;
    expect(batch2Admitted).toBe(true);
    batch2.release({ outcome: "completed" });
  });

  it("gates temperature and max_tokens on daemon version >= 0.86.0 and applies model-family defaults for local Pi calls", async () => {
    const gateway = createTestRunnerGateway();
    const peer = new RecordingPeer();
    const diags = runtimeDiagnostics({
      ready: ["pi"],
      link: "api",
    }).map((diag) =>
      diag.type === "pi"
        ? {
            ...diag,
            models: [
              {
                id: "localmodels-lib-spark-x2-6-4b-q4km-q4-k-m/Spark-X2.6-4B-Q4_K_M",
                label: "Spark-X2.6 4B (Q4_K_M)",
                allowed_reasoning_effort: ["none", "low", "medium", "high"],
                is_default: true,
                link: "api" as const,
              },
            ],
          }
        : diag,
    ) as ReturnType<typeof runtimeDiagnostics>;

    const connection = await acceptReadyConnection(
      gateway,
      peer,
      {
        ...hello(),
        daemon_version: "0.86.0",
        runtimes: ["pi"],
        runtime_diagnostics: diags,
      },
      defaultAgentPlacement({
        agentId: "agent-another-me",
        runtime: { type: "pi" },
      }),
    );

    const modelCall = createRuntimeModelCall({
      gateway: runtimeModelGateway(gateway),
      placements: async () => [
        {
          tenantId: "tenant-acme",
          ownerActorId: "actor-alice",
          agentId: "agent-another-me",
          agentActorId: "actor-another-me",
          computerId: "runner-local",
          runtimeType: "pi",
          model:
            "localmodels-lib-spark-x2-6-4b-q4km-q4-k-m/Spark-X2.6-4B-Q4_K_M",
          workloadOverrides: {
            triage: {
              computerId: "runner-local",
              runtimeType: "pi",
              model:
                "localmodels-lib-spark-x2-6-4b-q4km-q4-k-m/Spark-X2.6-4B-Q4_K_M",
              reasoningEffort: "none",
            },
            memory: {
              computerId: "runner-local",
              runtimeType: "pi",
              model:
                "localmodels-lib-spark-x2-6-4b-q4km-q4-k-m/Spark-X2.6-4B-Q4_K_M",
              reasoningEffort: "low",
              temperature: 0.35,
            },
          },
        },
      ],
    });

    const sentInvokes = (): ModelInvoke[] =>
      peer.sent.filter(
        (frame): frame is ModelInvoke =>
          frame.type === "execute" && frame.kind === "model_invoke",
      );

    try {
      const p1 = modelCall.text({
        kind: "triage",
        key: "triage:sampling",
        owner: { tenantId: "tenant-acme", ownerActorId: "actor-alice" },
        input: "Check event",
      });
      await vi.waitFor(() => expect(sentInvokes()).toHaveLength(1));
      const cmd1 = sentInvokes()[0]!;
      expect(cmd1.reasoning_effort).toBe("none");
      expect(cmd1.temperature).toBe(0.2);
      expect(cmd1.max_tokens).toBe(512);
      await connection.receive({
        type: "executed",
        kind: "model_invoke",
        command_id: cmd1.command_id,
        runner_id: "runner-local",
        invoke_id: cmd1.invoke_id,
        outcome: "completed",
        text: "ignore",
        model: cmd1.model,
        duration_ms: 10,
      });
      await p1;

      const p2 = modelCall.text({
        kind: "memory",
        key: "memory:custom-temp",
        owner: { tenantId: "tenant-acme", ownerActorId: "actor-alice" },
        input: "Summarize",
      });
      await vi.waitFor(() => expect(sentInvokes()).toHaveLength(2));
      const cmd2 = sentInvokes()[1]!;
      expect(cmd2.reasoning_effort).toBe("low");
      expect(cmd2.temperature).toBe(0.35);
      expect(cmd2.max_tokens).toBe(3072);
      await connection.receive({
        type: "executed",
        kind: "model_invoke",
        command_id: cmd2.command_id,
        runner_id: "runner-local",
        invoke_id: cmd2.invoke_id,
        outcome: "completed",
        text: "summary",
        model: cmd2.model,
        duration_ms: 12,
      });
      await p2;
    } finally {
      modelCall.close();
      connection.disconnect();
    }
  });

  it("dispatches heterogeneous Look Around sweep (antigravity -> pi) using override runtime registration while keeping read_only_sweep", async () => {
    const computerId = "computer-hetero-look";
    const tenantId = "tenant-acme";
    const ownerActorId = "actor-alice";
    const agentId = "agent-another-me";
    const workspaceGrantId = "grant-workspace";

    const computerRegistry = createTestLocalComputerRegistry();
    computerRegistry.enroll({ computerId, tenantId, ownerActorId });
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 60_000,
      computerRegistry,
    });

    const diags = runtimeDiagnostics({
      ready: ["antigravity", "pi"],
      link: "api",
    }).map((diag) =>
      diag.type === "pi"
        ? {
            ...diag,
            models: [
              {
                id: "localmodels-lib-spark-x2-6-4b-q4km-q4-k-m/Spark-X2.6-4B-Q4_K_M",
                label: "Spark-X2.6 4B (Q4_K_M)",
                allowed_reasoning_effort: ["none", "low", "medium", "high"],
                is_default: true,
                link: "api" as const,
              },
            ],
          }
        : diag.type === "antigravity"
          ? {
              ...diag,
              models: [
                {
                  id: "gemini-4-neon",
                  label: "Gemini 4 Neon",
                  allowed_reasoning_effort: ["low", "medium", "high"],
                  is_default: true,
                  link: "subscription" as const,
                },
              ],
            }
          : diag,
    ) as ReturnType<typeof runtimeDiagnostics>;

    const sent: AgentToDaemonEnvelope[] = [];
    const connection = await gateway.acceptConnection(
      {
        runnerId: computerId,
        credentialGeneration: 0,
        tenantOwners: [{ tenantId, ownerActorId }],
      },
      {
        type: "runner.hello",
        platform: "darwin",
        protocol_version: "2",
        daemon_version: "dev",
        ...currentRunnerIdentity(),
        capabilities: [...CURRENT_RUNNER_CAPABILITIES],
        runner_id: computerId,
        display_name: "Look Around Mac",
        connection_nonce: "nonce-hetero-1",
        sent_at: new Date().toISOString(),
        runtimes: ["antigravity", "pi"],
        runtime_diagnostics: diags,
        workspace_grants: [
          {
            grant_id: workspaceGrantId,
            tenant_id: tenantId,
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
          } else if (envelope.type === "operation.start") {
            queueMicrotask(() => {
              void (async () => {
                await connection.receive({
                  type: "operation.accepted",
                  protocol_version: envelope.protocol_version,
                  host_access: envelope.host_access,
                  tenant_id: envelope.tenant_id,
                  registration_id: envelope.registration_id,
                  assignment_revision: envelope.assignment_revision,
                  runner_id: envelope.runner_id,
                  agent_id: envelope.agent_id,
                  operation_id: envelope.operation_id,
                  connection_epoch: envelope.connection_epoch,
                  runner_revision: envelope.runner_revision,
                  generation: envelope.generation,
                  execution_lease_id: envelope.execution_lease_id,
                  workspace_grant_id: envelope.workspace_grant_id,
                  runtime_type: envelope.runtime_type,
                  execution_context_key: envelope.execution_context_key,
                  runtime_instance_id: envelope.runtime_instance_id,
                  context_view_ref: envelope.context_view_ref,
                  seq: 1,
                  command_id: envelope.command_id,
                  runner_pid: 4242,
                });
                await connection.receive({
                  type: "operation.completed",
                  protocol_version: envelope.protocol_version,
                  host_access: envelope.host_access,
                  tenant_id: envelope.tenant_id,
                  registration_id: envelope.registration_id,
                  assignment_revision: envelope.assignment_revision,
                  runner_id: envelope.runner_id,
                  agent_id: envelope.agent_id,
                  operation_id: envelope.operation_id,
                  connection_epoch: envelope.connection_epoch,
                  runner_revision: envelope.runner_revision,
                  generation: envelope.generation,
                  execution_lease_id: envelope.execution_lease_id,
                  workspace_grant_id: envelope.workspace_grant_id,
                  runtime_type: envelope.runtime_type,
                  execution_context_key: envelope.execution_context_key,
                  runtime_instance_id: envelope.runtime_instance_id,
                  context_view_ref: envelope.context_view_ref,
                  seq: 2,
                  result: {
                    type: "run",
                    session: {},
                    final_response: "All clear",
                  },
                });
              })();
            });
          }
        }),
        close: vi.fn(),
      },
    );

    try {
      const result = await gateway.runLookAroundSweep({
        tenantId,
        ownerActorId,
        computerId,
        agentId,
        runId: "run_hetero_1",
        runtimeType: "antigravity",
        runtimeOverride: "pi",
        modelId: "gemini-4-neon",
        modelOverride:
          "localmodels-lib-spark-x2-6-4b-q4km-q4-k-m/Spark-X2.6-4B-Q4_K_M",
        reasoningEffortOverride: "low",
        workspaceGrantId,
        assignmentRevision: 1,
        policyMode: "read_only_sweep",
        prompt: "Check repo status",
        maxDurationSec: 60,
      });

      expect(result.finalResponse).toBe("All clear");
      const startFrame = sent.find(
        (frame): frame is OperationStart => frame.type === "operation.start",
      )!;
      expect(startFrame).toBeDefined();
      expect(startFrame.runtime_type).toBe("pi");
      expect(startFrame.request.runtime.type).toBe("pi");
      expect(startFrame.request.runtime.model).toBe(
        "localmodels-lib-spark-x2-6-4b-q4km-q4-k-m/Spark-X2.6-4B-Q4_K_M",
      );
      expect(startFrame.request.runtime.reasoning_effort).toBe("low");
      expect(startFrame.request.run_context.policy_mode).toBe(
        "read_only_sweep",
      );
      expect(startFrame.registration_id).toBe(
        runtimeRegistrationId({ tenantId, ownerActorId }, "pi"),
      );
    } finally {
      connection.disconnect();
    }
  });
});
