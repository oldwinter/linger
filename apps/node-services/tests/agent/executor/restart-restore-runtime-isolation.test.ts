import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AgentToDaemonEnvelope,
  OperationStart,
  RunnerHello,
  RuntimeDiagnostic,
} from "@linger/wire-contracts/runner-gateway/types";
import { createAgentManagerApplication } from "../../../src/agent/executor/application.js";
import { createContextViewSessions } from "../../../src/agent/executor/activation.js";
import {
  encodeExecutionContextRef,
  type ExecutionContextRef,
} from "../../../src/agent/executor/context-ref.js";
import type {
  RuntimeContext,
  TeamHubRuntimeStateClient,
} from "../../../src/agent/executor/teamhub-runtime-state-client.js";

type WireRunTerminal = Parameters<
  TeamHubRuntimeStateClient["finishRun"]
>[0]["terminal"];
import { createAgentContextHost } from "../../../src/agent/executor/workspace.js";
import { setAgentLogOptions } from "../../../src/agent/observability/agent-log.js";
import type { LocalRuntimeType } from "../../../src/agent/runner-gateway/local-computer-management.js";
import type { LocalMcpRelayRegistrar } from "../../../src/agent/runner-gateway/local-mcp-relay.js";
import type {
  RunnerGatewayConnection,
  RunnerGatewayPeer,
} from "../../../src/agent/runner-gateway/runner-gateway.js";
import {
  createTestRunnerGateway,
  testRegistryOf,
} from "../test-support/runner-gateway.js";
import { testRunnerPlacement } from "../test-support/local-computer-registry.js";
import { event as runnerOperationEvent } from "../runner-gateway/runner-gateway-fixtures.js";
import {
  CURRENT_RUNNER_CAPABILITIES,
  currentRunnerIdentity,
} from "../test-support/runner-capabilities.js";
import { runtimeDiagnostics } from "../runner-gateway/runtime-diagnostics-fixture.js";
import { createInMemoryTeamHubRuntimeState } from "../test-support/teamhub-runtime-state-client.js";

const COMPUTER_ID = "runner-local";
const TENANT_ID = "tenant-acme";
const OWNER_ACTOR_ID = "actor-alice";
const GRANT_ID = "grant-owner";

interface RecordedOperationStart {
  readonly operationId: string;
  readonly contextKey: string;
  readonly runtimeType: LocalRuntimeType;
  readonly model?: string;
  readonly runId: string;
}

interface RecordedResidencyWrite {
  readonly contextKey: string;
  readonly targetResidency: "active" | "suspended";
}

interface StoredRunState {
  readonly runId: string;
  readonly contextKey: string;
  status: "queued" | "running" | "succeeded" | "failed" | "canceled";
  attemptCount: number;
  readonly initialInputIds: readonly string[];
  readonly payload: {
    readonly messageId: string;
    readonly rawMessage: string;
    readonly segments: readonly [
      { readonly type: "text"; readonly content: string },
    ];
  };
  terminal?: WireRunTerminal;
}

interface StoredSteerState {
  readonly groupId: string;
  readonly inputId: string;
  readonly contextKey: string;
  settled: boolean;
  readonly payload: {
    readonly messageId: string;
    readonly rawMessage: string;
    readonly segments: readonly [
      { readonly type: "text"; readonly content: string },
    ];
  };
}

interface AgentSpec {
  readonly agentId: string;
  readonly roomId: string;
  readonly runtimeType: LocalRuntimeType;
  readonly model: string;
  readonly initialResidency: "active" | "suspended";
  readonly queuedRunId?: string;
  readonly steerGroupId?: string;
}

const ANTIGRAVITY_MODEL = "gemini-2.5-pro";

const makeDiagnostics = (options: {
  readonly codexReady: boolean;
  readonly antigravityStatus: "ready" | "error";
  readonly piReady?: boolean;
}): RunnerHello["runtime_diagnostics"] => {
  const ready: RuntimeDiagnostic["type"][] = [];
  if (options.codexReady) ready.push("codex");
  if (options.antigravityStatus === "ready") ready.push("antigravity");
  if (options.piReady) ready.push("pi");
  const [codex, claude, pi] = runtimeDiagnostics({ ready });
  if (options.antigravityStatus === "ready") {
    return [
      codex,
      claude,
      pi,
      {
        type: "antigravity",
        status: "ready",
        protocol: "acp",
        checked_at: "2026-12-22T00:00:00.000Z",
        models: [
          {
            id: ANTIGRAVITY_MODEL,
            label: "Gemini 2.5 Pro",
            allowed_reasoning_effort: [],
            link: "subscription",
          },
        ],
      },
    ];
  }
  return [
    codex,
    claude,
    pi,
    {
      type: "antigravity",
      status: "error",
      protocol: "acp",
      checked_at: "2026-12-22T00:00:00.000Z",
      models: [],
      error: {
        code: "RUNTIME_DIAGNOSTIC_FAILED",
        message: "Antigravity returned no selectable models",
      },
    },
  ];
};

