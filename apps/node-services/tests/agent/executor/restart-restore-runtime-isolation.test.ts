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
import { ExecutorRegistry } from "../../../src/agent/executor/registry.js";
import { createContextViewSessions } from "../../../src/agent/executor/activation.js";
import {
  encodeExecutionContextRef,
  type ExecutionContextRef,
} from "../../../src/agent/executor/context-ref.js";
import {
  TeamHubMcpContextResolverError,
  type McpContextResolver,
} from "../../../src/agent/executor/teamhub-context-resolvers.js";
import {
  TeamHubRuntimeStateError,
  type RuntimeContext,
  type TeamHubRuntimeStateClient,
} from "../../../src/agent/executor/teamhub-runtime-state-client.js";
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

type WireRunTerminal = Parameters<
  TeamHubRuntimeStateClient["finishRun"]
>[0]["terminal"];

const COMPUTER_ID = "runner-local";
const TENANT_ID = "tenant-acme";
const OWNER_ACTOR_ID = "actor-alice";
const GRANT_ID = "grant-owner";
const ANTIGRAVITY_MODEL = "gemini-2.5-pro";

type AntigravityDiagnosticState =
  | "ready"
  | "ready_empty_catalog"
  | "error"
  | "authentication_required";

interface RecordedOperationStart {
  readonly operationId: string;
  readonly contextKey: string;
  readonly runtimeType: LocalRuntimeType;
  readonly model?: string;
  readonly runId: string;
  readonly deliveredText: string;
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
  claimId?: string;
  claimEpoch?: string;
  readonly createdAtMs: number;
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
  readonly createdAtMs: number;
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
  /** Steer left by an interrupted previous epoch (converted to queued Run by startEpoch). */
  readonly preRestartSteerGroupId?: string;
}

interface HarnessOptions {
  readonly initialAntigravityStatus?: AntigravityDiagnosticState;
  readonly mcpContextResolver?: McpContextResolver;
  readonly onClaimRun?: (
    body: Parameters<TeamHubRuntimeStateClient["claimRun"]>[0],
    execute: () => ReturnType<TeamHubRuntimeStateClient["claimRun"]>,
  ) => ReturnType<TeamHubRuntimeStateClient["claimRun"]>;
  readonly onFinishRun?: (
    body: Parameters<TeamHubRuntimeStateClient["finishRun"]>[0],
    execute: () => ReturnType<TeamHubRuntimeStateClient["finishRun"]>,
  ) => ReturnType<TeamHubRuntimeStateClient["finishRun"]>;
  readonly onGetContext?: (
    contextKey: string,
    execute: () => ReturnType<TeamHubRuntimeStateClient["getContext"]>,
  ) => ReturnType<TeamHubRuntimeStateClient["getContext"]>;
  readonly onSetContextResidency?: (
    body: Parameters<TeamHubRuntimeStateClient["setContextResidency"]>[0],
    execute: () => ReturnType<TeamHubRuntimeStateClient["setContextResidency"]>,
  ) => ReturnType<TeamHubRuntimeStateClient["setContextResidency"]>;
  readonly onEnsureContext?: (
    body: Parameters<TeamHubRuntimeStateClient["ensureContext"]>[0],
    execute: () => ReturnType<TeamHubRuntimeStateClient["ensureContext"]>,
  ) => ReturnType<TeamHubRuntimeStateClient["ensureContext"]>;
}

