import type {
  AgentToDaemonEnvelope,
  OperationStart,
  RunnerHello,
} from "@linger/wire-contracts/runner-gateway/types";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RuntimeExecutionError } from "../../../src/agent/executor/provider.js";
import {
  createLocalComputerRouteHandlers,
  registerLocalComputerLookAroundRoutes,
} from "../../../src/agent/executor/http/local-computer-http.js";
import { ModelQueue } from "../../../src/agent/runner-gateway/model-queue.js";
import {
  buildOverloadModelSignal,
  GATE_EXPLICIT_COOLDOWN_MAX_MS,
  parseQuotaCooldownTiming,
} from "../../../src/agent/runner-gateway/rate-limit-cooldown.js";
import { type RunnerGatewayConnection } from "../../../src/agent/runner-gateway/runner-gateway.js";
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

describe("parseQuotaCooldownTiming and ModelQueue explicit cooldown preservation", () => {
  it("preserves explicit quota_resets_at and retry_after_seconds in overload ModelSignal", () => {
    const nowMs = Date.parse("2027-01-02T06:06:08.000Z");
    const resetAt = "2027-01-08T09:12:00.000Z";
    const timing = parseQuotaCooldownTiming(
      { code: "rate_limited", quota_resets_at: resetAt },
      nowMs,
    );
    expect(timing).toEqual({
      cooldownUntilMs: Date.parse(resetAt),
      quotaResetsAt: resetAt,
      retryAfterSeconds: 529552,
    });

    const signal = buildOverloadModelSignal(
      { code: "rate_limited", quota_resets_at: resetAt },
      nowMs,
    );
    expect(signal).toEqual({
      type: "overload",
      reason: "rate_limit",
      cooldownUntilMs: Date.parse(resetAt),
      retryAfterSeconds: 529552,
    });
  });

  it("honors explicit bounded cooldownUntilMs on BYOK ModelQueue gates without wedging for 6 days", async () => {
    const nowMs = Date.parse("2027-01-02T06:06:08.000Z");
    const queue = new ModelQueue(
      () => ({ initial: 2, max: 4, strategy: "batch_tps" }),
      () => nowMs,
    );
    const endpoint = {
      computerId: "comp-1",
      runtimeType: "pi" as const,
      model: "localmodels-byok/gpt-5.4",
    };

    // Explicit 6.1-day reset is honored beyond default 5s backoff and capped
    // conservatively at GATE_EXPLICIT_COOLDOWN_MAX_MS (15m).
    queue.observe(endpoint, {
      type: "overload",
      reason: "rate_limit",
      cooldownUntilMs: Date.parse("2027-01-08T09:12:00.000Z"),
      retryAfterSeconds: 529552,
    });

    const health = queue.healthSummary("comp-1");
    expect(health.lanes[0]?.cooldown_remaining_ms).toBe(
      GATE_EXPLICIT_COOLDOWN_MAX_MS,
    );
  });
});