const makeHello = (
  diagnostics: RunnerHello["runtime_diagnostics"],
): RunnerHello => ({
  type: "runner.hello",
  platform: "darwin",
  protocol_version: "2",
  daemon_version: "dev",
  ...currentRunnerIdentity(),
  capabilities: [...CURRENT_RUNNER_CAPABILITIES],
  runner_id: COMPUTER_ID,
  display_name: "Test Mac",
  connection_nonce: "nonce-issue-1999",
  sent_at: "2026-12-22T00:00:00.000Z",
  capacity: 8,
  runtimes: diagnostics
    .filter(
      ({ status }) =>
        status === "ready" || status === "authentication_required",
    )
    .map(({ type }) => type),
  runtime_diagnostics: diagnostics,
  workspace_grants: [
    {
      grant_id: GRANT_ID,
      tenant_id: TENANT_ID,
      label: "Linger workspace",
      mode: "workspace-write",
      scope: "owner",
    },
  ],
  agent_runners: [],
  active_operations: [],
});

async function flushIO(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

async function waitUntil(
  condition: () => boolean | Promise<boolean>,
  description: string,
  maxRounds = 200,
): Promise<void> {
  for (let i = 0; i < maxRounds; i += 1) {
    if (await condition()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error(`Condition not met without timer advance: ${description}`);
}

async function createIsolatedHarness(agents: readonly AgentSpec[]) {
  const root = await mkdtemp(path.join(os.tmpdir(), "linger-issue-1999-"));
  const logs: Array<{
    readonly level: string;
    readonly event: string;
    readonly fields: Record<string, unknown>;
  }> = [];
  vi.stubEnv("AGENT_LOG_LEVEL", "debug");
  setAgentLogOptions({ format: "json" });
  const captureLine = (...args: readonly unknown[]): void => {
    for (const arg of args) {
      if (typeof arg !== "string") continue;
      for (const line of arg.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as {
            level?: string;
            event?: string;
            [key: string]: unknown;
          };
          if (parsed.event) {
            logs.push({
              level: parsed.level ?? "info",
              event: parsed.event,
              fields: parsed,
            });
          }
        } catch {
          // Ignore non-JSON lines.
        }
      }
    }
  };
  const logSpy = vi.spyOn(console, "log").mockImplementation(captureLine);
  const warnSpy = vi.spyOn(console, "warn").mockImplementation(captureLine);
  const errorSpy = vi.spyOn(console, "error").mockImplementation(captureLine);

  const baseState = createInMemoryTeamHubRuntimeState({
    epoch: "epoch-issue-1999",
  });
  const storedContexts = new Map<string, RuntimeContext>();
  const bumpContextRevision = (contextKey: string): void => {
    const existing = storedContexts.get(contextKey);
    if (!existing) return;
    storedContexts.set(contextKey, {
      ...existing,
      state_revision: (BigInt(existing.state_revision) + 1n).toString(),
    });
  };
  const residencyWrites: RecordedResidencyWrite[] = [];
  let conflictCount = 0;
  let waitingScans = 0;
  const runs = new Map<string, StoredRunState>();
  const steers = new Map<string, StoredSteerState>();
  const finishedRuns: Array<{
    readonly runId: string;
    readonly contextKey: string;
    readonly terminal: WireRunTerminal;
  }> = [];
  const recentlyUsedKeys: string[] = [];

  for (const spec of agents) {
    const ref: ExecutionContextRef = {
      kind: "meta",
      agentId: spec.agentId,
      roomId: spec.roomId,
    };
    const wireRef = {
      kind: "meta" as const,
      agent_id: spec.agentId,
      room_id: spec.roomId,
    };
    const contextKey = encodeExecutionContextRef(ref);
    recentlyUsedKeys.push(contextKey);
    baseState.putConfig({
      agent_id: spec.agentId,
      tenant_id: TENANT_ID,
      actor_id: `actor-${spec.agentId}`,
      configuration_revision: "1",
      runtime_configuration_revision: "1",
      content_hash: `hash-${spec.agentId}`,
      permission_review: false,
      agent: {
        name: `Agent ${spec.agentId}`,
        instructions: "Respond concisely.",
      },
      runtime: {
        type: "local",
        model: spec.model,
        placement: {
          computer_id: COMPUTER_ID,
          tenant_id: TENANT_ID,
          owner_actor_id: OWNER_ACTOR_ID,
          runtime_type: spec.runtimeType,
          workspace_grant_id: GRANT_ID,
          assignment_revision: "1",
        },
      },
      resources: { skills: [], mcp_servers: [] },
    });
    const ensured = await baseState.client.ensureContext({
      ref: wireRef,
      target_residency: spec.initialResidency,
    });
    storedContexts.set(contextKey, structuredClone(ensured.context));
    if (spec.queuedRunId) {
      runs.set(spec.queuedRunId, {
        runId: spec.queuedRunId,
        contextKey,
        status: "queued",
        attemptCount: 0,
        initialInputIds: [`msg-${spec.queuedRunId}`],
        payload: {
          messageId: `msg-${spec.queuedRunId}`,
          rawMessage: `Queued prompt for ${spec.agentId}`,
          segments: [
            { type: "text", content: `Queued prompt for ${spec.agentId}` },
          ],
        },
      });
    }
    if (spec.steerGroupId) {
      steers.set(spec.steerGroupId, {
        groupId: spec.steerGroupId,
        inputId: `input-${spec.steerGroupId}`,
        contextKey,
        settled: false,
        payload: {
          messageId: `msg-${spec.steerGroupId}`,
          rawMessage: `Steered prompt for ${spec.agentId}`,
          segments: [
            { type: "text", content: `Steered prompt for ${spec.agentId}` },
          ],
        },
      });
    }
  }

  const waitingKeys = (): string[] => {
    const waiting = new Set<string>();
    for (const run of runs.values()) {
      if (run.status === "queued") waiting.add(run.contextKey);
    }
    for (const steer of steers.values()) {
      if (!steer.settled) waiting.add(steer.contextKey);
    }
    return [...waiting];
  };

  let nextEnqueuedRunSeq = 1;
  const client: TeamHubRuntimeStateClient = new Proxy(baseState.client, {
    get(target, property, receiver) {
      if (property === "startEpoch") {
        return async () => ({
          interrupted_run_ids: [],
          waiting_context_keys: waitingKeys(),
        });
      }
      if (property === "listRecentlyUsedContexts") {
        return async () => [...recentlyUsedKeys];
      }
      if (property === "listWaitingContexts") {
        return async () => {
          waitingScans += 1;
          return waitingKeys();
        };
      }
      if (property === "getContext") {
        return async (contextKey: string) => {
          const context = storedContexts.get(contextKey);
          if (!context) {
            throw Object.assign(
              new Error(`Execution Context ${contextKey} was not found`),
              { status: 404 as const },
            );
          }
          return structuredClone(context);
        };
      }
      if (property === "listContexts") {
        return async (agentId?: string) =>
          [...storedContexts.values()]
            .filter((context) => !agentId || context.ref.agent_id === agentId)
            .map((context) => structuredClone(context));
      }
      if (property === "setContextResidency") {
        return async (
          body: Parameters<TeamHubRuntimeStateClient["setContextResidency"]>[0],
        ) => {
          residencyWrites.push({
            contextKey: body.context_key,
            targetResidency: body.target_residency,
          });
          const current = storedContexts.get(body.context_key);
          if (!current) {
            throw Object.assign(
              new Error(`Execution Context ${body.context_key} was not found`),
              { status: 404 as const },
            );
          }
          if (current.state_revision !== body.expected_revision) {
            conflictCount += 1;
            throw Object.assign(
              new Error("Execution Context revision conflict"),
              { status: 409 as const },
            );
          }
          const updated: RuntimeContext = {
            ...current,
            target_residency: body.target_residency,
            state_revision: (BigInt(current.state_revision) + 1n).toString(),
          };
          storedContexts.set(body.context_key, updated);
          return structuredClone(updated);
        };
      }
      if (property === "getWorkState") {
        return async (contextKey: string) => {
          const hasQueuedRuns = [...runs.values()].some(
            (run) => run.contextKey === contextKey && run.status === "queued",
          );
          const pendingSteers = [...steers.values()].filter(
            (steer) => steer.contextKey === contextKey && !steer.settled,
          );
          return {
            has_queued_runs: hasQueuedRuns,
            has_pending_work: hasQueuedRuns || pendingSteers.length > 0,
            ...(pendingSteers.length > 0
              ? {
                  message_steers: pendingSteers.map((steer) => ({
                    input_id: steer.inputId,
                    steer_group_id: steer.groupId,
                    payload: steer.payload,
                  })),
                }
              : {}),
          };
        };
      }
      if (property === "enqueueSteer") {
        return async (
          body: Parameters<TeamHubRuntimeStateClient["enqueueSteer"]>[0],
        ) => {
          const steer = steers.get(body.group_id);
          if (!steer) {
            throw new Error(`Steer ${body.group_id} not found`);
          }
          steer.settled = true;
          bumpContextRevision(body.context_key);
          const runId = `run-from-${body.group_id}-${nextEnqueuedRunSeq++}`;
          runs.set(runId, {
            runId,
            contextKey: body.context_key,
            status: "queued",
            attemptCount: 0,
            initialInputIds: [steer.payload.messageId],
            payload: steer.payload,
          });
          return { run_id: runId };
        };
      }
      if (property === "claimRun") {
        return async (
          body: Parameters<TeamHubRuntimeStateClient["claimRun"]>[0],
        ) => {
          const next = [...runs.values()].find(
            (run) =>
              run.contextKey === body.context_key && run.status === "queued",
          );
          if (!next) {
            return { claimed: false as const };
          }
          next.status = "running";
          next.attemptCount += 1;
          bumpContextRevision(body.context_key);
          return {
            claimed: true as const,
            run: {
              run_id: next.runId,
              attempt_count: next.attemptCount,
              inputs: [
                {
                  input_id: `input-${next.runId}`,
                  payload: next.payload,
                },
              ],
            },
          };
        };
      }
      if (property === "finishRun") {
        return async (
          body: Parameters<TeamHubRuntimeStateClient["finishRun"]>[0],
        ) => {
          const run = runs.get(body.run_id);
          if (!run) throw new Error(`Run ${body.run_id} not found`);
          run.status =
            body.terminal.type === "succeeded"
              ? "succeeded"
              : body.terminal.type === "canceled"
                ? "canceled"
                : "failed";
          run.terminal = body.terminal;
          bumpContextRevision(body.context_key);
          finishedRuns.push({
            runId: body.run_id,
            contextKey: body.context_key,
            terminal: body.terminal,
          });
          let session;
          if (body.session) {
            session = await target.checkpointSession({
              context_key: body.context_key,
              epoch: body.epoch,
              checkpoint: body.session,
            });
            bumpContextRevision(body.context_key);
          }
          return {
            run: {
              run_id: run.runId,
              status: run.status,
              attempt_count: run.attemptCount,
              initial_input_ids: [...run.initialInputIds],
              steer_input_ids: [],
              terminal: run.terminal,
            },
            ...(session ? { session } : {}),
          };
        };
      }
      if (property === "getRun") {
        return async (_contextKey: string, runId: string) => {
          const run = runs.get(runId);
          if (!run) {
            throw Object.assign(new Error(`Run ${runId} not found`), {
              status: 404,
            });
          }
          return {
            run_id: run.runId,
            status: run.status,
            attempt_count: run.attemptCount,
            initial_input_ids: [...run.initialInputIds],
            steer_input_ids: [],
            ...(run.terminal ? { terminal: run.terminal } : {}),
          };
        };
      }
      if (property === "getRunReplyStatus") {
        return async () => ({ replied: true });
      }
      return Reflect.get(target, property, receiver);
    },
  });

  const gateway = createTestRunnerGateway({
    heartbeatIntervalMs: 60_000,
    heartbeatTimeoutMs: 600_000,
    localComputerReconnectWaitMs: 0,
    contextContent: {
      publicOrigin: "https://agent.example.test",
      signingKey: "issue-1999-test-signing-key-0123456789",
    },
  });

  const registry = testRegistryOf(gateway);
  for (const spec of agents) {
    registry.place(
      COMPUTER_ID,
      testRunnerPlacement({
        agentId: spec.agentId,
        tenantId: TENANT_ID,
        ownerActorId: OWNER_ACTOR_ID,
        runtimeType: spec.runtimeType,
        model: spec.model,
        workspaceGrantId: GRANT_ID,
        assignmentRevision: 1,
      }),
    );
  }

  const operationStarts: RecordedOperationStart[] = [];
  const connectionRef: { current?: RunnerGatewayConnection } = {};
  const pendingEnsures: Array<
    Extract<AgentToDaemonEnvelope, { readonly type: "agent_runner.ensure" }>
  > = [];
  const acknowledgeEnsure = (
    envelope: Extract<
      AgentToDaemonEnvelope,
      { readonly type: "agent_runner.ensure" }
    >,
  ): void => {
    const activeConnection = connectionRef.current;
    if (!activeConnection) {
      pendingEnsures.push(envelope);
      return;
    }
    queueMicrotask(() => {
      void activeConnection.receive({
        type: "agent_runner.state",
        state: "ready",
        protocol_version: envelope.protocol_version,
        command_id: envelope.command_id,
        runner_id: envelope.runner_id,
        tenant_id: envelope.tenant_id,
        registration_id: envelope.registration_id,
        assignment_revision: envelope.assignment_revision,
        agent_id: envelope.agent_id,
        connection_epoch: envelope.connection_epoch,
        runner_revision: envelope.runner_revision,
        runner_pid: 4242,
      });
    });
  };
  const peer: RunnerGatewayPeer = {
    async send(envelope: AgentToDaemonEnvelope): Promise<void> {
      if (envelope.type === "agent_runner.ensure") {
        acknowledgeEnsure(envelope);
        return;
      }
      if (envelope.type === "operation.start") {
        const start: OperationStart = envelope;
        operationStarts.push({
          operationId: start.operation_id,
          contextKey: start.execution_context_key,
          runtimeType: start.runtime_type,
          ...(start.request.runtime.model
            ? { model: start.request.runtime.model }
            : {}),
          runId: start.request.run_context.execution_run_ref,
        });
        queueMicrotask(() => {
          const activeConnection = connectionRef.current;
          if (!activeConnection) return;
          void (async () => {
            const finalResponse = `Completed on ${start.runtime_type}`;
            await activeConnection.receive(
              runnerOperationEvent(start, 1, {
                type: "operation.accepted",
                command_id: start.command_id,
                runner_pid: 4242,
              }),
            );
            await activeConnection.receive(
              runnerOperationEvent(start, 2, {
                type: "operation.event",
                event: {
                  type: "run.started",
                  turn_id: `turn-${start.operation_id}`,
                  session: {
                    threadId: `thread-${start.execution_context_key}`,
                  },
                },
              }),
            );
            await activeConnection.receive(
              runnerOperationEvent(start, 3, {
                type: "operation.event",
                event: {
                  type: "message.delta",
                  message_id: `reply-${start.operation_id}`,
                  delta: finalResponse,
                },
              }),
            );
            await activeConnection.receive(
              runnerOperationEvent(start, 4, {
                type: "operation.completed",
                result: {
                  type: "run",
                  final_response: finalResponse,
                  session: {
                    threadId: `thread-${start.execution_context_key}`,
                  },
                },
              }),
            );
          })();
        });
      }
    },
    close() {},
  };

  const initialDiagnostics = makeDiagnostics({
    codexReady: true,
    antigravityStatus: "error",
  });
  const connection = await gateway.acceptConnection(
    {
      runnerId: COMPUTER_ID,
      credentialGeneration: 0,
      tenantOwners: [{ tenantId: TENANT_ID, ownerActorId: OWNER_ACTOR_ID }],
    },
    makeHello(initialDiagnostics),
    peer,
  );
  connectionRef.current = connection;
  for (const pending of pendingEnsures.splice(0)) {
    acknowledgeEnsure(pending);
  }
  await flushIO(4);
  expect(gateway.isLocalComputerExecutionReady(COMPUTER_ID)).toBe(true);
  expect(gateway.isLocalRuntimeExecutionReady(COMPUTER_ID, "codex")).toBe(true);
  expect(gateway.isLocalRuntimeExecutionReady(COMPUTER_ID, "antigravity")).toBe(
    false,
  );

  const localMcpRelay: LocalMcpRelayRegistrar = {
    register: () => [],
    rebind: () => {},
    revoke: () => {},
  };

  const application = createAgentManagerApplication({
    identityResolver: {
      resolveIdentity: async (agentId) => ({
        actorId: `actor-${agentId}`,
        agentType: "general",
        sponsor: { actorId: OWNER_ACTOR_ID, displayName: "Alice" },
      }),
    },
    stateBackend: { kind: "teamhub", client },
    contextHost: await createAgentContextHost({ rootPath: root }),
    runnerGateway: gateway,
    contextViewSessions: createContextViewSessions(),
    localMcpRelay,
  });

  let diagnosticsRevision = 1;
  const sendHeartbeat = async (): Promise<void> => {
    await connection.receive({
      type: "runner.heartbeat",
      protocol_version: "2",
      runner_id: COMPUTER_ID,
      sent_at: new Date().toISOString(),
      active_operation_ids: [],
    });
  };
  const sendDiagnostics = async (
    diagnostics: RunnerHello["runtime_diagnostics"],
  ): Promise<void> => {
    diagnosticsRevision += 1;
    await connection.receive({
      type: "runner.runtime_diagnostics",
      protocol_version: "2",
      runner_id: COMPUTER_ID,
      sent_at: new Date().toISOString(),
      revision: diagnosticsRevision,
      runtime_diagnostics: diagnostics,
    });
  };

  const cleanup = async () => {
    try {
      await application.agentManager.close();
      await application.closeRuntimeHosts();
    } finally {
      connection.disconnect();
      gateway.close();
      logSpy.mockRestore();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
      setAgentLogOptions();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  };

  return {
    application,
    gateway,
    client,
    logs,
    residencyWrites,
    operationStarts,
    finishedRuns,
    runs,
    steers,
    conflictCount: () => conflictCount,
    waitingScans: () => waitingScans,
    waitingKeys,
    sendHeartbeat,
    sendDiagnostics,
    cleanup,
  };
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  try {
    await Promise.all(cleanups.splice(0).map((fn) => fn()));
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
    setAgentLogOptions();
    vi.unstubAllEnvs();
  }
});

describe("Issue #1999 isolated E2E regression: per-runtime readiness isolation", () => {
  it("scenario 1: handles >94s delayed runtime readiness without residency storms, clobbers, or drops, and delivers queued/steered inputs exact-once", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const agents: AgentSpec[] = [
      {
        agentId: "agent-codex-idle-1",
        roomId: "room-codex-1",
        runtimeType: "codex",
        model: "codex-default",
        initialResidency: "suspended",
      },
      {
        agentId: "agent-codex-idle-2",
        roomId: "room-codex-2",
        runtimeType: "codex",
        model: "codex-default",
        initialResidency: "suspended",
      },
      {
        agentId: "agent-codex-queued",
        roomId: "room-codex-3",
        runtimeType: "codex",
        model: "codex-default",
        initialResidency: "active",
        queuedRunId: "run-codex-1",
      },
      {
        agentId: "agent-ag-idle-1",
        roomId: "room-ag-1",
        runtimeType: "antigravity",
        model: ANTIGRAVITY_MODEL,
        initialResidency: "suspended",
      },
      {
        agentId: "agent-ag-idle-2",
        roomId: "room-ag-2",
        runtimeType: "antigravity",
        model: ANTIGRAVITY_MODEL,
        initialResidency: "suspended",
      },
      {
        agentId: "agent-ag-idle-3",
        roomId: "room-ag-3",
        runtimeType: "antigravity",
        model: ANTIGRAVITY_MODEL,
        initialResidency: "suspended",
      },
      {
        agentId: "agent-ag-idle-4",
        roomId: "room-ag-4",
        runtimeType: "antigravity",
        model: ANTIGRAVITY_MODEL,
        initialResidency: "suspended",
      },
      {
        agentId: "agent-ag-queued",
        roomId: "room-ag-5",
        runtimeType: "antigravity",
        model: ANTIGRAVITY_MODEL,
        initialResidency: "active",
        queuedRunId: "run-ag-1",
      },
      {
        agentId: "agent-ag-steered",
        roomId: "room-ag-6",
        runtimeType: "antigravity",
        model: ANTIGRAVITY_MODEL,
        initialResidency: "active",
        steerGroupId: "steer-ag-1",
      },
    ];
    const h = await createIsolatedHarness(agents);
    cleanups.push(h.cleanup);

    const restoreAbort = new AbortController();
    await h.application.startRuntimeState();
    await h.application.agentManager.restore();
    await h.application.restoreRecentlyUsedRuntimeContexts(restoreAbort.signal);
    await waitUntil(
      () => h.finishedRuns.some((entry) => entry.runId === "run-codex-1"),
      "codex queued run completes",
    );
    await flushIO(4);

    const refOf = (agentId: string, roomId: string): ExecutionContextRef => ({
      kind: "meta",
      agentId,
      roomId,
    });
    const agIdleKeys = [
      encodeExecutionContextRef(refOf("agent-ag-idle-1", "room-ag-1")),
      encodeExecutionContextRef(refOf("agent-ag-idle-2", "room-ag-2")),
      encodeExecutionContextRef(refOf("agent-ag-idle-3", "room-ag-3")),
      encodeExecutionContextRef(refOf("agent-ag-idle-4", "room-ag-4")),
    ];
    const agQueuedRef = refOf("agent-ag-queued", "room-ag-5");
    const agQueuedKey = encodeExecutionContextRef(agQueuedRef);
    const agSteeredRef = refOf("agent-ag-steered", "room-ag-6");
    const agSteeredKey = encodeExecutionContextRef(agSteeredRef);

    // 1. Codex is unblocked immediately: idle contexts active, queued Run completes exact-once.
    expect(
      await h.application.agentManager.getContextStatus(
        refOf("agent-codex-idle-1", "room-codex-1"),
      ),
    ).toBe("active");
    expect(
      await h.application.agentManager.getContextStatus(
        refOf("agent-codex-idle-2", "room-codex-2"),
      ),
    ).toBe("active");
    expect(
      h.finishedRuns.filter((entry) => entry.runId === "run-codex-1"),
    ).toEqual([
      expect.objectContaining({
        runId: "run-codex-1",
        terminal: expect.objectContaining({ type: "succeeded" }),
      }),
    ]);
    expect(
      h.operationStarts.filter((op) => op.runtimeType === "codex"),
    ).toHaveLength(1);

    // 2. Idle Antigravity contexts are parked cleanly with zero residency writes.
    for (const key of agIdleKeys) {
      expect(
        h.residencyWrites.filter((write) => write.contextKey === key),
      ).toHaveLength(0);
    }

    // 3. Presence preparation and a second restart-restore pass must NOT clobber
    //    queued/steered Antigravity contexts back to suspended or wipe deferred recovery.
    h.application.prepareRuntimeContextForPresence(agQueuedKey);
    h.application.prepareRuntimeContextForPresence(agSteeredKey);
    await flushIO(4);
    expect(
      h.residencyWrites.filter(
        (write) =>
          (write.contextKey === agQueuedKey ||
            write.contextKey === agSteeredKey) &&
          write.targetResidency === "suspended",
      ),
    ).toHaveLength(0);

    // 4. Advance past the old 90s-94s cliff to T=120s with healthy heartbeats and an
    //    unrelated runtime (pi) becoming ready at T=60s.
    for (let elapsed = 15_000; elapsed <= 105_000; elapsed += 15_000) {
      await vi.advanceTimersByTimeAsync(15_000);
      await h.sendHeartbeat();
      if (elapsed === 60_000) {
        await h.sendDiagnostics(
          makeDiagnostics({
            codexReady: true,
            antigravityStatus: "error",
            piReady: true,
          }),
        );
      }
      await flushIO(4);
    }
    await vi.advanceTimersByTimeAsync(15_000);
    await h.sendHeartbeat();
    await flushIO(4);

    // Verify positive log capture: initial restart restore parked Antigravity as runtime_unavailable.
    expect(
      h.logs.find(
        (entry) => entry.event === "manager.restart_restore_completed",
      )?.fields,
    ).toMatchObject({
      restoredCount: 2,
      offlineCount: 6,
      runtimeUnavailableCount: 6,
      failedCount: 0,
    });
    // Still zero restart_restore_failed, zero HTTP 409, zero idle Antigravity residency churn,
    // and zero clobbering of queued/steered Antigravity contexts to suspended.
    expect(
      h.logs.filter(
        (entry) => entry.event === "manager.restart_restore_failed",
      ),
    ).toHaveLength(0);
    expect(h.conflictCount()).toBe(0);
    for (const key of agIdleKeys) {
      expect(
        h.residencyWrites.filter((write) => write.contextKey === key),
      ).toHaveLength(0);
    }
    expect(
      h.residencyWrites.filter(
        (write) =>
          (write.contextKey === agQueuedKey ||
            write.contextKey === agSteeredKey) &&
          write.targetResidency === "suspended",
      ),
    ).toHaveLength(0);

    // 5. At T=120s (>94s), Antigravity becomes ready.
    const scansBeforeRecovery = h.waitingScans();
    await h.sendDiagnostics(
      makeDiagnostics({
        codexReady: true,
        antigravityStatus: "ready",
        piReady: true,
      }),
    );
    await waitUntil(async () => {
      const idleStatuses = await Promise.all(
        agIdleKeys.map((_, idx) =>
          h.application.agentManager.getContextStatus(
            refOf(`agent-ag-idle-${idx + 1}`, `room-ag-${idx + 1}`),
          ),
        ),
      );
      const agFinished = h.finishedRuns.filter(
        (entry) =>
          entry.contextKey === agQueuedKey || entry.contextKey === agSteeredKey,
      );
      return (
        idleStatuses.every((status) => status === "active") &&
        agFinished.length === 2
      );
    }, "antigravity idle contexts restored and queued/steered runs completed");
    await flushIO(4);

    // All 4 idle Antigravity contexts restore immediately and exact-once (each writes active once).
    for (const [idx, key] of agIdleKeys.entries()) {
      expect(
        await h.application.agentManager.getContextStatus(
          refOf(`agent-ag-idle-${idx + 1}`, `room-ag-${idx + 1}`),
        ),
      ).toBe("active");
      expect(
        h.residencyWrites.filter(
          (write) =>
            write.contextKey === key && write.targetResidency === "active",
        ),
      ).toHaveLength(1);
    }

    // Queued & steered Antigravity inputs activate immediately via ready event (no scan wait)
    // and deliver exact-once on Antigravity without switching model or runtime.
    expect(h.waitingScans()).toBe(scansBeforeRecovery);
    const agStarts = h.operationStarts.filter(
      (op) => op.runtimeType === "antigravity",
    );
    expect(agStarts).toHaveLength(2);
    expect(agStarts.map((op) => op.contextKey).sort()).toEqual(
      [agQueuedKey, agSteeredKey].sort(),
    );
    for (const op of agStarts) {
      expect(op.runtimeType).toBe("antigravity");
      expect(op.model).toBe(ANTIGRAVITY_MODEL);
    }
    expect(
      h.finishedRuns.filter(
        (entry) =>
          entry.contextKey === agQueuedKey || entry.contextKey === agSteeredKey,
      ),
    ).toHaveLength(2);
    expect(h.waitingKeys()).toEqual([]);
    expect(
      h.logs.filter(
        (entry) => entry.event === "manager.restart_restore_failed",
      ),
    ).toHaveLength(0);
    expect(
      h.logs.filter(
        (entry) =>
          entry.event === "manager.restart_restore_deferred_restored" &&
          entry.fields.restoredCount === 4 &&
          entry.fields.failedCount === 0,
      ),
    ).toHaveLength(1);

    restoreAbort.abort();
  });

  it("scenario 2: bounds retries on continuous unavailability, fails queued and steered runs once with structured cause, and halts RunWakeDispatcher re-wakes", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const agents: AgentSpec[] = [
      {
        agentId: "agent-codex-idle",
        roomId: "room-codex-idle",
        runtimeType: "codex",
        model: "codex-default",
        initialResidency: "suspended",
      },
      {
        agentId: "agent-codex-queued",
        roomId: "room-codex-queued",
        runtimeType: "codex",
        model: "codex-default",
        initialResidency: "active",
        queuedRunId: "run-codex-ok",
      },
      {
        agentId: "agent-ag-idle-1",
        roomId: "room-ag-idle-1",
        runtimeType: "antigravity",
        model: ANTIGRAVITY_MODEL,
        initialResidency: "suspended",
      },
      {
        agentId: "agent-ag-idle-2",
        roomId: "room-ag-idle-2",
        runtimeType: "antigravity",
        model: ANTIGRAVITY_MODEL,
        initialResidency: "suspended",
      },
      {
        agentId: "agent-ag-queued",
        roomId: "room-ag-queued",
        runtimeType: "antigravity",
        model: ANTIGRAVITY_MODEL,
        initialResidency: "active",
        queuedRunId: "run-ag-stuck",
      },
      {
        agentId: "agent-ag-steered",
        roomId: "room-ag-steered",
        runtimeType: "antigravity",
        model: ANTIGRAVITY_MODEL,
        initialResidency: "active",
        steerGroupId: "steer-ag-stuck",
      },
    ];
    const h = await createIsolatedHarness(agents);
    cleanups.push(h.cleanup);

    const restoreAbort = new AbortController();
    await h.application.startRuntimeState();
    await h.application.agentManager.restore();
    await h.application.restoreRecentlyUsedRuntimeContexts(restoreAbort.signal);
    await waitUntil(
      () => h.finishedRuns.some((entry) => entry.runId === "run-codex-ok"),
      "codex queued run completes in scenario 2",
    );
    await flushIO(4);

    const agIdleKeys = [
      encodeExecutionContextRef({
        kind: "meta",
        agentId: "agent-ag-idle-1",
        roomId: "room-ag-idle-1",
      }),
      encodeExecutionContextRef({
        kind: "meta",
        agentId: "agent-ag-idle-2",
        roomId: "room-ag-idle-2",
      }),
    ];
    const agQueuedKey = encodeExecutionContextRef({
      kind: "meta",
      agentId: "agent-ag-queued",
      roomId: "room-ag-queued",
    });
    const agSteeredKey = encodeExecutionContextRef({
      kind: "meta",
      agentId: "agent-ag-steered",
      roomId: "room-ag-steered",
    });

    // Codex succeeds immediately while Antigravity stays continuously unavailable.
    expect(
      await h.application.agentManager.getContextStatus({
        kind: "meta",
        agentId: "agent-codex-idle",
        roomId: "room-codex-idle",
      }),
    ).toBe("active");
    expect(
      h.finishedRuns.filter((entry) => entry.runId === "run-codex-ok"),
    ).toHaveLength(1);

    // Advance 800s (beyond 30+60+120+240+300 = 750s bounded retry budget) with steady heartbeats.
    for (let elapsed = 30_000; elapsed <= 810_000; elapsed += 30_000) {
      await vi.advanceTimersByTimeAsync(30_000);
      await h.sendHeartbeat();
      await flushIO(4);
    }

    // Idle Antigravity contexts stayed quietly parked with zero retries or residency writes.
    for (const key of agIdleKeys) {
      expect(
        h.residencyWrites.filter((write) => write.contextKey === key),
      ).toHaveLength(0);
    }
    expect(
      h.logs.filter(
        (entry) => entry.event === "manager.restart_restore_failed",
      ),
    ).toHaveLength(0);

    // Both queued and steered Antigravity inputs failed exact-once with structured recoverable cause.
    const agFailedRuns = h.finishedRuns.filter(
      (entry) =>
        entry.contextKey === agQueuedKey || entry.contextKey === agSteeredKey,
    );
    expect(agFailedRuns).toHaveLength(2);
    expect(agFailedRuns.map((entry) => entry.contextKey).sort()).toEqual(
      [agQueuedKey, agSteeredKey].sort(),
    );
    for (const failed of agFailedRuns) {
      expect(failed.terminal).toEqual({
        type: "failed",
        error: "Runtime activation failed",
        failure: {
          code: "computer_unavailable",
          runtime_type: "antigravity",
          detail:
            "stage=runtime_admission; code=runtime_not_ready; error=LocalRuntimeAdmissionUnavailableError; status=error; reason=RUNTIME_DIAGNOSTIC_FAILED",
        },
      });
    }

    // No account or model auto-switching ever happened.
    expect(
      h.operationStarts.filter((op) => op.runtimeType === "antigravity"),
    ).toHaveLength(0);
    expect(
      h.operationStarts.filter((op) => op.runtimeType === "codex"),
    ).toHaveLength(1);

    // Waiting contexts list is empty; retry exhaustion suspended both contexts cleanly,
    // and further RunWakeDispatcher scans and time advances do nothing.
    expect(h.waitingKeys()).toEqual([]);
    expect(
      h.logs.filter(
        (entry) =>
          entry.event === "activation.restore_suspended" &&
          entry.fields.reason === "retry_exhausted",
      ),
    ).toHaveLength(2);
    expect(
      h.logs.filter(
        (entry) => entry.event === "runtime.activation.queued_run_failed",
      ),
    ).toHaveLength(2);
    const activationLogsBeforeQuietCheck = h.logs.filter(
      (entry) =>
        entry.event === "activation.started" ||
        entry.event === "activation.restore_deferred" ||
        entry.event === "activation.after_queued_input_failed",
    ).length;
    expect(activationLogsBeforeQuietCheck).toBeGreaterThan(0);
    const residencyWritesBeforeQuietCheck = h.residencyWrites.length;

    await h.application.runWakes!.scanNow();
    await vi.advanceTimersByTimeAsync(300_000);
    await h.sendHeartbeat();
    await h.application.runWakes!.scanNow();
    await flushIO(4);

    expect(
      h.logs.filter(
        (entry) =>
          entry.event === "activation.started" ||
          entry.event === "activation.restore_deferred" ||
          entry.event === "activation.after_queued_input_failed",
      ).length,
    ).toBe(activationLogsBeforeQuietCheck);
    expect(h.residencyWrites.length).toBe(residencyWritesBeforeQuietCheck);

    restoreAbort.abort();
  });
});