const makeDiagnostics = (options: {
  readonly codexReady: boolean;
  readonly antigravityStatus: AntigravityDiagnosticState;
  readonly piReady?: boolean;
}): RunnerHello["runtime_diagnostics"] => {
  const ready: RuntimeDiagnostic["type"][] = [];
  if (options.codexReady) ready.push("codex");
  if (
    options.antigravityStatus === "ready" ||
    options.antigravityStatus === "ready_empty_catalog"
  ) {
    ready.push("antigravity");
  }
  if (options.piReady) ready.push("pi");
  const [codex, claude, pi] = runtimeDiagnostics({ ready });
  const checkedAt = new Date(Date.now()).toISOString();
  if (options.antigravityStatus === "ready") {
    return [
      codex,
      claude,
      pi,
      {
        type: "antigravity",
        status: "ready",
        protocol: "acp",
        checked_at: checkedAt,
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
  if (options.antigravityStatus === "ready_empty_catalog") {
    return [
      codex,
      claude,
      pi,
      {
        type: "antigravity",
        status: "ready",
        protocol: "acp",
        checked_at: checkedAt,
        models: [],
      },
    ];
  }
  if (options.antigravityStatus === "authentication_required") {
    return [
      codex,
      claude,
      pi,
      {
        type: "antigravity",
        status: "authentication_required",
        protocol: "acp",
        checked_at: checkedAt,
        models: [],
        error: {
          code: "RUNTIME_AUTHENTICATION_REQUIRED",
          message: "Antigravity authentication is required",
        },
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
      checked_at: checkedAt,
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

const realSetTimeout = globalThis.setTimeout;

async function flushIO(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

async function waitUntil(
  condition: () => boolean | Promise<boolean>,
  description: string,
  timeoutMs = 5_000,
): Promise<void> {
  for (let i = 0; i < 40; i += 1) {
    if (await condition()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  const maxPolls = Math.max(1, Math.ceil(timeoutMs / 10));
  for (let i = 0; i < maxPolls; i += 1) {
    if (await condition()) return;
    await new Promise<void>((resolve) => realSetTimeout(resolve, 10));
  }
  throw new Error(`Condition not met without timer advance: ${description}`);
}

function deferredSignal() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function createIsolatedHarness(
  agents: readonly AgentSpec[],
  options?: HarnessOptions,
) {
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
    readonly inputIds: readonly string[];
    readonly promptText: string;
    readonly terminal: WireRunTerminal;
  }> = [];
  const recentlyUsedKeys: string[] = [];
  const registrationStatuses = new Map<string, "active" | "updating">();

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
    registrationStatuses.set(spec.agentId, "active");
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
        createdAtMs: Date.now(),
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
    if (spec.preRestartSteerGroupId) {
      steers.set(spec.preRestartSteerGroupId, {
        groupId: spec.preRestartSteerGroupId,
        inputId: `input-${spec.preRestartSteerGroupId}`,
        contextKey,
        createdAtMs: Date.now(),
        settled: false,
        payload: {
          messageId: `msg-${spec.preRestartSteerGroupId}`,
          rawMessage: `Pre-restart steered prompt for ${spec.agentId} [${spec.preRestartSteerGroupId}]`,
          segments: [
            {
              type: "text",
              content: `Pre-restart steered prompt for ${spec.agentId} [${spec.preRestartSteerGroupId}]`,
            },
          ],
        },
      });
    }
  }

  // Mirrors TeamHub's ListAgentContextsWithQueuedWork (used by StartEpoch, no
  // 30s waiting-age threshold).
  const epochQueuedWorkKeys = (): string[] => {
    const waiting = new Set<string>();
    for (const run of runs.values()) {
      if (run.status === "queued") waiting.add(run.contextKey);
    }
    for (const steer of steers.values()) {
      if (!steer.settled) waiting.add(steer.contextKey);
    }
    return [...waiting];
  };

  // Strictly mirrors TeamHub's ListAgentContextsWithWaitingRuns SQL
  // (apps/teamhub/internal/store/queries/agent_context_wakes.sql):
  // - queued runs older than 30s ONLY when no `running` run exists for the context
  // - steering inputs older than 30s
  // - joined against non-terminal contexts with `active` registration status.
  const listWaitingKeysSql = (enforceAgeThreshold = true): string[] => {
    const now = Date.now();
    const runningContextKeys = new Set<string>();
    for (const run of runs.values()) {
      if (run.status === "running") runningContextKeys.add(run.contextKey);
    }
    const waiting = new Set<string>();
    for (const run of runs.values()) {
      if (
        run.status === "queued" &&
        !runningContextKeys.has(run.contextKey) &&
        (!enforceAgeThreshold || now - run.createdAtMs >= 30_000)
      ) {
        waiting.add(run.contextKey);
      }
    }
    for (const steer of steers.values()) {
      if (
        !steer.settled &&
        (!enforceAgeThreshold || now - steer.createdAtMs >= 30_000)
      ) {
        waiting.add(steer.contextKey);
      }
    }
    return [...waiting].filter((contextKey) => {
      const ctx = storedContexts.get(contextKey);
      if (!ctx || ctx.terminal_reason !== undefined) return false;
      const agentId = ctx.ref.agent_id;
      return (registrationStatuses.get(agentId) ?? "active") === "active";
    });
  };

  const runStatusCounts = () => {
    const counts = {
      queued: 0,
      running: 0,
      succeeded: 0,
      failed: 0,
      canceled: 0,
    };
    for (const run of runs.values()) {
      counts[run.status] += 1;
    }
    return counts;
  };

  let nextEnqueuedRunSeq = 1;
  const enqueueRun = (
    contextKey: string,
    runId: string,
    messageId = `msg-${runId}`,
    promptText = `Queued prompt ${runId} [${messageId}]`,
  ): void => {
    runs.set(runId, {
      runId,
      contextKey,
      status: "queued",
      attemptCount: 0,
      createdAtMs: Date.now(),
      initialInputIds: [messageId],
      payload: {
        messageId,
        rawMessage: promptText,
        segments: [{ type: "text", content: promptText }],
      },
    });
    bumpContextRevision(contextKey);
  };

  const addCurrentEpochSteer = (
    contextKey: string,
    groupId: string,
    messageId = `msg-${groupId}`,
    promptText = `Steered prompt ${groupId} [${messageId}]`,
  ): void => {
    steers.set(groupId, {
      groupId,
      inputId: `input-${groupId}`,
      contextKey,
      createdAtMs: Date.now(),
      settled: false,
      payload: {
        messageId,
        rawMessage: promptText,
        segments: [{ type: "text", content: promptText }],
      },
    });
    bumpContextRevision(contextKey);
  };

  const client: TeamHubRuntimeStateClient = new Proxy(baseState.client, {
    get(target, property, receiver) {
      if (property === "startEpoch") {
        // Strictly mirrors TeamHub StartEpoch (epoch.go): settles EVERY
        // pre-existing Message steer from the previous epoch into a queued Run.
        // Current-epoch steers must be inserted AFTER startEpoch via
        // `addCurrentEpochSteer(...)`.
        return async () => {
          for (const steer of steers.values()) {
            if (!steer.settled) {
              steer.settled = true;
              const runId = `run-from-${steer.groupId}-${nextEnqueuedRunSeq++}`;
              runs.set(runId, {
                runId,
                contextKey: steer.contextKey,
                status: "queued",
                attemptCount: 0,
                createdAtMs: steer.createdAtMs,
                initialInputIds: [steer.payload.messageId],
                payload: steer.payload,
              });
              bumpContextRevision(steer.contextKey);
            }
          }
          return {
            interrupted_run_ids: [],
            waiting_context_keys: epochQueuedWorkKeys(),
          };
        };
      }
      if (property === "listRecentlyUsedContexts") {
        return async () => [...recentlyUsedKeys];
      }
      if (property === "listWaitingContexts") {
        return async () => {
          waitingScans += 1;
          return listWaitingKeysSql(true);
        };
      }
      if (property === "ensureContext") {
        return async (
          body: Parameters<TeamHubRuntimeStateClient["ensureContext"]>[0],
        ) => {
          const execute = async () => {
            if (body.ref.kind === "meta") {
              const contextKey = encodeExecutionContextRef({
                kind: "meta",
                agentId: body.ref.agent_id,
                roomId: body.ref.room_id,
              });
              const existing = storedContexts.get(contextKey);
              if (existing) {
                return { created: false, context: structuredClone(existing) };
              }
              const ensured = await target.ensureContext(body);
              storedContexts.set(contextKey, structuredClone(ensured.context));
              return ensured;
            }
            return target.ensureContext(body);
          };
          return options?.onEnsureContext
            ? options.onEnsureContext(body, execute)
            : execute();
        };
      }
      if (property === "getContext") {
        return async (contextKey: string) => {
          const execute = async () => {
            const context = storedContexts.get(contextKey);
            if (!context) {
              throw Object.assign(
                new Error(`Execution Context ${contextKey} was not found`),
                { status: 404 as const },
              );
            }
            return structuredClone(context);
          };
          return options?.onGetContext
            ? options.onGetContext(contextKey, execute)
            : execute();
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
          const execute = async () => {
            residencyWrites.push({
              contextKey: body.context_key,
              targetResidency: body.target_residency,
            });
            const current = storedContexts.get(body.context_key);
            if (!current) {
              throw Object.assign(
                new Error(
                  `Execution Context ${body.context_key} was not found`,
                ),
                { status: 404 as const },
              );
            }
            if (current.state_revision !== body.expected_revision) {
              conflictCount += 1;
              throw new TeamHubRuntimeStateError(
                409,
                "Execution Context revision conflict",
                "AGENT_RUNTIME_CONFLICT",
                false,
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
          return options?.onSetContextResidency
            ? options.onSetContextResidency(body, execute)
            : execute();
        };
      }
      if (property === "deleteContext") {
        return async (
          body: Parameters<TeamHubRuntimeStateClient["deleteContext"]>[0],
        ) => {
          const current = storedContexts.get(body.context_key);
          if (!current) {
            return { deleted: false };
          }
          if (current.state_revision !== body.expected_revision) {
            conflictCount += 1;
            throw new TeamHubRuntimeStateError(
              409,
              "Execution Context revision conflict",
              "AGENT_RUNTIME_CONFLICT",
              false,
            );
          }
          storedContexts.delete(body.context_key);
          return { deleted: true };
        };
      }
      if (property === "getWorkState") {
        return async (contextKey: string) => {
          const nextQueued = [...runs.values()].find(
            (run) => run.contextKey === contextKey && run.status === "queued",
          );
          const hasQueuedRuns = nextQueued !== undefined;
          const pendingSteers = [...steers.values()].filter(
            (steer) => steer.contextKey === contextKey && !steer.settled,
          );
          return {
            has_queued_runs: hasQueuedRuns,
            has_pending_work: hasQueuedRuns || pendingSteers.length > 0,
            ...(nextQueued
              ? {
                  next_queued_run: {
                    run_id: nextQueued.runId,
                    initial_source_ids: [],
                  },
                }
              : {}),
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
            throw Object.assign(new Error(`Steer ${body.group_id} not found`), {
              status: 404,
            });
          }
          steer.settled = true;
          bumpContextRevision(body.context_key);
          const runId = `run-from-${body.group_id}-${nextEnqueuedRunSeq++}`;
          runs.set(runId, {
            runId,
            contextKey: body.context_key,
            status: "queued",
            attemptCount: 0,
            createdAtMs: steer.createdAtMs,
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
          const execute = async () => {
            const ctx = storedContexts.get(body.context_key);
            if (!ctx) {
              throw new TeamHubRuntimeStateError(
                404,
                `Execution Context ${body.context_key} not found`,
                "NOT_FOUND",
                false,
              );
            }
            // Mirrors TeamHub run_session.go:60-61: non-active registration
            // returns 409 Conflict before inspecting running runs.
            if (
              (registrationStatuses.get(ctx.ref.agent_id) ?? "active") !==
              "active"
            ) {
              throw new TeamHubRuntimeStateError(
                409,
                "Agent registration is not active",
                "AGENT_RUNTIME_CONFLICT",
                false,
              );
            }
            // Mirrors TeamHub run_session.go:67-81 claim_id idempotency:
            // a running Run is only returned again for the exact same epoch + claim_id.
            const running = [...runs.values()].find(
              (run) =>
                run.contextKey === body.context_key && run.status === "running",
            );
            if (running) {
              if (
                running.claimEpoch !== body.epoch ||
                running.claimId !== body.claim_id
              ) {
                return { claimed: false as const };
              }
              return {
                claimed: true as const,
                run: {
                  run_id: running.runId,
                  attempt_count: running.attemptCount,
                  continues_context: false,
                  inputs: [
                    {
                      input_id: `input-${running.runId}`,
                      source_kind: "inbox" as const,
                      sequence: "1",
                      status: "handled" as const,
                      created_at: new Date(running.createdAtMs).toISOString(),
                      payload: running.payload,
                    },
                  ],
                },
              };
            }
            const next = [...runs.values()].find(
              (run) =>
                run.contextKey === body.context_key && run.status === "queued",
            );
            if (!next) {
              return { claimed: false as const };
            }
            next.status = "running";
            next.attemptCount += 1;
            next.claimId = body.claim_id;
            next.claimEpoch = body.epoch;
            bumpContextRevision(body.context_key);
            return {
              claimed: true as const,
              run: {
                run_id: next.runId,
                attempt_count: next.attemptCount,
                continues_context: false,
                inputs: [
                  {
                    input_id: `input-${next.runId}`,
                    source_kind: "inbox" as const,
                    sequence: "1",
                    status: "handled" as const,
                    created_at: new Date(next.createdAtMs).toISOString(),
                    payload: next.payload,
                  },
                ],
              },
            };
          };
          return options?.onClaimRun
            ? options.onClaimRun(body, execute)
            : execute();
        };
      }
      if (property === "requeueRun") {
        return async (
          body: Parameters<TeamHubRuntimeStateClient["requeueRun"]>[0],
        ) => {
          const run = runs.get(body.run_id);
          if (!run) {
            throw new TeamHubRuntimeStateError(
              404,
              `Run ${body.run_id} not found`,
              "NOT_FOUND",
              false,
            );
          }
          run.status = "queued";
          delete run.claimId;
          delete run.claimEpoch;
          bumpContextRevision(body.context_key);
          return { ok: true };
        };
      }
      if (property === "finishRun") {
        return async (
          body: Parameters<TeamHubRuntimeStateClient["finishRun"]>[0],
        ) => {
          const execute = async () => {
            const run = runs.get(body.run_id);
            if (!run) throw new Error(`Run ${body.run_id} not found`);
            run.status =
              body.terminal.type === "succeeded"
                ? "succeeded"
                : body.terminal.type === "canceled"
                  ? "canceled"
                  : "failed";
            run.terminal = body.terminal;
            delete run.claimId;
            delete run.claimEpoch;
            bumpContextRevision(body.context_key);
            finishedRuns.push({
              runId: body.run_id,
              contextKey: body.context_key,
              inputIds: [...run.initialInputIds],
              promptText: run.payload.rawMessage,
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
                context_key: run.contextKey,
                status: run.status,
                attempt_count: run.attemptCount,
                initial_input_ids: [...run.initialInputIds],
                steer_input_ids: [],
                terminal: run.terminal,
              },
              ...(session ? { session } : {}),
            };
          };
          return options?.onFinishRun
            ? options.onFinishRun(body, execute)
            : execute();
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
        const deliveredText =
          start.request.kind === "run.start" ? start.request.input.text : "";
        operationStarts.push({
          operationId: start.operation_id,
          contextKey: start.execution_context_key,
          runtimeType: start.runtime_type,
          ...(start.request.runtime.model
            ? { model: start.request.runtime.model }
            : {}),
          runId: start.request.run_context.execution_run_ref,
          deliveredText,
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

  const initialAntigravityStatus = options?.initialAntigravityStatus ?? "error";
  const initialDiagnostics = makeDiagnostics({
    codexReady: true,
    antigravityStatus: initialAntigravityStatus,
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
    initialAntigravityStatus === "ready",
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
    ...(options?.mcpContextResolver
      ? { mcpContextResolver: options.mcpContextResolver }
      : {}),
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
    storedContexts,
    registrationStatuses,
    enqueueRun,
    addCurrentEpochSteer,
    runStatusCounts,
    conflictCount: () => conflictCount,
    waitingScans: () => waitingScans,
    waitingKeys: () => listWaitingKeysSql(false),
    waitingScanKeys: () => listWaitingKeysSql(true),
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

const refOf = (agentId: string, roomId: string): ExecutionContextRef => ({
  kind: "meta",
  agentId,
  roomId,
});

describe("Issue #1999 isolated E2E regression: per-runtime readiness isolation", () => {
  it("scenario 1: handles >94s delayed runtime readiness without residency storms, clobbers, or drops, and delivers every Codex and Antigravity queued/steered input exact-once", async () => {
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
        agentId: "agent-codex-steered",
        roomId: "room-codex-4",
        runtimeType: "codex",
        model: "codex-default",
        initialResidency: "active",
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
        agentId: "agent-ag-pre-steered",
        roomId: "room-ag-6",
        runtimeType: "antigravity",
        model: ANTIGRAVITY_MODEL,
        initialResidency: "active",
        preRestartSteerGroupId: "steer-ag-pre",
      },
      {
        agentId: "agent-ag-steered",
        roomId: "room-ag-7",
        runtimeType: "antigravity",
        model: ANTIGRAVITY_MODEL,
        initialResidency: "active",
      },
    ];
    const h = await createIsolatedHarness(agents);
    cleanups.push(h.cleanup);

    const codexSteeredKey = encodeExecutionContextRef(
      refOf("agent-codex-steered", "room-codex-4"),
    );
    const agSteeredKey = encodeExecutionContextRef(
      refOf("agent-ag-steered", "room-ag-7"),
    );

    const restoreAbort = new AbortController();
    await h.application.startRuntimeState();
    // Insert current-epoch steers AFTER startEpoch (strictly matching TeamHub
    // StartEpoch semantics where all pre-epoch steers become queued Runs).
    h.addCurrentEpochSteer(
      codexSteeredKey,
      "steer-codex-1",
      "msg-steer-codex-1",
      "Current-epoch Codex steer [msg-steer-codex-1]",
    );
    h.addCurrentEpochSteer(
      agSteeredKey,
      "steer-ag-current",
      "msg-steer-ag-current",
      "Current-epoch Antigravity steer [msg-steer-ag-current]",
    );
    await h.application.agentManager.restore();
    await h.application.restoreRecentlyUsedRuntimeContexts(restoreAbort.signal);
    await waitUntil(
      () =>
        h.finishedRuns.some((entry) =>
          entry.inputIds.includes("msg-run-codex-1"),
        ) &&
        h.finishedRuns.some((entry) =>
          entry.inputIds.includes("msg-steer-codex-1"),
        ),
      "codex queued and steered runs complete",
    );
    await flushIO(4);

    const agIdleKeys = [
      encodeExecutionContextRef(refOf("agent-ag-idle-1", "room-ag-1")),
      encodeExecutionContextRef(refOf("agent-ag-idle-2", "room-ag-2")),
      encodeExecutionContextRef(refOf("agent-ag-idle-3", "room-ag-3")),
      encodeExecutionContextRef(refOf("agent-ag-idle-4", "room-ag-4")),
    ];
    const agQueuedKey = encodeExecutionContextRef(
      refOf("agent-ag-queued", "room-ag-5"),
    );
    const agPreSteeredKey = encodeExecutionContextRef(
      refOf("agent-ag-pre-steered", "room-ag-6"),
    );

    // 1. Codex is unblocked immediately: idle active, both queued and steered inputs succeed exact-once with real delivered prompt content.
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
    const codexExpectedDeliveries = [
      {
        inputId: "msg-run-codex-1",
        expectedText: "Queued prompt for agent-codex-queued",
      },
      {
        inputId: "msg-steer-codex-1",
        expectedText: "Current-epoch Codex steer [msg-steer-codex-1]",
      },
    ];
    for (const { inputId, expectedText } of codexExpectedDeliveries) {
      expect(
        h.finishedRuns.filter((entry) => entry.inputIds.includes(inputId)),
      ).toEqual([
        expect.objectContaining({
          inputIds: [inputId],
          terminal: expect.objectContaining({ type: "succeeded" }),
        }),
      ]);
      expect(
        h.operationStarts.filter(
          (op) =>
            op.runtimeType === "codex" &&
            op.deliveredText.includes(expectedText),
        ),
      ).toHaveLength(1);
    }

    // 2. Idle Antigravity contexts are parked cleanly with zero residency writes.
    for (const key of agIdleKeys) {
      expect(
        h.residencyWrites.filter((write) => write.contextKey === key),
      ).toHaveLength(0);
    }

    // 3. Presence preparation must NOT clobber queued/steered Antigravity contexts back to suspended.
    h.application.prepareRuntimeContextForPresence(agQueuedKey);
    h.application.prepareRuntimeContextForPresence(agPreSteeredKey);
    h.application.prepareRuntimeContextForPresence(agSteeredKey);
    await flushIO(4);
    expect(
      h.residencyWrites.filter(
        (write) =>
          (write.contextKey === agQueuedKey ||
            write.contextKey === agPreSteeredKey ||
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

    expect(
      h.logs.find(
        (entry) => entry.event === "manager.restart_restore_completed",
      )?.fields,
    ).toMatchObject({
      restoredCount: 2,
      offlineCount: 7,
      runtimeUnavailableCount: 7,
      failedCount: 0,
    });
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

    // 5. At T=120s (>94s), Antigravity becomes ready with offered models.
    const scansBeforeRecovery = h.waitingScans();
    await h.sendDiagnostics(
      makeDiagnostics({
        codexReady: true,
        antigravityStatus: "ready",
        piReady: true,
      }),
    );
    const agInputIds = [
      "msg-run-ag-1",
      "msg-steer-ag-pre",
      "msg-steer-ag-current",
    ];
    await waitUntil(async () => {
      const idleStatuses = await Promise.all(
        agIdleKeys.map((_, idx) =>
          h.application.agentManager.getContextStatus(
            refOf(`agent-ag-idle-${idx + 1}`, `room-ag-${idx + 1}`),
          ),
        ),
      );
      return (
        idleStatuses.every((status) => status === "active") &&
        agInputIds.every((id) =>
          h.finishedRuns.some((entry) => entry.inputIds.includes(id)),
        )
      );
    }, "antigravity idle contexts restored and all queued/steered runs completed");
    await flushIO(4);

    // Every idle Antigravity context restores immediately and exact-once.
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

    // Every single Antigravity input ID executes exact-once on Antigravity with real delivered prompt content and without model switch.
    expect(h.waitingScans()).toBe(scansBeforeRecovery);
    const agExpectedDeliveries = [
      {
        inputId: "msg-run-ag-1",
        expectedText: "Queued prompt for agent-ag-queued",
      },
      {
        inputId: "msg-steer-ag-pre",
        expectedText:
          "Pre-restart steered prompt for agent-ag-pre-steered [steer-ag-pre]",
      },
      {
        inputId: "msg-steer-ag-current",
        expectedText: "Current-epoch Antigravity steer [msg-steer-ag-current]",
      },
    ];
    for (const { inputId, expectedText } of agExpectedDeliveries) {
      const startsForInput = h.operationStarts.filter((op) =>
        op.deliveredText.includes(expectedText),
      );
      expect(startsForInput).toEqual([
        expect.objectContaining({
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
        }),
      ]);
      const finishesForInput = h.finishedRuns.filter((entry) =>
        entry.inputIds.includes(inputId),
      );
      expect(finishesForInput).toEqual([
        expect.objectContaining({
          inputIds: [inputId],
          terminal: expect.objectContaining({ type: "succeeded" }),
        }),
      ]);
    }
    expect(h.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 5,
      failed: 0,
      canceled: 0,
    });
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

  it("scenario 2: bounds retries on continuous unavailability, fails every Antigravity queued/steered input once with structured cause while Codex queued/steered remain unblocked", async () => {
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
        agentId: "agent-codex-steered",
        roomId: "room-codex-steered",
        runtimeType: "codex",
        model: "codex-default",
        initialResidency: "active",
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
        agentId: "agent-ag-pre-steered",
        roomId: "room-ag-pre-steered",
        runtimeType: "antigravity",
        model: ANTIGRAVITY_MODEL,
        initialResidency: "active",
        preRestartSteerGroupId: "steer-ag-pre-stuck",
      },
      {
        agentId: "agent-ag-steered",
        roomId: "room-ag-steered",
        runtimeType: "antigravity",
        model: ANTIGRAVITY_MODEL,
        initialResidency: "active",
      },
    ];
    const h = await createIsolatedHarness(agents);
    cleanups.push(h.cleanup);

    const codexSteeredKey = encodeExecutionContextRef(
      refOf("agent-codex-steered", "room-codex-steered"),
    );
    const agSteeredKey = encodeExecutionContextRef(
      refOf("agent-ag-steered", "room-ag-steered"),
    );

    const restoreAbort = new AbortController();
    await h.application.startRuntimeState();
    h.addCurrentEpochSteer(
      codexSteeredKey,
      "steer-codex-ok",
      "msg-steer-codex-ok",
      "Scenario 2 Codex steer [msg-steer-codex-ok]",
    );
    h.addCurrentEpochSteer(
      agSteeredKey,
      "steer-ag-current-stuck",
      "msg-steer-ag-current-stuck",
      "Scenario 2 Antigravity steer [msg-steer-ag-current-stuck]",
    );
    await h.application.agentManager.restore();
    await h.application.restoreRecentlyUsedRuntimeContexts(restoreAbort.signal);
    await waitUntil(
      () =>
        h.finishedRuns.some((entry) =>
          entry.inputIds.includes("msg-run-codex-ok"),
        ) &&
        h.finishedRuns.some((entry) =>
          entry.inputIds.includes("msg-steer-codex-ok"),
        ),
      "codex queued and steered runs complete in scenario 2",
    );
    await flushIO(4);

    // Codex idle, queued, and steered all succeed exact-once with real delivered prompts.
    expect(
      await h.application.agentManager.getContextStatus(
        refOf("agent-codex-idle", "room-codex-idle"),
      ),
    ).toBe("active");
    for (const { inputId, expectedText } of [
      {
        inputId: "msg-run-codex-ok",
        expectedText: "Queued prompt for agent-codex-queued",
      },
      {
        inputId: "msg-steer-codex-ok",
        expectedText: "Scenario 2 Codex steer [msg-steer-codex-ok]",
      },
    ]) {
      expect(
        h.finishedRuns.filter((entry) => entry.inputIds.includes(inputId)),
      ).toEqual([
        expect.objectContaining({
          inputIds: [inputId],
          terminal: expect.objectContaining({ type: "succeeded" }),
        }),
      ]);
      expect(
        h.operationStarts.filter(
          (op) =>
            op.runtimeType === "codex" &&
            op.deliveredText.includes(expectedText),
        ),
      ).toHaveLength(1);
    }

    // Advance 810s (beyond 30+60+120+240+300 = 750s bounded retry budget) with steady heartbeats.
    for (let elapsed = 30_000; elapsed <= 810_000; elapsed += 30_000) {
      await vi.advanceTimersByTimeAsync(30_000);
      await h.sendHeartbeat();
      await flushIO(4);
    }

    const agIdleKeys = [
      encodeExecutionContextRef(refOf("agent-ag-idle-1", "room-ag-idle-1")),
      encodeExecutionContextRef(refOf("agent-ag-idle-2", "room-ag-idle-2")),
    ];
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

    // Every Antigravity input ID failed exact-once with structured recoverable cause.
    const expectedTerminal = {
      type: "failed",
      error: "Runtime activation failed",
      failure: {
        code: "computer_unavailable",
        runtime_type: "antigravity",
        detail:
          "stage=runtime_admission; code=runtime_not_ready; error=LocalRuntimeAdmissionUnavailableError; status=error; reason=RUNTIME_DIAGNOSTIC_FAILED",
      },
    };
    for (const inputId of [
      "msg-run-ag-stuck",
      "msg-steer-ag-pre-stuck",
      "msg-steer-ag-current-stuck",
    ]) {
      expect(
        h.finishedRuns.filter((entry) => entry.inputIds.includes(inputId)),
      ).toEqual([
        expect.objectContaining({
          inputIds: [inputId],
          terminal: expectedTerminal,
        }),
      ]);
      expect(
        h.operationStarts.filter((op) => op.runtimeType === "antigravity"),
      ).toHaveLength(0);
    }

    expect(h.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 2,
      failed: 3,
      canceled: 0,
    });
    expect(
      h.operationStarts.filter((op) => op.runtimeType === "antigravity"),
    ).toHaveLength(0);
    expect(h.waitingKeys()).toEqual([]);
    expect(
      h.logs.filter(
        (entry) =>
          entry.event === "activation.restore_suspended" &&
          entry.fields.reason === "retry_exhausted",
      ),
    ).toHaveLength(3);

    const activationLogsBeforeQuietCheck = h.logs.filter(
      (entry) =>
        entry.event === "activation.started" ||
        entry.event === "activation.restore_deferred" ||
        entry.event === "activation.after_queued_input_failed",
    ).length;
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

  it("P1-1: aborts old retry-exhaustion sweep before killing a newly queued Run when runtime recovers mid-sweep", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const finishGate = deferredSignal();
    const finishStarted = deferredSignal();
    let interceptedRunA = false;

    const agRef = refOf("agent-ag-p1-1", "room-ag-p1-1");
    const agKey = encodeExecutionContextRef(agRef);
    const h = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-p1-1",
          roomId: "room-ag-p1-1",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
          queuedRunId: "run-ag-old-A",
        },
      ],
      {
        onFinishRun: async (body, execute) => {
          if (body.run_id === "run-ag-old-A" && !interceptedRunA) {
            interceptedRunA = true;
            finishStarted.resolve();
            await finishGate.promise;
          }
          return execute();
        },
      },
    );
    cleanups.push(h.cleanup);

    await h.application.startRuntimeState();
    await h.application.agentManager.restore();

    // Advance through the 5 bounded retries (30+60+120+240+300 = 750s) until
    // retry exhaustion starts failing old Run A.
    for (let elapsed = 30_000; elapsed <= 750_000; elapsed += 30_000) {
      await vi.advanceTimersByTimeAsync(30_000);
      await h.sendHeartbeat();
      await flushIO(4);
      if (interceptedRunA) break;
    }
    await finishStarted.promise;

    // While finishRun(A) is in flight, Antigravity recovers AND new Run B arrives!
    await vi.advanceTimersByTimeAsync(1_000);
    await h.sendDiagnostics(
      makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
    );
    h.enqueueRun(agKey, "run-ag-new-B", "msg-run-ag-new-B");
    h.application.runWakes!.wake(agKey, "queued");
    finishGate.resolve();

    await waitUntil(
      () =>
        h.finishedRuns.some((entry) =>
          entry.inputIds.includes("msg-run-ag-new-B"),
        ),
      "new Run B completes on recovered runtime",
    );
    await flushIO(4);

    // Old Run A failed with computer_unavailable, while Run B executed exact-once and succeeded!
    expect(
      h.finishedRuns.filter((entry) => entry.runId === "run-ag-old-A"),
    ).toEqual([
      expect.objectContaining({
        runId: "run-ag-old-A",
        terminal: expect.objectContaining({
          type: "failed",
          failure: expect.objectContaining({ code: "computer_unavailable" }),
        }),
      }),
    ]);
    expect(
      h.finishedRuns.filter((entry) => entry.runId === "run-ag-new-B"),
    ).toEqual([
      expect.objectContaining({
        runId: "run-ag-new-B",
        inputIds: ["msg-run-ag-new-B"],
        terminal: expect.objectContaining({ type: "succeeded" }),
      }),
    ]);
    expect(
      h.operationStarts.filter((op) =>
        op.deliveredText.includes("msg-run-ag-new-B"),
      ),
    ).toEqual([
      expect.objectContaining({
        runtimeType: "antigravity",
        model: ANTIGRAVITY_MODEL,
      }),
    ]);
    expect(h.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 1,
      failed: 1,
      canceled: 0,
    });
    expect(
      h.residencyWrites.filter(
        (write) =>
          write.contextKey === agKey && write.targetResidency === "suspended",
      ),
    ).toHaveLength(0);
    expect(h.waitingKeys()).toEqual([]);
  });

  it("P1-2: treats ready with explicit empty model catalog (models: []) as unavailable until catalog populates without triggering model_not_offered", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const h = await createIsolatedHarness([
      {
        agentId: "agent-ag-idle-empty-cat",
        roomId: "room-ag-idle-empty-cat",
        runtimeType: "antigravity",
        model: ANTIGRAVITY_MODEL,
        initialResidency: "suspended",
      },
      {
        agentId: "agent-ag-queued-empty-cat",
        roomId: "room-ag-queued-empty-cat",
        runtimeType: "antigravity",
        model: ANTIGRAVITY_MODEL,
        initialResidency: "active",
        queuedRunId: "run-ag-empty-cat",
      },
    ]);
    cleanups.push(h.cleanup);

    const restoreAbort = new AbortController();
    await h.application.startRuntimeState();
    await h.application.agentManager.restore();
    await h.application.restoreRecentlyUsedRuntimeContexts(restoreAbort.signal);
    await flushIO(4);

    // At T=120s, Antigravity transitions error -> ready + models: [] (empty catalog).
    await vi.advanceTimersByTimeAsync(120_000);
    await h.sendHeartbeat();
    await h.sendDiagnostics(
      makeDiagnostics({
        codexReady: true,
        antigravityStatus: "ready_empty_catalog",
      }),
    );
    await flushIO(6);

    expect(
      h.gateway.isLocalRuntimeExecutionReady(COMPUTER_ID, "antigravity"),
    ).toBe(false);
    // Queued Run must NOT have been killed with model_not_offered!
    expect(h.finishedRuns).toEqual([]);
    expect(
      h.logs.filter(
        (entry) => entry.event === "manager.restart_restore_failed",
      ),
    ).toHaveLength(0);
    expect(
      await h.application.agentManager.getContextStatus(
        refOf("agent-ag-idle-empty-cat", "room-ag-idle-empty-cat"),
      ),
    ).toBeNull();

    // At T=150s, models populate -> both idle context and queued Run recover exact-once!
    await vi.advanceTimersByTimeAsync(30_000);
    await h.sendHeartbeat();
    await h.sendDiagnostics(
      makeDiagnostics({
        codexReady: true,
        antigravityStatus: "ready",
      }),
    );
    await waitUntil(
      async () =>
        (await h.application.agentManager.getContextStatus(
          refOf("agent-ag-idle-empty-cat", "room-ag-idle-empty-cat"),
        )) === "active" &&
        h.finishedRuns.some((entry) => entry.runId === "run-ag-empty-cat"),
      "idle context restored and queued run completed after catalog populated",
    );
    await flushIO(4);

    expect(
      h.finishedRuns.filter((entry) => entry.runId === "run-ag-empty-cat"),
    ).toEqual([
      expect.objectContaining({
        runId: "run-ag-empty-cat",
        inputIds: ["msg-run-ag-empty-cat"],
        terminal: expect.objectContaining({ type: "succeeded" }),
      }),
    ]);
    expect(
      h.operationStarts.filter((op) =>
        op.deliveredText.includes(
          "Queued prompt for agent-ag-queued-empty-cat",
        ),
      ),
    ).toHaveLength(1);
    expect(h.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 1,
      failed: 0,
      canceled: 0,
    });
    expect(h.waitingKeys()).toEqual([]);

    restoreAbort.abort();
  });

  it("P1-3: preserves claim_id and reconciles before suspending when claimRun commits on TeamHub but its response is lost during failPendingRuns", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const observedClaimIds: string[] = [];
    let droppedResponses = 0;

    const agRef = refOf("agent-ag-p1-3", "room-ag-p1-3");
    const agKey = encodeExecutionContextRef(agRef);
    const h = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-p1-3",
          roomId: "room-ag-p1-3",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
          queuedRunId: "run-ag-lost-ack",
        },
      ],
      {
        onClaimRun: async (body, execute) => {
          observedClaimIds.push(body.claim_id);
          // Execute the server-side commit FIRST so the Run moves queued -> running
          // with body.claim_id, then drop the HTTP response twice!
          const result = await execute();
          if (result.claimed && droppedResponses < 2) {
            droppedResponses += 1;
            throw new TeamHubRuntimeStateError(
              null,
              "Connection reset after server committed claim",
              undefined,
              true,
              true,
            );
          }
          return result;
        },
      },
    );
    cleanups.push(h.cleanup);

    await h.application.startRuntimeState();
    await h.application.agentManager.restore();

    // Advance to retry exhaustion (750s): first claimRun commits Run as running,
    // drops response -> Context must NOT suspend while claim is unconfirmed!
    for (let elapsed = 30_000; elapsed <= 750_000; elapsed += 30_000) {
      await vi.advanceTimersByTimeAsync(30_000);
      await h.sendHeartbeat();
      await flushIO(4);
    }
    await waitUntil(
      () => droppedResponses >= 1,
      "first unconfirmed claim response dropped",
    );

    expect(droppedResponses).toBe(1);
    expect(h.runs.get("run-ag-lost-ack")?.status).toBe("running");
    expect(
      h.residencyWrites.filter(
        (write) =>
          write.contextKey === agKey && write.targetResidency === "suspended",
      ),
    ).toHaveLength(0);

    // Advance through reconciliation retries (1s -> drop #2, 2s -> succeeds with same claim_id!).
    await vi.advanceTimersByTimeAsync(1_000);
    await waitUntil(
      () => droppedResponses >= 2,
      "second unconfirmed claim response dropped",
    );
    await flushIO(4);
    expect(droppedResponses).toBe(2);
    expect(h.runs.get("run-ag-lost-ack")?.status).toBe("running");
    expect(
      h.residencyWrites.filter(
        (write) =>
          write.contextKey === agKey && write.targetResidency === "suspended",
      ),
    ).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(2_000);
    await waitUntil(
      () => h.runs.get("run-ag-lost-ack")?.status === "failed",
      "unconfirmed claim reconciled and finished as failed",
    );
    await flushIO(4);

    // All three reconciliation attempts used the EXACT same claim_id!
    expect(observedClaimIds.length).toBeGreaterThanOrEqual(3);
    expect(observedClaimIds[0]).toBeTruthy();
    expect(observedClaimIds[1]).toBe(observedClaimIds[0]);
    expect(observedClaimIds[2]).toBe(observedClaimIds[0]);

    expect(
      h.finishedRuns.filter((entry) => entry.runId === "run-ag-lost-ack"),
    ).toEqual([
      expect.objectContaining({
        runId: "run-ag-lost-ack",
        inputIds: ["msg-run-ag-lost-ack"],
        terminal: expect.objectContaining({
          type: "failed",
          failure: expect.objectContaining({
            code: "computer_unavailable",
            runtime_type: "antigravity",
          }),
        }),
      }),
    ]);
    // Only AFTER finishing the Run did the Context suspend cleanly.
    expect(
      h.residencyWrites.filter(
        (write) =>
          write.contextKey === agKey && write.targetResidency === "suspended",
      ),
    ).toHaveLength(1);
    expect(h.waitingKeys()).toEqual([]);
  });

  it("P2-4: does not roll back suspended or unbind when a queued wake arrives during failing presence preparation on a suspended Context", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const mcpGate = deferredSignal();
    const mcpStarted = deferredSignal();
    let mcpCalls = 0;

    const codexRef = refOf("agent-codex-p2-4", "room-codex-p2-4");
    const codexKey = encodeExecutionContextRef(codexRef);
    const h = await createIsolatedHarness(
      [
        {
          agentId: "agent-codex-p2-4",
          roomId: "room-codex-p2-4",
          runtimeType: "codex",
          model: "codex-default",
          initialResidency: "suspended",
        },
      ],
      {
        mcpContextResolver: {
          resolve: async () => {
            mcpCalls += 1;
            if (mcpCalls === 1) {
              mcpStarted.resolve();
              await mcpGate.promise;
              throw new TeamHubMcpContextResolverError("resolver_unavailable");
            }
            return {};
          },
        },
      },
    );
    cleanups.push(h.cleanup);

    await h.application.startRuntimeState();
    await h.application.agentManager.restore();

    // Presence preparation starts on the suspended Context and blocks inside MCP resolution.
    h.application.prepareRuntimeContextForPresence(codexKey);
    await mcpStarted.promise;

    // While presence holds the per-Context lock, a real queued Run arrives and wakes the Context.
    h.enqueueRun(codexKey, "run-codex-p2-4", "msg-run-codex-p2-4");
    h.application.runWakes!.wake(codexKey, "queued");
    await flushIO(2);

    // Presence preparation fails -> must NOT suspend or unbind; queued input takes over!
    mcpGate.resolve();
    await waitUntil(
      () =>
        h.finishedRuns.some((entry) =>
          entry.inputIds.includes("msg-run-codex-p2-4"),
        ),
      "queued input runs after failing presence preparation without suspend thrash",
    );
    await flushIO(4);

    expect(
      h.residencyWrites.filter(
        (write) =>
          write.contextKey === codexKey &&
          write.targetResidency === "suspended",
      ),
    ).toHaveLength(0);
    expect(
      h.finishedRuns.filter((entry) => entry.runId === "run-codex-p2-4"),
    ).toEqual([
      expect.objectContaining({
        runId: "run-codex-p2-4",
        inputIds: ["msg-run-codex-p2-4"],
        terminal: expect.objectContaining({ type: "succeeded" }),
      }),
    ]);
    expect(
      h.operationStarts.filter((op) =>
        op.deliveredText.includes("msg-run-codex-p2-4"),
      ),
    ).toHaveLength(1);
    expect(h.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 1,
      failed: 0,
      canceled: 0,
    });
  });

  it("P2-5: re-parks an idle Context when Antigravity degrades during claimByKey and activates it once Antigravity recovers at T=120s", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const agRef = refOf("agent-ag-p2-5", "room-ag-p2-5");
    const agKey = encodeExecutionContextRef(agRef);
    let degradedMidClaim = false;
    let armDegrade = false;
    const triggerDegradeRef: { current?: () => Promise<void> } = {};

    const h = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-p2-5",
          roomId: "room-ag-p2-5",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "suspended",
        },
      ],
      {
        initialAntigravityStatus: "ready",
        onGetContext: async (contextKey, execute) => {
          if (armDegrade && contextKey === agKey && !degradedMidClaim) {
            degradedMidClaim = true;
            await triggerDegradeRef.current?.();
          }
          return execute();
        },
      },
    );
    cleanups.push(h.cleanup);

    triggerDegradeRef.current = async () => {
      await h.sendDiagnostics(
        makeDiagnostics({ codexReady: true, antigravityStatus: "error" }),
      );
    };

    const restoreAbort = new AbortController();
    await h.application.startRuntimeState();
    await h.application.agentManager.restore();
    armDegrade = true;
    await h.application.restoreRecentlyUsedRuntimeContexts(restoreAbort.signal);
    await flushIO(4);

    // Mid-claim degradation must park (NOT skip permanently).
    expect(degradedMidClaim).toBe(true);
    expect(
      h.logs.find(
        (entry) => entry.event === "manager.restart_restore_completed",
      )?.fields,
    ).toMatchObject({
      restoredCount: 0,
      skippedCount: 0,
      offlineCount: 1,
      runtimeUnavailableCount: 1,
      failedCount: 0,
    });
    expect(await h.application.agentManager.getContextStatus(agRef)).toBeNull();

    // At T=120s, Antigravity recovers -> re-parked Context activates immediately and once.
    await vi.advanceTimersByTimeAsync(120_000);
    await h.sendHeartbeat();
    await h.sendDiagnostics(
      makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
    );
    await waitUntil(
      async () =>
        (await h.application.agentManager.getContextStatus(agRef)) === "active",
      "mid-claim degraded context activates on recovery",
    );
    await flushIO(4);

    expect(
      h.residencyWrites.filter(
        (write) =>
          write.contextKey === agKey && write.targetResidency === "active",
      ),
    ).toHaveLength(1);
    restoreAbort.abort();
  });

  it("P2-6: wakes immediately when Antigravity becomes ready while retry 4 is awaiting getContext instead of waiting a full 300s backoff", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const agRef = refOf("agent-ag-p2-6", "room-ag-p2-6");
    const agKey = encodeExecutionContextRef(agRef);
    const readGate = deferredSignal();
    const readPaused = deferredSignal();
    let holdNextGetContext = false;
    let pausedOnce = false;

    const h = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-p2-6",
          roomId: "room-ag-p2-6",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
          queuedRunId: "run-ag-p2-6",
        },
      ],
      {
        onGetContext: async (contextKey, execute) => {
          if (contextKey === agKey && holdNextGetContext && !pausedOnce) {
            pausedOnce = true;
            readPaused.resolve();
            await readGate.promise;
            // Throw a retryable transport error after ready arrived so retry 4
            // reaches #scheduleRestoreRetry while #deferredContextRestores is
            // empty and MUST trigger immediate retry rather than sleeping 300s!
            throw new TeamHubRuntimeStateError(
              503,
              "transient getContext failure after ready wake",
              undefined,
              true,
            );
          }
          return execute();
        },
      },
    );
    cleanups.push(h.cleanup);

    await h.application.startRuntimeState();
    await h.application.agentManager.restore();

    // Advance 30+60+120 = 210s (retries 1, 2, 3 complete; retry 4 is scheduled for T=450s).
    for (let elapsed = 30_000; elapsed <= 210_000; elapsed += 30_000) {
      await vi.advanceTimersByTimeAsync(30_000);
      await h.sendHeartbeat();
      await flushIO(4);
    }

    // Arm getContext gate right before retry 4 fires at T=450s (+240s).
    holdNextGetContext = true;
    await vi.advanceTimersByTimeAsync(240_000);
    await readPaused.promise;

    // Antigravity becomes ready WHILE retry 4 is paused inside getContext and
    // #deferredContextRestores is empty!
    await h.sendDiagnostics(
      makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
    );
    // Simulate stale error or normal continuation after read resumes; either way
    // recovery must happen immediately at T=450s (zero extra timer advance!).
    readGate.resolve();

    await waitUntil(
      () =>
        h.finishedRuns.some((entry) =>
          entry.inputIds.includes("msg-run-ag-p2-6"),
        ),
      "run recovers immediately at T=450s without waiting 300s",
    );
    await flushIO(4);

    expect(
      h.finishedRuns.filter((entry) => entry.runId === "run-ag-p2-6"),
    ).toEqual([
      expect.objectContaining({
        runId: "run-ag-p2-6",
        inputIds: ["msg-run-ag-p2-6"],
        terminal: expect.objectContaining({ type: "succeeded" }),
      }),
    ]);
    expect(
      h.operationStarts.filter((op) =>
        op.deliveredText.includes("Queued prompt for agent-ag-p2-6"),
      ),
    ).toHaveLength(1);
    expect(h.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 1,
      failed: 0,
      canceled: 0,
    });
  });

  it("P2-7: isolates retry budgets across error categories so 5 prior transient MCP errors do not exhaust Antigravity admission retries at T=31s", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    let mcpAttempts = 0;
    const degradeAfterFifthMcpRef: { current?: () => Promise<void> } = {};

    const h = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-p2-7",
          roomId: "room-ag-p2-7",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
          queuedRunId: "run-ag-p2-7",
        },
      ],
      {
        initialAntigravityStatus: "ready",
        mcpContextResolver: {
          resolve: async () => {
            mcpAttempts += 1;
            if (mcpAttempts <= 5) {
              if (mcpAttempts === 5) {
                await degradeAfterFifthMcpRef.current?.();
              }
              throw new TeamHubMcpContextResolverError("resolver_unavailable");
            }
            return {};
          },
        },
      },
    );
    cleanups.push(h.cleanup);

    degradeAfterFifthMcpRef.current = async () => {
      await h.sendDiagnostics(
        makeDiagnostics({ codexReady: true, antigravityStatus: "error" }),
      );
    };

    await h.application.startRuntimeState();
    await h.application.agentManager.restore();

    // Advance 1+2+4+8+16 = 31s -> 5 MCP failures complete (T=0,1,3,7,15s), then
    // attempt 6 at T=31s hits the 1st LocalRuntimeAdmissionUnavailableError.
    await vi.advanceTimersByTimeAsync(31_000);
    await h.sendHeartbeat();
    await waitUntil(
      () =>
        h.logs.some(
          (entry) =>
            entry.event === "activation.restore_deferred" &&
            entry.fields.retryDelayMs === 30_000,
        ),
      "first runtime admission retry scheduled with 30s backoff after 5 MCP errors",
    );
    await flushIO(4);

    expect(mcpAttempts).toBe(5);
    expect(
      h.logs.some(
        (entry) =>
          entry.event === "activation.restore_deferred" &&
          entry.fields.retryDelayMs === 30_000,
      ),
    ).toBe(true);
    // Must NOT have exhausted and killed the Run on the 1st admission failure!
    expect(h.finishedRuns).toEqual([]);
    expect(
      h.logs.filter(
        (entry) =>
          entry.event === "activation.restore_suspended" &&
          entry.fields.reason === "retry_exhausted",
      ),
    ).toHaveLength(0);

    // At T=120s, Antigravity becomes ready -> Run executes and succeeds exact-once!
    await vi.advanceTimersByTimeAsync(89_000);
    await h.sendHeartbeat();
    await h.sendDiagnostics(
      makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
    );
    await waitUntil(
      () =>
        h.finishedRuns.some((entry) =>
          entry.inputIds.includes("msg-run-ag-p2-7"),
        ),
      "run recovers after MCP retries followed by runtime unavailability",
    );
    await flushIO(4);

    // Activation + turn preflight resolve MCP after Antigravity recovers.
    expect(mcpAttempts).toBeGreaterThanOrEqual(6);
    expect(
      h.finishedRuns.filter((entry) => entry.runId === "run-ag-p2-7"),
    ).toEqual([
      expect.objectContaining({
        runId: "run-ag-p2-7",
        inputIds: ["msg-run-ag-p2-7"],
        terminal: expect.objectContaining({ type: "succeeded" }),
      }),
    ]);
    expect(
      h.operationStarts.filter((op) =>
        op.deliveredText.includes("Queued prompt for agent-ag-p2-7"),
      ),
    ).toHaveLength(1);
    expect(h.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 1,
      failed: 0,
      canceled: 0,
    });
  });

  it("P2-8: authentication_required settles orphaned current-epoch steers, halts RunWakeDispatcher loops, and recovers cleanly after re-authentication", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const agRef = refOf("agent-ag-p2-8", "room-ag-p2-8");
    const agKey = encodeExecutionContextRef(agRef);
    const h = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-p2-8",
          roomId: "room-ag-p2-8",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
        },
      ],
      { initialAntigravityStatus: "authentication_required" },
    );
    cleanups.push(h.cleanup);

    await h.application.startRuntimeState();
    await h.application.agentManager.restore().catch(() => undefined);
    // Insert current-epoch orphaned steer AFTER startEpoch and deliver its
    // real-time wake hint (matching TeamHub post-epoch steer delivery).
    h.addCurrentEpochSteer(
      agKey,
      "steer-ag-auth-orphaned",
      "msg-steer-ag-auth-orphaned",
      "Orphaned steer under auth failure [msg-steer-ag-auth-orphaned]",
    );
    h.application.runWakes!.wake(agKey, "steered");
    await waitUntil(
      () =>
        h.finishedRuns.some((entry) =>
          entry.inputIds.includes("msg-steer-ag-auth-orphaned"),
        ),
      "orphaned steer failed with authentication_required",
    );
    await flushIO(4);

    // Orphaned steer was converted and failed exact-once with authentication_required.
    expect(
      h.finishedRuns.filter((entry) =>
        entry.inputIds.includes("msg-steer-ag-auth-orphaned"),
      ),
    ).toEqual([
      expect.objectContaining({
        inputIds: ["msg-steer-ag-auth-orphaned"],
        terminal: {
          type: "failed",
          error: "Runtime activation failed",
          failure: {
            code: "authentication_required",
            runtime_type: "antigravity",
          },
        },
      }),
    ]);
    // Waiting contexts drained to empty -> RunWakeDispatcher stops looping!
    expect(h.waitingKeys()).toEqual([]);

    const authFailureLogsBefore = h.logs.filter(
      (entry) => entry.event === "activation.failed",
    ).length;
    for (let elapsed = 60_000; elapsed <= 810_000; elapsed += 60_000) {
      await vi.advanceTimersByTimeAsync(60_000);
      await h.sendHeartbeat();
      await h.application.runWakes!.scanNow();
      await flushIO(2);
    }
    expect(
      h.logs.filter((entry) => entry.event === "activation.failed").length,
    ).toBe(authFailureLogsBefore);

    // Re-authentication recovers cleanly for subsequent input!
    await h.sendDiagnostics(
      makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
    );
    h.enqueueRun(agKey, "run-ag-after-reauth", "msg-run-ag-after-reauth");
    h.application.runWakes!.wake(agKey, "queued");
    await waitUntil(
      () =>
        h.finishedRuns.some((entry) =>
          entry.inputIds.includes("msg-run-ag-after-reauth"),
        ),
      "post-reauth input succeeds cleanly",
    );
    await flushIO(4);

    expect(
      h.finishedRuns.filter((entry) => entry.runId === "run-ag-after-reauth"),
    ).toEqual([
      expect.objectContaining({
        runId: "run-ag-after-reauth",
        inputIds: ["msg-run-ag-after-reauth"],
        terminal: expect.objectContaining({ type: "succeeded" }),
      }),
    ]);
    expect(
      h.operationStarts.filter((op) =>
        op.deliveredText.includes("msg-run-ag-after-reauth"),
      ),
    ).toEqual([
      expect.objectContaining({
        runtimeType: "antigravity",
        model: ANTIGRAVITY_MODEL,
      }),
    ]);
    expect(h.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 1,
      failed: 1,
      canceled: 0,
    });
  });

  // ---------------------------------------------------------------------------
  // Round 2 Blind-Review Regression Suite (5 P1 + 5 P2)
  // ---------------------------------------------------------------------------

  it("Round 2 P1-1: inline authentication_required sweep aborts before killing Run B enqueued after re-auth while finishRun(A) is blocked", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const finishGate = deferredSignal();
    const finishStarted = deferredSignal();
    let interceptedRunA = false;

    const agRef = refOf("agent-ag-r2-p1-1", "room-ag-r2-p1-1");
    const agKey = encodeExecutionContextRef(agRef);
    const h = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-r2-p1-1",
          roomId: "room-ag-r2-p1-1",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
          queuedRunId: "run-ag-auth-A",
        },
      ],
      {
        initialAntigravityStatus: "authentication_required",
        onFinishRun: async (body, execute) => {
          if (body.run_id === "run-ag-auth-A" && !interceptedRunA) {
            interceptedRunA = true;
            finishStarted.resolve();
            await finishGate.promise;
          }
          return execute();
        },
      },
    );
    cleanups.push(h.cleanup);

    await h.application.startRuntimeState();
    const restorePromise = h.application.agentManager
      .restore()
      .catch(() => undefined);
    await finishStarted.promise;

    // While inline finishRun(A) is blocked, user re-authenticates AND Run B arrives!
    await h.sendDiagnostics(
      makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
    );
    h.enqueueRun(
      agKey,
      "run-ag-auth-B",
      "msg-run-ag-auth-B",
      "Post-reauth prompt B [msg-run-ag-auth-B]",
    );
    h.application.runWakes!.wake(agKey, "queued");
    finishGate.resolve();
    await restorePromise;

    await waitUntil(
      () =>
        h.finishedRuns.some((entry) =>
          entry.inputIds.includes("msg-run-ag-auth-B"),
        ),
      "Run B completes after re-auth instead of being killed by stale auth sweep",
    );
    await flushIO(4);

    expect(
      h.finishedRuns.filter((entry) => entry.runId === "run-ag-auth-A"),
    ).toEqual([
      expect.objectContaining({
        runId: "run-ag-auth-A",
        terminal: expect.objectContaining({
          type: "failed",
          failure: expect.objectContaining({ code: "authentication_required" }),
        }),
      }),
    ]);
    expect(
      h.finishedRuns.filter((entry) => entry.runId === "run-ag-auth-B"),
    ).toEqual([
      expect.objectContaining({
        runId: "run-ag-auth-B",
        terminal: expect.objectContaining({ type: "succeeded" }),
      }),
    ]);
    expect(
      h.operationStarts.filter((op) =>
        op.deliveredText.includes("Post-reauth prompt B [msg-run-ag-auth-B]"),
      ),
    ).toHaveLength(1);
    expect(h.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 1,
      failed: 1,
      canceled: 0,
    });
  });

  it("Round 2 P1-2: real steered input during lost-ack exhaustion reconciliation aborts old batch without killing the new steer, while fallback scans do not falsely abort", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    let droppedClaim = false;

    const agRef = refOf("agent-ag-r2-p1-2", "room-ag-r2-p1-2");
    const agKey = encodeExecutionContextRef(agRef);
    const h = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-r2-p1-2",
          roomId: "room-ag-r2-p1-2",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
          queuedRunId: "run-ag-r2-p1-2-A",
        },
      ],
      {
        onClaimRun: async (body, execute) => {
          const result = await execute();
          if (result.claimed && !droppedClaim) {
            droppedClaim = true;
            throw new TeamHubRuntimeStateError(
              null,
              "Lost claim ack at T=750s",
              undefined,
              true,
              true,
            );
          }
          return result;
        },
      },
    );
    cleanups.push(h.cleanup);

    await h.application.startRuntimeState();
    await h.application.agentManager.restore();

    // Advance to T=750s so exhaustion claims Run A and loses its ack.
    for (let elapsed = 30_000; elapsed <= 750_000; elapsed += 30_000) {
      await vi.advanceTimersByTimeAsync(30_000);
      await h.sendHeartbeat();
      await flushIO(4);
      if (droppedClaim) break;
    }
    await waitUntil(() => droppedClaim, "Run A claim committed and lost ack");
    expect(h.runs.get("run-ag-r2-p1-2-A")?.status).toBe("running");

    // At T=750.5s, a real new steered input arrives (with real-time wake event).
    await vi.advanceTimersByTimeAsync(500);
    h.addCurrentEpochSteer(
      agKey,
      "steer-r2-p1-2-fresh",
      "msg-steer-r2-p1-2-fresh",
      "Concurrent fresh steer S [msg-steer-r2-p1-2-fresh]",
    );
    h.application.runWakes!.wake(agKey, "steered");
    await waitUntil(
      () => h.runs.get("run-ag-r2-p1-2-A")?.status === "queued",
      "Run A requeued instead of failing fresh steer S",
    );
    await flushIO(4);

    // Neither A nor fresh steer S was falsely failed!
    expect(h.finishedRuns).toEqual([]);
    expect(h.steers.get("steer-r2-p1-2-fresh")?.settled).toBe(false);

    // Now Antigravity recovers -> both Run A and fresh steer S execute exact-once!
    await h.sendDiagnostics(
      makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
    );
    await waitUntil(
      () =>
        h.finishedRuns.some((entry) =>
          entry.inputIds.includes("msg-run-ag-r2-p1-2-A"),
        ) &&
        h.finishedRuns.some((entry) =>
          entry.inputIds.includes("msg-steer-r2-p1-2-fresh"),
        ),
      "both Run A and concurrent fresh steer S complete after recovery",
    );
    await flushIO(4);

    expect(
      h.operationStarts.filter((op) =>
        op.deliveredText.includes("Queued prompt for agent-ag-r2-p1-2"),
      ),
    ).toHaveLength(1);
    expect(
      h.operationStarts.filter((op) =>
        op.deliveredText.includes(
          "Concurrent fresh steer S [msg-steer-r2-p1-2-fresh]",
        ),
      ),
    ).toHaveLength(1);
    expect(h.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 2,
      failed: 0,
      canceled: 0,
    });
  });

  it("Round 2 P1-3: retains original claim_id across an independent HTTP 409 registration conflict after a lost claim ack so A does not strand running and block B", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const observedClaimIds: string[] = [];
    let droppedAck = false;
    let returned409 = false;

    const agRef = refOf("agent-ag-r2-p1-3", "room-ag-r2-p1-3");
    const agKey = encodeExecutionContextRef(agRef);
    const h = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-r2-p1-3",
          roomId: "room-ag-r2-p1-3",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
          queuedRunId: "run-ag-r2-p1-3-A",
        },
      ],
      {
        onClaimRun: async (body, execute) => {
          observedClaimIds.push(body.claim_id);
          if (droppedAck && !returned409) {
            returned409 = true;
            // Independent request hits TeamHub run_session.go:60-61 409 conflict
            // with priorAttemptOutcomeUnknown=false.
            throw new TeamHubRuntimeStateError(
              409,
              "Agent registration is not active",
              "AGENT_RUNTIME_CONFLICT",
              false,
              false,
            );
          }
          const result = await execute();
          if (result.claimed && !droppedAck) {
            droppedAck = true;
            throw new TeamHubRuntimeStateError(
              null,
              "Lost claim ack on initial attempt",
              undefined,
              true,
              true,
            );
          }
          return result;
        },
      },
    );
    cleanups.push(h.cleanup);

    await h.application.startRuntimeState();
    await h.application.agentManager.restore();

    // Reach exhaustion at T=750s -> attempt 1 commits A and loses ack.
    for (let elapsed = 30_000; elapsed <= 750_000; elapsed += 30_000) {
      await vi.advanceTimersByTimeAsync(30_000);
      await h.sendHeartbeat();
      await flushIO(4);
      if (droppedAck) break;
    }
    await waitUntil(() => droppedAck, "initial claim ack dropped");

    // Attempt 2 at T+1s hits clean HTTP 409 -> MUST NOT discard original claim_id!
    await vi.advanceTimersByTimeAsync(1_000);
    await waitUntil(() => returned409, "second independent claim hit 409");
    await flushIO(4);
    expect(h.runs.get("run-ag-r2-p1-3-A")?.status).toBe("running");

    // Attempt 3 at T+2s retries with EXACT SAME claim_id and finishes A cleanly!
    await vi.advanceTimersByTimeAsync(2_000);
    await waitUntil(
      () => h.runs.get("run-ag-r2-p1-3-A")?.status === "failed",
      "Run A reconciled with original claim_id after 409",
    );
    await flushIO(4);

    expect(observedClaimIds.length).toBeGreaterThanOrEqual(3);
    expect(observedClaimIds[1]).toBe(observedClaimIds[0]);
    expect(observedClaimIds[2]).toBe(observedClaimIds[0]);

    // After recovery, Run B is NOT blocked by a stranded Run A and succeeds exact-once!
    await h.sendDiagnostics(
      makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
    );
    h.enqueueRun(
      agKey,
      "run-ag-r2-p1-3-B",
      "msg-run-ag-r2-p1-3-B",
      "Unblocked Run B after 409 reconcile [msg-run-ag-r2-p1-3-B]",
    );
    h.application.runWakes!.wake(agKey, "queued");
    await waitUntil(
      () =>
        h.finishedRuns.some((entry) =>
          entry.inputIds.includes("msg-run-ag-r2-p1-3-B"),
        ),
      "Run B completes cleanly after A reconciled",
    );
    await flushIO(4);

    expect(
      h.operationStarts.filter((op) =>
        op.deliveredText.includes(
          "Unblocked Run B after 409 reconcile [msg-run-ag-r2-p1-3-B]",
        ),
      ),
    ).toHaveLength(1);
    expect(h.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 1,
      failed: 1,
      canceled: 0,
    });
  });

  it("Round 2 P1-4: external suspendContext after a lost-ack exhaustion claim preserves registry-owned reconciliation so A settles and B runs cleanly", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const observedClaimIds: string[] = [];
    let droppedAck = false;

    const agRef = refOf("agent-ag-r2-p1-4", "room-ag-r2-p1-4");
    const agKey = encodeExecutionContextRef(agRef);
    const h = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-r2-p1-4",
          roomId: "room-ag-r2-p1-4",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
          queuedRunId: "run-ag-r2-p1-4-A",
        },
      ],
      {
        onClaimRun: async (body, execute) => {
          observedClaimIds.push(body.claim_id);
          const result = await execute();
          if (result.claimed && !droppedAck) {
            droppedAck = true;
            throw new TeamHubRuntimeStateError(
              null,
              "Lost claim ack before external suspend",
              undefined,
              true,
              true,
            );
          }
          return result;
        },
      },
    );
    cleanups.push(h.cleanup);

    await h.application.startRuntimeState();
    await h.application.agentManager.restore();

    for (let elapsed = 30_000; elapsed <= 750_000; elapsed += 30_000) {
      await vi.advanceTimersByTimeAsync(30_000);
      await h.sendHeartbeat();
      await flushIO(4);
      if (droppedAck) break;
    }
    await waitUntil(() => droppedAck, "exhaustion claim ack dropped");
    expect(h.runs.get("run-ag-r2-p1-4-A")?.status).toBe("running");

    // External suspendContext runs BEFORE the reconcile timer fires!
    await h.application.agentManager.suspendContext(agRef);
    expect(await h.application.agentManager.getContextStatus(agRef)).toBe(
      "suspended",
    );

    // Reconcile timer fires at T+1s -> MUST still reconcile A with the original claim_id!
    await vi.advanceTimersByTimeAsync(1_000);
    await waitUntil(
      () => h.runs.get("run-ag-r2-p1-4-A")?.status === "failed",
      "Run A reconciled despite external suspendContext",
    );
    await flushIO(4);

    expect(observedClaimIds.length).toBeGreaterThanOrEqual(2);
    expect(observedClaimIds[1]).toBe(observedClaimIds[0]);

    // After recovery, Run B executes cleanly without being blocked by Run A.
    await h.sendDiagnostics(
      makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
    );
    h.enqueueRun(
      agKey,
      "run-ag-r2-p1-4-B",
      "msg-run-ag-r2-p1-4-B",
      "Run B after suspend reconcile [msg-run-ag-r2-p1-4-B]",
    );
    h.application.runWakes!.wake(agKey, "queued");
    await waitUntil(
      () =>
        h.finishedRuns.some((entry) =>
          entry.inputIds.includes("msg-run-ag-r2-p1-4-B"),
        ),
      "Run B completes cleanly after external suspend reconcile",
    );
    await flushIO(4);

    expect(
      h.operationStarts.filter((op) =>
        op.deliveredText.includes(
          "Run B after suspend reconcile [msg-run-ag-r2-p1-4-B]",
        ),
      ),
    ).toHaveLength(1);
    expect(h.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 1,
      failed: 1,
      canceled: 0,
    });
  });

  it("Round 2 P1-5: inline authentication_required sweep tracks lost-ack claim on converted orphaned steer and recovers it on re-auth without stranding running", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const observedClaimIds: string[] = [];
    let dropClaimAck = true;
    let droppedClaims = 0;

    const agRef = refOf("agent-ag-r2-p1-5", "room-ag-r2-p1-5");
    const agKey = encodeExecutionContextRef(agRef);
    const h = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-r2-p1-5",
          roomId: "room-ag-r2-p1-5",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
        },
      ],
      {
        initialAntigravityStatus: "authentication_required",
        onClaimRun: async (body, execute) => {
          observedClaimIds.push(body.claim_id);
          const result = await execute();
          if (result.claimed && dropClaimAck) {
            droppedClaims += 1;
            throw new TeamHubRuntimeStateError(
              null,
              "Lost claim ack during inline auth sweep",
              undefined,
              true,
              true,
            );
          }
          return result;
        },
      },
    );
    cleanups.push(h.cleanup);

    await h.application.startRuntimeState();
    await h.application.agentManager.restore().catch(() => undefined);
    h.addCurrentEpochSteer(
      agKey,
      "steer-r2-p1-5",
      "msg-steer-r2-p1-5",
      "Orphaned steer lost ack [msg-steer-r2-p1-5]",
    );
    h.application.runWakes!.wake(agKey, "steered");
    await waitUntil(
      () => droppedClaims >= 1,
      "inline auth sweep enqueued steer and dropped claim ack",
    );
    await flushIO(4);
    expect(h.runStatusCounts().running).toBe(1);

    // Reconcile retry at T+1s also drops ack (still auth_required),
    // proving claim_id is preserved across inline reconcile retries.
    const dropsBeforeTimer = droppedClaims;
    await vi.advanceTimersByTimeAsync(1_000);
    await waitUntil(
      () => droppedClaims > dropsBeforeTimer,
      "inline reconcile attempt reused same claim_id",
    );
    expect(observedClaimIds.every((id) => id === observedClaimIds[0])).toBe(
      true,
    );

    // User re-authenticates and network recovers! Reconcile immediately wakes,
    // reclaims with original claim_id, requeues the Run, and executes it exact-once!
    dropClaimAck = false;
    await h.sendDiagnostics(
      makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
    );
    await waitUntil(
      () =>
        h.finishedRuns.some((entry) =>
          entry.inputIds.includes("msg-steer-r2-p1-5"),
        ),
      "converted orphaned steer requeued and executed after re-auth",
    );
    await flushIO(4);

    expect(observedClaimIds.length).toBeGreaterThanOrEqual(3);
    expect(observedClaimIds[0]).toBeTruthy();
    expect(observedClaimIds[1]).toBe(observedClaimIds[0]);
    expect(observedClaimIds[2]).toBe(observedClaimIds[0]);
    expect(
      h.finishedRuns.filter((entry) =>
        entry.inputIds.includes("msg-steer-r2-p1-5"),
      ),
    ).toEqual([
      expect.objectContaining({
        inputIds: ["msg-steer-r2-p1-5"],
        terminal: expect.objectContaining({ type: "succeeded" }),
      }),
    ]);
    expect(
      h.operationStarts.filter((op) =>
        op.deliveredText.includes(
          "Orphaned steer lost ack [msg-steer-r2-p1-5]",
        ),
      ),
    ).toHaveLength(1);
    expect(h.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 1,
      failed: 0,
      canceled: 0,
    });
  });

  it("Round 2 P2-6: non-retryable HTTP 403 pauses claim reconciliation immediately instead of looping for an hour, and resumes cleanly on explicit recovery", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const observedClaimIds: string[] = [];
    let droppedInitialAck = false;
    let return403 = false;
    let forbiddenCalls = 0;

    const agRef = refOf("agent-ag-r2-p2-6", "room-ag-r2-p2-6");
    const h = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-r2-p2-6",
          roomId: "room-ag-r2-p2-6",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
          queuedRunId: "run-ag-r2-p2-6",
        },
      ],
      {
        onClaimRun: async (body, execute) => {
          observedClaimIds.push(body.claim_id);
          if (return403) {
            forbiddenCalls += 1;
            throw new TeamHubRuntimeStateError(
              403,
              "Forbidden",
              "FORBIDDEN",
              false,
              false,
            );
          }
          const result = await execute();
          if (result.claimed && !droppedInitialAck) {
            droppedInitialAck = true;
            return403 = true;
            throw new TeamHubRuntimeStateError(
              null,
              "Lost claim ack before 403",
              undefined,
              true,
              true,
            );
          }
          return result;
        },
      },
    );
    cleanups.push(h.cleanup);

    await h.application.startRuntimeState();
    await h.application.agentManager.restore();

    for (let elapsed = 30_000; elapsed <= 750_000; elapsed += 30_000) {
      await vi.advanceTimersByTimeAsync(30_000);
      await h.sendHeartbeat();
      await flushIO(4);
      if (droppedInitialAck) break;
    }
    await waitUntil(() => droppedInitialAck, "initial claim ack dropped");

    // Reconcile attempt at T+1s hits non-retryable 403 and MUST pause immediately!
    await vi.advanceTimersByTimeAsync(1_000);
    await waitUntil(() => forbiddenCalls === 1, "first reconcile hit 403");
    await flushIO(4);

    // Advance an entire hour (3600s) -> ZERO additional blind retries!
    for (let i = 0; i < 12; i += 1) {
      await vi.advanceTimersByTimeAsync(300_000);
      await h.sendHeartbeat();
      await flushIO(2);
    }
    expect(forbiddenCalls).toBe(1);
    expect(
      h.logs.filter(
        (entry) =>
          entry.event === "activation.claim_reconcile_paused" &&
          entry.fields.reason === "fatal_error",
      ),
    ).toHaveLength(1);

    // Clear 403 and fire explicit runtime recovery -> retained claim_id resumes and succeeds!
    return403 = false;
    await h.sendDiagnostics(
      makeDiagnostics({ codexReady: true, antigravityStatus: "ready" }),
    );
    await waitUntil(
      () => h.finishedRuns.some((entry) => entry.runId === "run-ag-r2-p2-6"),
      "paused reconcile resumed on explicit recovery and completed run",
    );
    await flushIO(4);

    expect(observedClaimIds[1]).toBe(observedClaimIds[0]);
    expect(observedClaimIds[2]).toBe(observedClaimIds[0]);
    expect(h.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 1,
      failed: 0,
      canceled: 0,
    });
    expect(await h.application.agentManager.getContextStatus(agRef)).toBe(
      "active",
    );
  });

  it("Round 2 P2-7: repeated pi ready transitions at T=0 do not wake Antigravity transient_mcp retries or bypass its 6-retry cap", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    let mcpFailures = 0;

    const agRef = refOf("agent-ag-r2-p2-7", "room-ag-r2-p2-7");
    const agKey = encodeExecutionContextRef(agRef);
    const h = await createIsolatedHarness(
      [
        {
          agentId: "agent-ag-r2-p2-7",
          roomId: "room-ag-r2-p2-7",
          runtimeType: "antigravity",
          model: ANTIGRAVITY_MODEL,
          initialResidency: "active",
          queuedRunId: "run-ag-r2-p2-7",
        },
      ],
      {
        initialAntigravityStatus: "ready",
        mcpContextResolver: {
          resolve: async () => {
            mcpFailures += 1;
            throw new TeamHubMcpContextResolverError("resolver_unavailable");
          },
        },
      },
    );
    cleanups.push(h.cleanup);

    await h.application.startRuntimeState();
    await h.application.agentManager.restore();
    await waitUntil(() => mcpFailures === 1, "initial MCP failure recorded");

    // Repeatedly flap pi (error -> ready) 12 times at virtual time T=0!
    for (let i = 0; i < 12; i += 1) {
      await h.sendDiagnostics(
        makeDiagnostics({
          codexReady: true,
          antigravityStatus: "ready",
          piReady: false,
        }),
      );
      await h.sendDiagnostics(
        makeDiagnostics({
          codexReady: true,
          antigravityStatus: "ready",
          piReady: true,
        }),
      );
      await flushIO(4);
    }
    // Zero extra retries triggered at T=0 by unrelated pi ready events!
    expect(mcpFailures).toBe(1);

    // Advance through the full MCP backoff (1+2+4+8+16+32 = 63s, stopping before
    // a later fallback scan starts a new cycle) -> strictly capped at initial
    // attempt + 6 retries = 7 total attempts, then suspended!
    await vi.advanceTimersByTimeAsync(65_000);
    await h.sendHeartbeat();
    await flushIO(6);

    expect(mcpFailures).toBe(7);
    expect(h.storedContexts.get(agKey)?.target_residency).toBe("suspended");
    expect(
      h.logs.filter(
        (entry) =>
          entry.event === "activation.restore_suspended" &&
          entry.fields.reason === "retry_exhausted",
      ),
    ).toHaveLength(1);
  });

  it("Round 2 P2-8: input arriving during the async suspend-rollback window does not produce active -> suspended -> active jitter", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const mcpGate = deferredSignal();
    const mcpStarted = deferredSignal();
    const suspendWriteGate = deferredSignal();
    const suspendWriteIntercepted = deferredSignal();
    let mcpCalls = 0;
    let interceptedSuspend = false;

    const codexRef = refOf("agent-codex-r2-p2-8", "room-codex-r2-p2-8");
    const codexKey = encodeExecutionContextRef(codexRef);
    const h = await createIsolatedHarness(
      [
        {
          agentId: "agent-codex-r2-p2-8",
          roomId: "room-codex-r2-p2-8",
          runtimeType: "codex",
          model: "codex-default",
          initialResidency: "suspended",
        },
      ],
      {
        mcpContextResolver: {
          resolve: async () => {
            mcpCalls += 1;
            if (mcpCalls === 1) {
              mcpStarted.resolve();
              await mcpGate.promise;
              throw new TeamHubMcpContextResolverError("resolver_unavailable");
            }
            return {};
          },
        },
        onSetContextResidency: async (body, execute) => {
          if (
            body.context_key === codexKey &&
            body.target_residency === "suspended" &&
            !interceptedSuspend
          ) {
            interceptedSuspend = true;
            suspendWriteIntercepted.resolve();
            await suspendWriteGate.promise;
          }
          return execute();
        },
      },
    );
    cleanups.push(h.cleanup);

    await h.application.startRuntimeState();
    await h.application.agentManager.restore();

    // Presence preparation activates (suspended -> active, rev 1 -> 2), then fails.
    h.application.prepareRuntimeContextForPresence(codexKey);
    await mcpStarted.promise;
    mcpGate.resolve();

    // Pause right as preparation rollback sends `setContextResidency(suspended)`
    // with pinned `expected_revision` = preparation revision!
    await suspendWriteIntercepted.promise;

    // Concurrent new input commits in TeamHub (advancing state_revision 2 -> 3)
    // and wakes the Context BEFORE the rollback write reaches TeamHub!
    h.enqueueRun(
      codexKey,
      "run-codex-r2-p2-8",
      "msg-run-codex-r2-p2-8",
      "Concurrent input during rollback [msg-run-codex-r2-p2-8]",
    );
    h.application.runWakes!.wake(codexKey, "queued");
    suspendWriteGate.resolve();

    await waitUntil(
      () =>
        h.finishedRuns.some((entry) =>
          entry.inputIds.includes("msg-run-codex-r2-p2-8"),
        ),
      "concurrent input completes without active -> suspended -> active jitter",
    );
    await flushIO(4);

    // TeamHub CAS rejected the stale rollback revision (never persisted suspended!),
    // so Context stayed active and delivered the input exact-once.
    expect(h.storedContexts.get(codexKey)?.target_residency).toBe("active");
    expect(
      h.operationStarts.filter((op) =>
        op.deliveredText.includes(
          "Concurrent input during rollback [msg-run-codex-r2-p2-8]",
        ),
      ),
    ).toHaveLength(1);
    expect(h.runStatusCounts()).toEqual({
      queued: 0,
      running: 0,
      succeeded: 1,
      failed: 0,
      canceled: 0,
    });
  });

  it("Round 2 P2-9: reclaims input revision tracking maps once Contexts are stopped or removed", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
    });
    const ref1 = refOf("agent-codex-r2-p2-9a", "room-codex-r2-p2-9a");
    const ref2 = refOf("agent-codex-r2-p2-9b", "room-codex-r2-p2-9b");
    const key1 = encodeExecutionContextRef(ref1);
    const key2 = encodeExecutionContextRef(ref2);
    const h = await createIsolatedHarness([
      {
        agentId: "agent-codex-r2-p2-9a",
        roomId: "room-codex-r2-p2-9a",
        runtimeType: "codex",
        model: "codex-default",
        initialResidency: "active",
        queuedRunId: "run-p2-9a",
      },
      {
        agentId: "agent-codex-r2-p2-9b",
        roomId: "room-codex-r2-p2-9b",
        runtimeType: "codex",
        model: "codex-default",
        initialResidency: "active",
        queuedRunId: "run-p2-9b",
      },
    ]);
    cleanups.push(h.cleanup);

    await h.application.startRuntimeState();
    await h.application.agentManager.restore();
    await waitUntil(
      () =>
        h.finishedRuns.some((entry) => entry.runId === "run-p2-9a") &&
        h.finishedRuns.some((entry) => entry.runId === "run-p2-9b"),
      "initial runs complete before context teardown",
    );

    h.application.runWakes!.wake(key1, "queued");
    h.application.runWakes!.wake(key2, "steered");
    await flushIO(4);
    expect(h.application.agentManager).toBeInstanceOf(ExecutorRegistry);
    if (!(h.application.agentManager instanceof ExecutorRegistry)) {
      throw new Error("Expected ExecutorRegistry instance");
    }
    expect(
      h.application.agentManager.retainedInputRevisionTrackingSize()
        .wakeRevisions,
    ).toBeGreaterThanOrEqual(2);

    await h.application.agentManager.stopContext(ref1);
    await h.application.agentManager.stopContext(ref2);
    await flushIO(4);

    expect(
      h.application.agentManager.retainedInputRevisionTrackingSize(),
    ).toEqual({
      wakeRevisions: 0,
      freshInputRevisions: 0,
    });
  });
});
