import type {
  AgentToDaemonEnvelope,
  ModelInvoke,
  OperationStart,
} from "@linger/wire-contracts/runner-gateway/types";
import { readFileSync } from "node:fs";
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

  it("gates temperature and max_tokens on daemon version >= 0.86.0 (matching real apps/computer/package.json release version) and applies model-family defaults for local Pi calls", async () => {
    const computerPkg = JSON.parse(
      readFileSync(
        new URL("../../../../computer/package.json", import.meta.url),
        "utf8",
      ),
    ) as { readonly version: string };
    expect(computerPkg.version).toBe("0.86.0");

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
        daemon_version: computerPkg.version,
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

  it("prevents memory starvation under 101 consecutive overlapping triage calls on a 1-slot endpoint", async () => {
    let nowMs = 1_000;
    const queue = new ModelQueue(
      () => ({ initial: 1, max: 1, fixed: true }),
      () => nowMs,
    );
    const endpoint = {
      computerId: "comp_starve",
      runtimeType: "pi" as const,
      model: "localmodels-lib-spark/Spark-X2.6-4B-Q4_K_M",
    };

    const signal = new AbortController().signal;
    const holder = await queue.acquire(
      endpoint,
      {
        priority: 40,
        kind: "memory",
        key: "memory:holder",
      },
      signal,
    );

    const order: string[] = [];
    let memoryAdmitted = false;
    const memoryPromise = queue
      .acquire(
        endpoint,
        {
          priority: 40,
          kind: "memory",
          key: "memory:queued-target",
        },
        signal,
      )
      .then((lease) => {
        memoryAdmitted = true;
        order.push("memory:queued-target");
        lease.release({ outcome: "completed" });
      });

    const triagePromises: Promise<void>[] = [];
    let nextTriageIdx = 0;
    const enqueueTriage = () => {
      const idx = nextTriageIdx;
      nextTriageIdx += 1;
      const p = queue
        .acquire(
          endpoint,
          {
            priority: FAST_BACKGROUND_PRIORITY,
            kind: "triage",
            key: `triage:${idx}`,
          },
          signal,
        )
        .then((lease) => {
          order.push(`triage:${idx}`);
          if (nextTriageIdx < 101) {
            enqueueTriage();
          }
          nowMs += 10;
          lease.release({ outcome: "completed" });
        });
      triagePromises.push(p);
    };
    enqueueTriage();
    enqueueTriage();

    holder.release({ outcome: "completed" });
    await memoryPromise;
    await Promise.all(triagePromises);

    expect(memoryAdmitted).toBe(true);
    const memoryRank = order.indexOf("memory:queued-target");
    expect(memoryRank).toBeGreaterThanOrEqual(0);
    expect(memoryRank).toBeLessThanOrEqual(6);
  });

  it("preserves Look Around same-model reasoning_effort=none and queues unnamed heterogeneous Pi override on concrete default model slot", async () => {
    const tenantId = "tenant-acme";
    const ownerActorId = "human-alice";
    const agentId = "agent-another-me";
    const computerId = "computer-slot-align";
    const workspaceGrantId = "grant-slot-align";
    const sparkModel =
      "localmodels-lib-spark-x2-6-4b-q4km-q4-k-m/Spark-X2.6-4B-Q4_K_M";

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
                id: sparkModel,
                label: "Spark-X2.6 4B (Q4_K_M)",
                allowed_reasoning_effort: ["none", "low", "medium", "high"],
                default_reasoning_effort: "low",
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
        daemon_version: "0.86.0",
        ...currentRunnerIdentity(),
        capabilities: [...CURRENT_RUNNER_CAPABILITIES],
        runner_id: computerId,
        display_name: "Slot Align Mac",
        connection_nonce: "nonce-slot-align-1",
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
                    final_response: "Effort preserved",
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
      // 1. P1-4: Hold the concrete Spark-X2.6 1-slot endpoint; unnamed
      //    heterogeneous Pi override (antigravity -> pi without modelOverride)
      //    must wait on that exact concrete Spark slot instead of acquiring a
      //    separate unnormalized Pi slot.
      const busyLease = await gateway.acquireModelCall(
        { computerId, runtimeType: "pi", model: sparkModel },
        { priority: 10, kind: "chat", key: "chat:hold-spark" },
        new AbortController().signal,
      );
      let sweepFinished = false;
      const heteroSweepPromise = gateway
        .runLookAroundSweep({
          tenantId,
          ownerActorId,
          computerId,
          agentId,
          runId: "run_unnamed_pi_slot_1",
          runtimeType: "antigravity",
          runtimeOverride: "pi",
          modelId: "gemini-4-neon",
          reasoningEffortOverride: "none",
          workspaceGrantId,
          assignmentRevision: 1,
          policyMode: "read_only_sweep",
          prompt: "Check repo status",
          maxDurationSec: 60,
        })
        .then((res) => {
          sweepFinished = true;
          return res;
        });

      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(sweepFinished).toBe(false);
      busyLease.release({ outcome: "completed" });

      const heteroResult = await heteroSweepPromise;
      expect(heteroResult.finalResponse).toBe("Effort preserved");

      // 2. P2-3: Same-runtime, same-model effort-only override ("none")
      //    must still emit reasoning_effort: "none" on operation.start.
      const effortOnlyResult = await gateway.runLookAroundSweep({
        tenantId,
        ownerActorId,
        computerId,
        agentId,
        runId: "run_effort_only_1",
        runtimeType: "pi",
        modelId: sparkModel,
        reasoningEffortOverride: "none",
        workspaceGrantId,
        assignmentRevision: 1,
        policyMode: "read_only_sweep",
        prompt: "Check repo status",
        maxDurationSec: 60,
      });
      expect(effortOnlyResult.finalResponse).toBe("Effort preserved");

      const startFrames = sent.filter(
        (frame): frame is OperationStart => frame.type === "operation.start",
      );
      expect(startFrames).toHaveLength(2);
      expect(startFrames[0]!.request.runtime.type).toBe("pi");
      expect(startFrames[0]!.request.runtime.model).toBe(sparkModel);
      expect(startFrames[0]!.request.runtime.reasoning_effort).toBe("none");
      expect(startFrames[1]!.request.runtime.type).toBe("pi");
      expect(startFrames[1]!.request.runtime.model).toBe(sparkModel);
      expect(startFrames[1]!.request.runtime.reasoning_effort).toBe("none");
    } finally {
      connection.disconnect();
    }
  });

  it("prevents memory starvation under 101 consecutive overlapping triage calls on a 2-slot endpoint", async () => {
    let nowMs = 1_000;
    const queue = new ModelQueue(
      () => ({ initial: 2, max: 2, fixed: true }),
      () => nowMs,
    );
    const endpoint = {
      computerId: "comp_starve_2slot",
      runtimeType: "pi" as const,
      model: "localmodels-lib-spark/Spark-X2.6-4B-Q4_K_M",
    };
    const signal = new AbortController().signal;

    // Occupy both slots initially with two overlapping triage calls.
    const order: string[] = [];
    let memoryAdmitted = false;
    let nextTriageIdx = 0;
    const triagePromises: Promise<void>[] = [];
    const activeReleases: Array<() => void> = [];

    const startTriage = () => {
      const idx = nextTriageIdx;
      nextTriageIdx += 1;
      const p = queue
        .acquire(
          endpoint,
          {
            priority: FAST_BACKGROUND_PRIORITY,
            kind: "triage",
            key: `triage2:${idx}`,
          },
          signal,
        )
        .then((lease) => {
          order.push(`triage2:${idx}`);
          if (nextTriageIdx < 101) {
            startTriage();
          }
          nowMs += 10;
          activeReleases.push(() => lease.release({ outcome: "completed" }));
        });
      triagePromises.push(p);
    };

    startTriage();
    startTriage();
    await vi.waitFor(() => expect(activeReleases).toHaveLength(2));

    // Queue memory while 2 triage calls are active and 101 overlapping triages keep arriving.
    const memoryPromise = queue
      .acquire(
        endpoint,
        {
          priority: 40,
          kind: "memory",
          key: "memory:2slot-target",
        },
        signal,
      )
      .then((lease) => {
        memoryAdmitted = true;
        order.push("memory:2slot-target");
        lease.release({ outcome: "completed" });
      });

    // Step releases one by one (overlapping 2-slot triage stream).
    while (!memoryAdmitted || activeReleases.length > 0) {
      const release = activeReleases.shift();
      if (release) {
        release();
      }
      await Promise.resolve();
      await Promise.resolve();
      if (
        memoryAdmitted &&
        nextTriageIdx >= 101 &&
        activeReleases.length === 0
      ) {
        break;
      }
    }

    await memoryPromise;
    await Promise.all(triagePromises);

    expect(memoryAdmitted).toBe(true);
    const memoryRank = order.indexOf("memory:2slot-target");
    expect(memoryRank).toBeGreaterThanOrEqual(0);
    expect(memoryRank).toBeLessThanOrEqual(8);
  });

  it("releases queue slot and rejects instead of starting on a mismatched slot when Look Around target oscillates Pi -> Claude -> Pi across waits", async () => {
    const tenantId = "tenant-acme";
    const ownerActorId = "human-alice";
    const agentId = "agent-another-me";
    const computerId = "computer-oscillate";
    const workspaceGrantId = "grant-oscillate";
    const sparkModel =
      "localmodels-lib-spark-x2-6-4b-q4km-q4-k-m/Spark-X2.6-4B-Q4_K_M";
    const claudeModel = "claude-sonnet-4-6";

    const computerRegistry = createTestLocalComputerRegistry();
    computerRegistry.enroll({ computerId, tenantId, ownerActorId });
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 60_000,
      computerRegistry,
      modelQueueConcurrency: 1,
    });

    const makeDiagnostics = (piReady: boolean) =>
      runtimeDiagnostics({
        ready: piReady ? ["claude", "pi"] : ["claude"],
        link: "api",
      }).map((diag) =>
        diag.type === "pi"
          ? {
              ...diag,
              status: piReady ? ("ready" as const) : ("not_installed" as const),
              models: [
                {
                  id: sparkModel,
                  label: "Spark-X2.6 4B (Q4_K_M)",
                  allowed_reasoning_effort: ["none", "low", "medium", "high"],
                  is_default: true,
                  link: "api" as const,
                },
              ],
            }
          : diag.type === "claude"
            ? {
                ...diag,
                models: [
                  {
                    id: claudeModel,
                    label: "Claude Sonnet 4.6",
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
        daemon_version: "0.86.0",
        ...currentRunnerIdentity(),
        capabilities: [...CURRENT_RUNNER_CAPABILITIES],
        runner_id: computerId,
        display_name: "Oscillate Mac",
        connection_nonce: "nonce-oscillate-1",
        sent_at: new Date().toISOString(),
        runtimes: ["claude", "pi"],
        runtime_diagnostics: makeDiagnostics(true),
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
          }
        }),
        close: vi.fn(),
      },
    );

    try {
      // Ensure primary Claude agent runner is registered and ready so startOperation
      // exercises the exact Pi -> Claude -> Pi re-plan oscillation across waits.
      await gateway.ensureReadyLocalAgentRunner({
        placement: {
          type: "local",
          tenantId,
          ownerActorId,
          computerId,
          runtimeType: "claude",
          workspaceGrantId,
          assignmentRevision: 1,
        },
        modelId: claudeModel,
        agentId,
      });

      let resumeStep = 0;
      const startPromise = gateway.startOperation({
        tenantId,
        ownerActorId,
        agentId,
        runnerId: computerId,
        workspaceGrantId,
        executionContextKey: "ctx-oscillate-1",
        runtimeInstanceId: "look_around:oscillate-1",
        contextViewRef: { view_digest: "sha256:oscillate-1" },
        runtimeOverride: "pi",
        modelOverride: sparkModel,
        runKind: "proactive",
        beforeYieldResume: async () => {
          resumeStep += 1;
          if (resumeStep === 1) {
            // After waiting on Pi slot, Pi disappears -> re-plans to Claude.
            await connection.receive({
              type: "runner.runtime_diagnostics",
              protocol_version: "2",
              runner_id: computerId,
              sent_at: new Date().toISOString(),
              revision: 1,
              runtime_diagnostics: makeDiagnostics(false),
            });
          } else if (resumeStep === 2) {
            // After waiting on Claude slot, Pi returns -> retry cap reached,
            // MUST release Claude slot and reject rather than launching Pi on Claude's slot!
            await connection.receive({
              type: "runner.runtime_diagnostics",
              protocol_version: "2",
              runner_id: computerId,
              sent_at: new Date().toISOString(),
              revision: 2,
              runtime_diagnostics: makeDiagnostics(true),
            });
          }
        },
        request: {
          kind: "run.start",
          runtime: {
            type: "claude",
            model: claudeModel,
            reasoning_effort: "low",
          },
          session_options: { thread_name: "Look Around" },
          session: {},
          run_context: {
            execution_run_ref: "run_oscillate_1",
            source_inbox_ids: [],
            permission_review: true,
            policy_mode: "read_only_sweep",
          },
          run_resources: {
            mcp_servers: [],
          },
          input: { type: "text", text: "Check repo status" },
        },
      });

      await expect(startPromise).rejects.toThrow(
        /target model changed repeatedly/u,
      );
      expect(resumeStep).toBe(2);
      // Never started on the mismatched slot.
      expect(
        sent.filter((frame) => frame.type === "operation.start"),
      ).toHaveLength(0);
      // Both Pi and Claude slots were properly released (immediately re-acquirable).
      const probePi = await gateway.acquireModelCall(
        { computerId, runtimeType: "pi", model: sparkModel },
        { priority: 10, kind: "chat", key: "chat:verify-pi-released" },
        AbortSignal.timeout(500),
      );
      probePi.release({ outcome: "completed" });
      const probeClaude = await gateway.acquireModelCall(
        { computerId, runtimeType: "claude", model: claudeModel },
        { priority: 10, kind: "chat", key: "chat:verify-claude-released" },
        AbortSignal.timeout(500),
      );
      probeClaude.release({ outcome: "completed" });
    } finally {
      connection.disconnect();
    }
  });

  it("refuses localOnly=true on legacy Daemons (< 0.62.0) and aborts queued single-call localOnly requests when Pi catalog shifts to BYOK mid-wait", async () => {
    const localModel =
      "localmodels-lib-spark-x2-6-4b-q4km-q4-k-m/Spark-X2.6-4B-Q4_K_M";

    // 1. Legacy Daemon 0.61.0 supports Pi model_invoke (>=0.55.0) but NOT explicit
    //    `model` selection (<0.62.0). Both single-call and chain localOnly=true
    //    calls MUST fail closed with zero model_invoke frames sent.
    const legacyGateway = createTestRunnerGateway();
    const legacyPeer = new RecordingPeer();
    const legacyDiags = runtimeDiagnostics({
      ready: ["pi"],
      link: "api",
    }).map((diag) =>
      diag.type === "pi"
        ? {
            ...diag,
            models: [
              {
                id: localModel,
                label: "Spark-X2.6 4B (Q4_K_M)",
                allowed_reasoning_effort: ["low", "medium", "high"],
                is_default: true,
                link: "api" as const,
              },
            ],
          }
        : diag,
    ) as ReturnType<typeof runtimeDiagnostics>;

    const legacyConn = await acceptReadyConnection(
      legacyGateway,
      legacyPeer,
      {
        ...hello(),
        daemon_version: "0.61.0",
        runtimes: ["pi"],
        runtime_diagnostics: legacyDiags,
      },
      defaultAgentPlacement({
        agentId: "agent-another-me",
        runtime: { type: "pi" },
      }),
    );
    const legacyModelCall = createRuntimeModelCall({
      gateway: runtimeModelGateway(legacyGateway),
      placements: async () => [
        {
          tenantId: "tenant-acme",
          ownerActorId: "actor-alice",
          agentId: "agent-another-me",
          agentActorId: "actor-another-me",
          computerId: "runner-local",
          runtimeType: "pi",
          model: localModel,
        },
      ],
    });
    try {
      await expect(
        legacyModelCall.text({
          kind: "wiki",
          workloadKind: "wiki_lint",
          key: "wiki:lint:legacy-061-single",
          owner: { tenantId: "tenant-acme", ownerActorId: "actor-alice" },
          preferHeterogeneousFrom: { localOnly: true },
          input: "Private wiki lint",
        }),
      ).rejects.toMatchObject({ kind: "runtime_unavailable" });
      await expect(
        legacyModelCall.chain(
          {
            kind: "wiki",
            workloadKind: "wiki_lint",
            key: "wiki:lint:legacy-061-chain",
            owner: { tenantId: "tenant-acme", ownerActorId: "actor-alice" },
            preferHeterogeneousFrom: { localOnly: true },
          },
          async (chain) => chain.text({ step: "s1", input: "Private chain" }),
        ),
      ).rejects.toMatchObject({ kind: "runtime_unavailable" });
      expect(
        legacyPeer.sent.filter(
          (frame) => frame.type === "execute" && frame.kind === "model_invoke",
        ),
      ).toHaveLength(0);
    } finally {
      legacyModelCall.close();
      legacyConn.disconnect();
    }

    // 2. Modern Daemon 0.86.0: single-call localOnly=true queues on a held Pi slot;
    //    while waiting in ModelQueue, Pi catalog switches to BYOK-only (removing
    //    localModel). Once admitted, the gateway MUST re-check the live catalog,
    //    release its slot ("not_sent"), reject with runtime_unavailable, and emit
    //    ZERO model_invoke frames.
    const modernGateway = createTestRunnerGateway();
    const modernPeer = new RecordingPeer();
    const makeModernDiags = (withLocal: boolean) =>
      runtimeDiagnostics({
        ready: ["pi"],
        link: "api",
      }).map((diag) =>
        diag.type === "pi"
          ? {
              ...diag,
              models: withLocal
                ? [
                    {
                      id: localModel,
                      label: "Spark-X2.6 4B (Q4_K_M)",
                      allowed_reasoning_effort: [
                        "none",
                        "low",
                        "medium",
                        "high",
                      ],
                      is_default: true,
                      link: "api" as const,
                    },
                  ]
                : [
                    {
                      id: "localmodels-byok/o3",
                      label: "o3 (BYOK)",
                      allowed_reasoning_effort: ["low", "medium", "high"],
                      is_default: true,
                      link: "api" as const,
                    },
                  ],
            }
          : diag,
      ) as ReturnType<typeof runtimeDiagnostics>;

    const modernConn = await acceptReadyConnection(
      modernGateway,
      modernPeer,
      {
        ...hello(),
        daemon_version: "0.86.0",
        runtimes: ["pi"],
        runtime_diagnostics: makeModernDiags(true),
      },
      defaultAgentPlacement({
        agentId: "agent-another-me",
        runtime: { type: "pi" },
      }),
    );
    const modernModelCall = createRuntimeModelCall({
      gateway: runtimeModelGateway(modernGateway),
      placements: async () => [
        {
          tenantId: "tenant-acme",
          ownerActorId: "actor-alice",
          agentId: "agent-another-me",
          agentActorId: "actor-another-me",
          computerId: "runner-local",
          runtimeType: "pi",
          model: localModel,
        },
      ],
    });
    try {
      // Hold the single slot on localModel so the single-call localOnly request queues.
      const holder = await modernGateway.acquireModelCall(
        { computerId: "runner-local", runtimeType: "pi", model: localModel },
        { priority: 10, kind: "chat", key: "chat:hold-local-pi" },
        AbortSignal.timeout(2_000),
      );
      const pendingSingle = modernModelCall.text({
        kind: "wiki",
        workloadKind: "wiki_lint",
        key: "wiki:lint:queued-single-drift",
        owner: { tenantId: "tenant-acme", ownerActorId: "actor-alice" },
        preferHeterogeneousFrom: { localOnly: true },
        input: "Private single call while queued",
      });
      await vi.waitFor(() => {
        const health = modernGateway.queueHealthSummary("runner-local");
        expect(health.total_waiting).toBe(1);
      });

      // Switch Pi catalog to BYOK-only while the single-call is queued.
      await modernConn.receive({
        type: "runner.runtime_diagnostics",
        protocol_version: "2",
        runner_id: "runner-local",
        sent_at: new Date().toISOString(),
        revision: 1,
        runtime_diagnostics: makeModernDiags(false),
      });
      holder.release({ outcome: "completed" });

      await expect(pendingSingle).rejects.toMatchObject({
        kind: "runtime_unavailable",
      });
      expect(
        modernPeer.sent.filter(
          (frame) => frame.type === "execute" && frame.kind === "model_invoke",
        ),
      ).toHaveLength(0);

      // Verify the aborted single call released its slot cleanly (immediately re-acquirable).
      const probeReleased = await modernGateway.acquireModelCall(
        { computerId: "runner-local", runtimeType: "pi", model: localModel },
        { priority: 10, kind: "chat", key: "chat:verify-single-released" },
        AbortSignal.timeout(500),
      );
      probeReleased.release({ outcome: "completed" });
    } finally {
      modernModelCall.close();
      modernConn.disconnect();
    }
  });
});