describe("RunnerOperations proactive & look_around rate_limited cooldown", () => {
  const computerId = "computer-cooldown-1";
  const tenantId = "tenant-cooldown";
  const ownerActorId = "actor-owner";
  const agentId = "agent-proactive-1";
  const workspaceGrantId = "grant-owner-1";

  const setupGateway = async (initialNowMs: number) => {
    let nowMs = initialNowMs;
    const computerRegistry = createTestLocalComputerRegistry();
    computerRegistry.enroll({ computerId, tenantId, ownerActorId });
    const gateway = createTestRunnerGateway({
      heartbeatIntervalMs: 60_000,
      computerRegistry,
      now: () => nowMs,
    });
    const sent: AgentToDaemonEnvelope[] = [];
    const startedOps: OperationStart[] = [];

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
        daemon_version: "0.87.0",
        ...currentRunnerIdentity(),
        capabilities: [...CURRENT_RUNNER_CAPABILITIES],
        runner_id: computerId,
        display_name: "Cooldown Mac",
        connection_nonce: "nonce-cd-1",
        sent_at: new Date(nowMs).toISOString(),
        runtimes: ["codex", "claude"],
        runtime_diagnostics: runtimeDiagnostics().map((diag) =>
          diag.type === "codex"
            ? {
                ...diag,
                models: [
                  {
                    id: "gpt-5.4",
                    label: "GPT-5.4",
                    is_default: true,
                    allowed_reasoning_effort: ["low", "medium", "high"],
                  },
                  {
                    id: "gpt-5.3-codex",
                    label: "GPT-5.3 Codex",
                    is_default: false,
                    allowed_reasoning_effort: ["low", "medium", "high"],
                  },
                ],
              }
            : diag.type === "claude"
              ? {
                  ...diag,
                  status: "ready",
                  models: [
                    {
                      id: "claude-sonnet-4-6",
                      label: "Claude Sonnet 4.6",
                      is_default: true,
                      allowed_reasoning_effort: ["low", "medium", "high"],
                    },
                  ],
                }
              : diag,
        ) as RunnerHello["runtime_diagnostics"],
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
          if (envelope.type === "operation.start") {
            startedOps.push(envelope);
          }
        }),
        close: vi.fn(),
      },
    );
    connections.push(connection);

    await gateway.ensureReadyLocalAgentRunner({
      placement: {
        type: "local",
        tenantId,
        ownerActorId,
        computerId,
        runtimeType: "codex",
        workspaceGrantId,
        assignmentRevision: 1,
      },
      modelId: "gpt-5.4",
      agentId,
    });
    await gateway.ensureReadyLocalAgentRunner({
      placement: {
        type: "local",
        tenantId,
        ownerActorId,
        computerId,
        runtimeType: "codex",
        workspaceGrantId,
        assignmentRevision: 1,
      },
      modelId: "gpt-5.4",
      agentId: "agent-other-2",
    });

    const receiveTerminal = async (
      start: OperationStart,
      terminal:
        | {
            readonly kind: "rate_limited";
            readonly quotaResetsAt: string;
            readonly detail: string;
          }
        | { readonly kind: "completed" },
    ) => {
      const identity = {
        protocol_version: start.protocol_version,
        host_access: start.host_access,
        tenant_id: start.tenant_id,
        registration_id: start.registration_id,
        assignment_revision: start.assignment_revision,
        runner_id: start.runner_id,
        execution_context_key: start.execution_context_key,
        runtime_instance_id: start.runtime_instance_id,
        context_view_ref: start.context_view_ref,
        agent_id: start.agent_id,
        operation_id: start.operation_id,
        connection_epoch: start.connection_epoch,
        runner_revision: start.runner_revision,
        generation: start.generation,
        execution_lease_id: start.execution_lease_id,
        workspace_grant_id: start.workspace_grant_id,
        runtime_type: start.runtime_type,
      };
      await connection.receive({
        ...identity,
        type: "operation.accepted",
        command_id: start.command_id,
        seq: 1,
        runner_pid: 4242,
      });
      if (terminal.kind === "completed") {
        await connection.receive({
          ...identity,
          type: "operation.completed",
          seq: 2,
          result: {
            type: "run",
            session: { threadId: "thread-ok" },
            final_response: "ok",
          },
        });
      } else {
        await connection.receive({
          ...identity,
          type: "operation.failed",
          seq: 2,
          stage: "runtime_execution",
          error: {
            code: "RUNTIME_EXECUTION_FAILED",
            message: "codex execution failed (rate_limited)",
            retryable: false,
            failure: {
              code: "rate_limited",
              runtime_type: start.runtime_type,
              detail: terminal.detail,
              quota_resets_at: terminal.quotaResetsAt,
            },
          },
        });
      }
    };

    return {
      gateway,
      connection,
      sent,
      startedOps,
      receiveTerminal,
      advanceMs: (deltaMs: number) => {
        nowMs += deltaMs;
      },
    };
  };

  it("blocks proactive & look_around retry storms for explicit quota_resets_at while allowing model/provider/agent switches, manual chat recovery, and expiry", async () => {
    const startMs = Date.parse("2027-01-02T06:06:08.000Z");
    const quotaResetsAt = "2027-01-08T09:12:00.000Z";
    const { gateway, startedOps, receiveTerminal, advanceMs } =
      await setupGateway(startMs);

    // 1. Initial proactive run hits Codex weekly quota limit (+6.1d).
    const firstOp = await gateway.startOperation({
      runKind: "proactive",
      tenantId,
      ownerActorId,
      runnerId: computerId,
      agentId,
      workspaceGrantId,
      executionContextKey: `meta:${agentId}`,
      runtimeInstanceId: "rt-1",
      contextViewRef: { view_digest: "a".repeat(64) },
      request: {
        kind: "run.start",
        runtime: { type: "codex", model: "gpt-5.4" },
        session_options: { thread_name: "Proactive" },
        session: { threadId: "" },
        input: { type: "text", text: "proactive check 1" },
        run_context: {
          execution_run_ref: "run-proactive-1",
          source_inbox_ids: [],
        },
        run_resources: { mcp_servers: [] },
      },
    });
    expect(startedOps).toHaveLength(1);
    const firstOutcome = firstOp.result.catch((error: unknown) => error);
    await receiveTerminal(startedOps[0]!, {
      kind: "rate_limited",
      quotaResetsAt,
      detail: `Codex subscription quota resets at ${quotaResetsAt}`,
    });
    const firstErr = await firstOutcome;
    expect(firstErr).toBeInstanceOf(RuntimeExecutionError);
    expect((firstErr as RuntimeExecutionError).failure.quota_resets_at).toBe(
      quotaResetsAt,
    );

    // 2. Next 3 proactive runs at 2m/10m/30m intervals all fast-fail locally
    // without dispatching any operation.start to the Daemon.
    for (const [idx, stepMs] of [
      2 * 60_000,
      10 * 60_000,
      30 * 60_000,
    ].entries()) {
      advanceMs(stepMs);
      let blockedErr: unknown;
      try {
        await gateway.startOperation({
          runKind: "proactive",
          tenantId,
          ownerActorId,
          runnerId: computerId,
          agentId,
          workspaceGrantId,
          executionContextKey: `meta:${agentId}`,
          runtimeInstanceId: `rt-retry-${idx}`,
          contextViewRef: { view_digest: "a".repeat(64) },
          request: {
            kind: "run.start",
            runtime: { type: "codex", model: "gpt-5.4" },
            session_options: { thread_name: "Proactive" },
            session: { threadId: "" },
            input: { type: "text", text: `proactive check retry ${idx}` },
            run_context: {
              execution_run_ref: `run-proactive-retry-${idx}`,
              source_inbox_ids: [],
            },
            run_resources: { mcp_servers: [] },
          },
        });
      } catch (error) {
        blockedErr = error;
      }
      expect(blockedErr).toBeInstanceOf(RuntimeExecutionError);
      expect((blockedErr as RuntimeExecutionError).failure).toMatchObject({
        code: "rate_limited",
        runtime_type: "codex",
        quota_resets_at: quotaResetsAt,
      });
    }
    expect(startedOps).toHaveLength(1);

    // 3. Look Around sweep on the same (agent, codex, gpt-5.4) is ALSO blocked
    // locally without sending operation.start, and HTTP route emits 429 + Retry-After.
    const app = new Hono();
    const handlers = createLocalComputerRouteHandlers({
      localComputerManagement: gateway,
      pathId: (c, name) => c.req.param(name) ?? "",
      readJsonBody: async (c) => c.req.json(),
    });
    registerLocalComputerLookAroundRoutes(app, handlers);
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
        status as 400 | 429 | 500 | 503,
      );
    });
    const httpRes = await app.request(
      `/v1/tenants/${tenantId}/owners/${ownerActorId}/local-computers/${computerId}/look-around:run`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          run_id: "la-run-1",
          agent_id: agentId,
          runtime_type: "codex",
          model_id: "gpt-5.4",
          workspace_grant_id: workspaceGrantId,
          assignment_revision: 1,
          policy_mode: "read_only_sweep",
          prompt: "sweep",
          max_duration_sec: 120,
        }),
      },
    );
    expect(httpRes.status).toBe(429);
    expect(Number(httpRes.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(startedOps).toHaveLength(1);

    // 4. Switching model via modelOverride, switching runtime via runtimeOverride,
    // or targeting a different agent is NOT blocked.
    const otherModelOp = await gateway.startOperation({
      runKind: "proactive",
      tenantId,
      ownerActorId,
      runnerId: computerId,
      agentId,
      workspaceGrantId,
      executionContextKey: `meta:${agentId}:m2`,
      runtimeInstanceId: "rt-m2",
      contextViewRef: { view_digest: "a".repeat(64) },
      modelOverride: "gpt-5.3-codex",
      request: {
        kind: "run.start",
        runtime: { type: "codex", model: "gpt-5.4" },
        session_options: { thread_name: "Proactive" },
        session: { threadId: "" },
        input: { type: "text", text: "different model" },
        run_context: {
          execution_run_ref: "run-other-model",
          source_inbox_ids: [],
        },
        run_resources: { mcp_servers: [] },
      },
    });
    expect(startedOps).toHaveLength(2);
    await receiveTerminal(startedOps[1]!, { kind: "completed" });
    await expect(otherModelOp.result).resolves.toMatchObject({
      final_response: "ok",
    });

    const otherRuntimeOp = await gateway.startOperation({
      runKind: "proactive",
      tenantId,
      ownerActorId,
      runnerId: computerId,
      agentId,
      workspaceGrantId,
      executionContextKey: `meta:${agentId}:claude`,
      runtimeInstanceId: "rt-claude",
      contextViewRef: { view_digest: "a".repeat(64) },
      runtimeOverride: "claude",
      request: {
        kind: "run.start",
        runtime: { type: "codex", model: "gpt-5.4" },
        session_options: { thread_name: "Proactive" },
        session: { threadId: "" },
        input: { type: "text", text: "different runtime" },
        run_context: {
          execution_run_ref: "run-other-runtime",
          source_inbox_ids: [],
        },
        run_resources: { mcp_servers: [] },
      },
    });
    expect(startedOps).toHaveLength(3);
    await receiveTerminal(startedOps[2]!, { kind: "completed" });
    await expect(otherRuntimeOp.result).resolves.toMatchObject({
      final_response: "ok",
    });

    const otherAgentOp = await gateway.startOperation({
      runKind: "proactive",
      tenantId,
      ownerActorId,
      runnerId: computerId,
      agentId: "agent-other-2",
      workspaceGrantId,
      executionContextKey: "meta:agent-other-2",
      runtimeInstanceId: "rt-other-agent",
      contextViewRef: { view_digest: "a".repeat(64) },
      request: {
        kind: "run.start",
        runtime: { type: "codex", model: "gpt-5.4" },
        session_options: { thread_name: "Proactive" },
        session: { threadId: "" },
        input: { type: "text", text: "other agent" },
        run_context: {
          execution_run_ref: "run-other-agent",
          source_inbox_ids: [],
        },
        run_resources: { mcp_servers: [] },
      },
    });
    expect(startedOps).toHaveLength(4);
    await receiveTerminal(startedOps[3]!, { kind: "completed" });
    await expect(otherAgentOp.result).resolves.toMatchObject({
      final_response: "ok",
    });

    // 5. Manual user chat on the cooling-down (agent, codex, gpt-5.4) is NOT
    // blocked; when it completes, it clears the proactive cooldown immediately.
    const manualChatOp = await gateway.startOperation({
      runKind: "chat",
      tenantId,
      ownerActorId,
      runnerId: computerId,
      agentId,
      workspaceGrantId,
      executionContextKey: `meta:${agentId}:chat`,
      runtimeInstanceId: "rt-chat",
      contextViewRef: { view_digest: "a".repeat(64) },
      request: {
        kind: "run.start",
        runtime: { type: "codex", model: "gpt-5.4" },
        session_options: { thread_name: "Chat" },
        session: { threadId: "" },
        input: { type: "text", text: "user message after adding credits" },
        run_context: { execution_run_ref: "run-chat-1", source_inbox_ids: [] },
        run_resources: { mcp_servers: [] },
      },
    });
    expect(startedOps).toHaveLength(5);
    await receiveTerminal(startedOps[4]!, { kind: "completed" });
    await expect(manualChatOp.result).resolves.toMatchObject({
      final_response: "ok",
    });

    // Proactive run now dispatches cleanly after manual recovery.
    const unblockedProactive = await gateway.startOperation({
      runKind: "proactive",
      tenantId,
      ownerActorId,
      runnerId: computerId,
      agentId,
      workspaceGrantId,
      executionContextKey: `meta:${agentId}`,
      runtimeInstanceId: "rt-unblocked",
      contextViewRef: { view_digest: "a".repeat(64) },
      request: {
        kind: "run.start",
        runtime: { type: "codex", model: "gpt-5.4" },
        session_options: { thread_name: "Proactive" },
        session: { threadId: "" },
        input: { type: "text", text: "proactive after recovery" },
        run_context: {
          execution_run_ref: "run-proactive-ok",
          source_inbox_ids: [],
        },
        run_resources: { mcp_servers: [] },
      },
    });
    expect(startedOps).toHaveLength(6);
    // Fail this one with a short 2m reset and verify automatic expiry recovery.
    const shortReset = new Date(
      startMs + 42 * 60_000 + 2 * 60_000,
    ).toISOString();
    const shortOutcome = unblockedProactive.result.catch(
      (error: unknown) => error,
    );
    await receiveTerminal(startedOps[5]!, {
      kind: "rate_limited",
      quotaResetsAt: shortReset,
      detail: `Codex subscription quota resets at ${shortReset}`,
    });
    await shortOutcome;

    advanceMs(3 * 60_000);
    const expiredProactive = await gateway.startOperation({
      runKind: "proactive",
      tenantId,
      ownerActorId,
      runnerId: computerId,
      agentId,
      workspaceGrantId,
      executionContextKey: `meta:${agentId}`,
      runtimeInstanceId: "rt-expired",
      contextViewRef: { view_digest: "a".repeat(64) },
      request: {
        kind: "run.start",
        runtime: { type: "codex", model: "gpt-5.4" },
        session_options: { thread_name: "Proactive" },
        session: { threadId: "" },
        input: { type: "text", text: "proactive after expiry" },
        run_context: {
          execution_run_ref: "run-proactive-expired",
          source_inbox_ids: [],
        },
        run_resources: { mcp_servers: [] },
      },
    });
    expect(startedOps).toHaveLength(7);
    await receiveTerminal(startedOps[6]!, { kind: "completed" });
    await expect(expiredProactive.result).resolves.toMatchObject({
      final_response: "ok",
    });
  });
});
