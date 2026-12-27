import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  RuntimeContext,
  TeamHubRuntimeStateClient,
} from "../../../src/agent/executor/teamhub-runtime-state-client.js";
import { TeamHubRuntimeStateError } from "../../../src/agent/executor/teamhub-runtime-state-client.js";
import { TeamHubMcpContextResolverError } from "../../../src/agent/executor/teamhub-context-resolvers.js";
import {
  classifyContextRestoreRetryCategory,
  createAgentManagerApplication,
  isRecoverableContextRestoreFailure,
  resolveContextRestoreMaxRetryAttempts,
  resolveContextRestoreRetryDelayMs,
} from "../../../src/agent/executor/application.js";
import {
  createContextViewSessions,
  type ActivatedContextRuntime,
} from "../../../src/agent/executor/activation.js";
import { ContextExecutor } from "../../../src/agent/executor/context-executor.js";
import {
  encodeExecutionContextRef,
  type ExecutionContextRef,
  type ExecutionContextStore,
} from "../../../src/agent/executor/context-ref.js";
import { ExecutorRegistry } from "../../../src/agent/executor/registry.js";
import { createAgentContextHost } from "../../../src/agent/executor/workspace.js";
import type { LocalRuntimeSettings } from "../../../src/agent/runtime-settings.js";
import {
  computeUnavailableRecheckDelayMs,
  convergeUnavailableWaitingWork,
  ReadyWakeGenerationTracker,
} from "../../../src/agent/executor/restore-readiness.js";
import { createTeamHubContextRuntimeState } from "../../../src/agent/executor/context-runtime-state.js";
import { TeamHubExecutionContextStore } from "../../../src/agent/executor/context-store.js";
import { RunWakeDispatcher } from "../../../src/agent/agent-features/inbox-source/index.js";
import {
  LocalComputerOfflineError,
  LocalRuntimeAdmissionUnavailableError,
  LocalRuntimeAuthenticationRequiredError,
  type LocalRuntimeType,
} from "../../../src/agent/runner-gateway/local-computer-management.js";
import type { RunnerGateway } from "../../../src/agent/runner-gateway/runner-gateway.js";
import { createBuiltinAgentFeatures } from "../../../src/agent/agent-features/builtin.js";
import { setAgentLogOptions } from "../../../src/agent/observability/agent-log.js";
import { createTestRunnerGateway } from "../test-support/runner-gateway.js";
import { createInMemoryTeamHubRuntimeState } from "../test-support/teamhub-runtime-state-client.js";
import { createInMemoryGhostStore } from "../test-support/in-memory-ghost-store.js";
import { createInMemoryExecutionContextStore } from "../test-support/in-memory-execution-context-store.js";
import { TestContextRuntimeState } from "../test-support/context-runtime-state.js";
import { createStandaloneExecutor } from "../test-support/standalone-executor.js";
import {
  authenticatedPrincipal,
  hello,
  RecordingPeer,
} from "../runner-gateway/runner-gateway-fixtures.js";
import { runtimeDiagnostics } from "../runner-gateway/runtime-diagnostics-fixture.js";

type MetaRef = Extract<ExecutionContextRef, { readonly kind: "meta" }>;

const metaRef = (agentId: string, roomId: string): MetaRef => ({
  kind: "meta",
  agentId,
  roomId,
});

const putLocalAgent = (
  inMemory: ReturnType<typeof createInMemoryTeamHubRuntimeState>,
  agentId: string,
  runtimeType: LocalRuntimeType,
  model: string,
): void => {
  inMemory.putConfig({
    agent_id: agentId,
    tenant_id: "tenant-acme",
    actor_id: `actor-${agentId}`,
    configuration_revision: "1",
    runtime_configuration_revision: "1",
    content_hash: `hash-${agentId}`,
    permission_review: false,
    agent: {
      name: `${runtimeType} Agent`,
      instructions: "Help the user.",
    },
    runtime: {
      type: "local",
      model,
      placement: {
        computer_id: "runner-local",
        tenant_id: "tenant-acme",
        owner_actor_id: "actor-alice",
        runtime_type: runtimeType,
        workspace_grant_id: "grant-owner",
        assignment_revision: "1",
      },
    },
    resources: {
      skills: [],
      mcp_servers: [],
    },
  });
};

interface WaitingWorkItem {
  readonly id: string;
  readonly kind: "run" | "steer";
  readonly createdAtMs: number;
  readonly sequence: number;
}

interface AtomicRuntimeStateStub {
  readonly client: TeamHubRuntimeStateClient;
  readonly residencyCalls: Array<{
    readonly contextKey: string;
    readonly targetResidency: "active" | "suspended";
    readonly onlyIfNoWaitingWork?: boolean;
    readonly status: number;
  }>;
  readonly failUnavailableCalls: Array<{
    readonly contextKey: string;
    readonly minWaitMs: number;
    readonly failureCode?: string;
    readonly runtimeType?: string;
    readonly error: string;
    readonly suspendIfEmpty: boolean;
  }>;
  readonly deliveredWorkIds: string[];
  readonly failedRunIds: string[];
  readonly settledSteerIds: string[];
  enqueueWork(
    ref: ExecutionContextRef,
    kind: "run" | "steer",
    id: string,
    createdAtMs?: number,
  ): void;
  setRecentlyUsed(keys: readonly string[]): void;
  setFailUnavailableError(error: Error | null): void;
}

const createAtomicRuntimeStateStub = (
  inMemory: ReturnType<typeof createInMemoryTeamHubRuntimeState>,
): AtomicRuntimeStateStub => {
  const waitingByKey = new Map<string, WaitingWorkItem[]>();
  const residencyCalls: AtomicRuntimeStateStub["residencyCalls"] = [];
  const failUnavailableCalls: AtomicRuntimeStateStub["failUnavailableCalls"] =
    [];
  const deliveredWorkIds: string[] = [];
  const failedRunIds: string[] = [];
  const settledSteerIds: string[] = [];
  let recentlyUsed: readonly string[] = [];
  let failUnavailableOverride: Error | null = null;
  let nextSequence = 0;

  const syncWorkState = (ref: ExecutionContextRef): void => {
    const key = encodeExecutionContextRef(ref);
    const items = waitingByKey.get(key) ?? [];
    const maxSeq = items.reduce(
      (max, item) => (item.sequence > max ? item.sequence : max),
      0,
    );
    inMemory.putWorkState(
      ref.kind === "meta"
        ? { kind: "meta", agent_id: ref.agentId, room_id: ref.roomId }
        : ref.kind === "alter_ego"
          ? { kind: "alter_ego", agent_id: ref.agentId, task_id: ref.taskId }
          : {
              kind: "document",
              agent_id: ref.agentId,
              document_id: ref.documentId,
            },
      {
        has_queued_runs: items.length > 0,
        has_pending_work: items.length > 0,
        max_input_sequence: String(maxSeq),
      },
    );
  };

  const wireRefToLocal = (ref: RuntimeContext["ref"]): ExecutionContextRef =>
    ref.kind === "meta"
      ? metaRef(ref.agent_id, ref.room_id)
      : ref.kind === "alter_ego"
        ? { kind: "alter_ego", agentId: ref.agent_id, taskId: ref.task_id }
        : {
            kind: "document",
            agentId: ref.agent_id,
            documentId: ref.document_id,
          };

  const client = new Proxy(inMemory.client, {
    get(target, property, receiver) {
      if (property === "startEpoch") {
        return async () => ({
          interrupted_run_ids: [],
          waiting_context_keys: [...waitingByKey.entries()]
            .filter(([, items]) => items.length > 0)
            .map(([key]) => key),
        });
      }
      if (property === "listRecentlyUsedContexts") {
        return async () => [...recentlyUsed];
      }
      if (property === "listWaitingContexts") {
        return async () =>
          [...waitingByKey.entries()]
            .filter(([, items]) => items.length > 0)
            .map(([key]) => key);
      }
      if (property === "claimRun") {
        return async (
          body: Parameters<TeamHubRuntimeStateClient["claimRun"]>[0],
        ) => {
          const items = waitingByKey.get(body.context_key) ?? [];
          if (items.length > 0) {
            for (const item of items) deliveredWorkIds.push(item.id);
            waitingByKey.set(body.context_key, []);
            const ctx = await target.getContext(body.context_key);
            syncWorkState(wireRefToLocal(ctx.ref));
          }
          return { claimed: false as const };
        };
      }
      if (property === "setContextResidency") {
        return async (
          body: Parameters<TeamHubRuntimeStateClient["setContextResidency"]>[0],
        ) => {
          const items = waitingByKey.get(body.context_key) ?? [];
          if (
            body.target_residency === "suspended" &&
            body.only_if_no_waiting_work &&
            items.length > 0
          ) {
            residencyCalls.push({
              contextKey: body.context_key,
              targetResidency: body.target_residency,
              onlyIfNoWaitingWork: true,
              status: 409,
            });
            throw new TeamHubRuntimeStateError(
              409,
              "Execution Context still has waiting work",
              "CONTEXT_HAS_WAITING_WORK",
            );
          }
          const updated = await target.setContextResidency(body);
          residencyCalls.push({
            contextKey: body.context_key,
            targetResidency: body.target_residency,
            ...(body.only_if_no_waiting_work
              ? { onlyIfNoWaitingWork: true }
              : {}),
            status: 200,
          });
          return updated;
        };
      }
      if (property === "failUnavailableWaiting") {
        return async (
          body: Parameters<
            NonNullable<TeamHubRuntimeStateClient["failUnavailableWaiting"]>
          >[0],
        ) => {
          failUnavailableCalls.push({
            contextKey: body.context_key,
            minWaitMs: body.min_wait_ms,
            failureCode: body.failure.code,
            runtimeType: body.failure.runtime_type,
            error: body.error,
            suspendIfEmpty: body.suspend_if_empty,
          });
          if (failUnavailableOverride) throw failUnavailableOverride;
          const cutoffMs = Date.now() - body.min_wait_ms;
          const items = waitingByKey.get(body.context_key) ?? [];
          const kept: WaitingWorkItem[] = [];
          const newlyFailedRunIds: string[] = [];
          let settledSteerCount = 0;
          let earliestFreshMs: number | undefined;
          for (const item of items) {
            if (item.createdAtMs <= cutoffMs) {
              if (item.kind === "run") {
                newlyFailedRunIds.push(item.id);
                failedRunIds.push(item.id);
              } else {
                settledSteerCount += 1;
                settledSteerIds.push(item.id);
              }
            } else {
              kept.push(item);
              if (
                earliestFreshMs === undefined ||
                item.createdAtMs < earliestFreshMs
              ) {
                earliestFreshMs = item.createdAtMs;
              }
            }
          }
          waitingByKey.set(body.context_key, kept);
          const ctx = await target.getContext(body.context_key);
          syncWorkState(wireRefToLocal(ctx.ref));
          let updatedContext: RuntimeContext = ctx;
          let suspended = false;
          if (body.suspend_if_empty && kept.length === 0) {
            if (ctx.target_residency === "active") {
              updatedContext = await target.setContextResidency({
                context_key: body.context_key,
                expected_revision: ctx.state_revision,
                target_residency: "suspended",
              });
            }
            suspended = true;
          }
          return {
            skipped_running: false,
            failed_run_ids: newlyFailedRunIds,
            settled_steer_count: settledSteerCount,
            remaining_waiting_count: kept.length,
            ...(earliestFreshMs !== undefined
              ? {
                  next_eligible_at: new Date(
                    earliestFreshMs + body.min_wait_ms,
                  ).toISOString(),
                  retry_after_ms: Math.max(
                    0,
                    earliestFreshMs + body.min_wait_ms - Date.now(),
                  ),
                }
              : {}),
            suspended,
            context: updatedContext,
          };
        };
      }
      return Reflect.get(target, property, receiver);
    },
  });

  return {
    client,
    residencyCalls,
    failUnavailableCalls,
    deliveredWorkIds,
    failedRunIds,
    settledSteerIds,
    enqueueWork: (ref, kind, id, createdAtMs = Date.now()) => {
      const key = encodeExecutionContextRef(ref);
      const list = waitingByKey.get(key) ?? [];
      nextSequence += 1;
      list.push({ id, kind, createdAtMs, sequence: nextSequence });
      waitingByKey.set(key, list);
      syncWorkState(ref);
    },
    setRecentlyUsed: (keys) => {
      recentlyUsed = keys;
    },
    setFailUnavailableError: (error) => {
      failUnavailableOverride = error;
    },
  };
};

/**
 * Wraps a real RunnerGateway so ensureReadyLocalAgentRunner validates through
 * the real requireLocalPlacement + diagnostic gates and returns revision 1
 * when ready without requiring a live Daemon ensure round-trip.
 */
const stubLocalMcpRelay = {
  register: () => [],
  rebind: () => undefined,
  revoke: () => undefined,
};

const stubContextViewContent = {
  snapshot: async () => ({
    viewDigest: "digest-1",
    release: () => undefined,
  }),
  contentUrl: () => "http://127.0.0.1:0/content",
  handle: async () => new Response(null, { status: 404 }),
};

const wrapGatewayForActivation = (
  gateway: RunnerGateway,
  hooks?: {
    readonly onEnsure?: (input: {
      readonly agentId: string;
      readonly runtimeType: LocalRuntimeType;
      readonly modelId?: string;
    }) => void;
    readonly onRequirePlacement?: (input: {
      readonly runtimeType: LocalRuntimeType;
      readonly modelId: string;
      readonly ownerActorId: string;
    }) => void;
  },
): RunnerGateway =>
  new Proxy(gateway, {
    get(target, property) {
      if (property === "contextViewContent") {
        return stubContextViewContent;
      }
      if (property === "requireLocalPlacement") {
        return (
          requirement: Parameters<RunnerGateway["requireLocalPlacement"]>[0],
          modelId: Parameters<RunnerGateway["requireLocalPlacement"]>[1],
          reasoningEffort?: Parameters<
            RunnerGateway["requireLocalPlacement"]
          >[2],
        ) => {
          hooks?.onRequirePlacement?.({
            runtimeType: requirement.runtimeType,
            modelId,
            ownerActorId: requirement.ownerActorId,
          });
          return target.requireLocalPlacement(
            requirement,
            modelId,
            reasoningEffort,
          );
        };
      }
      if (property === "ensureReadyLocalAgentRunner") {
        return async (
          input: Parameters<RunnerGateway["ensureReadyLocalAgentRunner"]>[0],
        ) => {
          hooks?.onEnsure?.({
            agentId: input.agentId,
            runtimeType: input.placement.runtimeType,
            modelId: input.modelId,
          });
          target.requireLocalPlacement(
            input.placement,
            input.modelId ?? `${input.placement.runtimeType}-default`,
          );
          return 1;
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

const FAKE_TIMER_OPTIONS = {
  now: new Date("2026-12-22T00:00:00.000Z"),
  toFake: [
    "setTimeout",
    "clearTimeout",
    "setInterval",
    "clearInterval",
    "Date",
  ] as const,
};

const realSetTimeout = globalThis.setTimeout.bind(globalThis);

/** Flushes both fake microtasks and real libuv I/O (fs.promises) until `check` passes. */
const waitUntil = async (
  check: () => Promise<boolean> | boolean,
  timeoutMs = 5_000,
): Promise<void> => {
  const deadline = performance.now() + timeoutMs;
  let spins = 0;
  while (performance.now() < deadline) {
    if (await check()) return;
    spins += 1;
    if (spins < 10) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    } else {
      await new Promise<void>((resolve) => realSetTimeout(resolve, 5));
    }
  }
};

/** Advances fake time in bounded steps, optionally sending runner heartbeats and flushing real libuv I/O after each step. */
const advanceTimeWithIO = async (
  totalMs: number,
  stepMs = 15_000,
  onStep?: () => Promise<void>,
): Promise<void> => {
  let remaining = totalMs;
  while (remaining > 0) {
    const chunk = Math.min(remaining, stepMs);
    await vi.advanceTimersByTimeAsync(chunk);
    if (onStep) await onStep();
    await new Promise<void>((resolve) => realSetTimeout(resolve, 2));
    remaining -= chunk;
  }
};

describe("Issue #1999 per-runtime availability and atomic waiting convergence", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("Scenario 1: isolates ready codex from unready antigravity across T=120s (>94s) with zero residency churn, then restores and delivers once", async () => {
    vi.useFakeTimers({
      ...FAKE_TIMER_OPTIONS,
      toFake: [...FAKE_TIMER_OPTIONS.toFake],
    });
    const root = await mkdtemp(path.join(os.tmpdir(), "linger-1999-s1-"));
    const loggedLines: string[] = [];
    setAgentLogOptions({ format: "json" });
    const stdoutSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation((chunk) => {
        loggedLines.push(String(chunk));
        return true;
      });
    const stderrSpy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation((chunk) => {
        loggedLines.push(String(chunk));
        return true;
      });

    const realGateway = createTestRunnerGateway({
      heartbeatIntervalMs: 60_000,
    });
    const [codexDiag, claudeDiag, piDiag] = runtimeDiagnostics({
      ready: ["codex"],
    });
    const connection = await realGateway.acceptConnection(
      authenticatedPrincipal(),
      {
        ...hello(),
        runtimes: ["codex"],
        runtime_diagnostics: [
          codexDiag,
          claudeDiag,
          piDiag,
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
        ],
        workspace_grants: [
          {
            grant_id: "grant-owner",
            tenant_id: "tenant-acme",
            label: "Owner workspace",
            mode: "workspace-write",
            scope: "owner",
          },
        ],
      },
      new RecordingPeer(),
    );
    const inMemory = createInMemoryTeamHubRuntimeState();
    putLocalAgent(inMemory, "agent-codex", "codex", "codex-default");
    putLocalAgent(inMemory, "agent-ag", "antigravity", "ag-pro");
    const stub = createAtomicRuntimeStateStub(inMemory);

    const codexIdle = metaRef("agent-codex", "room-codex-idle");
    const codexQueued = metaRef("agent-codex", "room-codex-queued");
    const agIdle = metaRef("agent-ag", "room-ag-idle");
    const agQueued = metaRef("agent-ag", "room-ag-queued");
    const agSteered = metaRef("agent-ag", "room-ag-steered");

    for (const ref of [codexIdle, agIdle]) {
      await inMemory.client.ensureContext({
        ref: { kind: "meta", agent_id: ref.agentId, room_id: ref.roomId },
        target_residency: "suspended",
      });
    }
    for (const ref of [codexQueued, agQueued, agSteered]) {
      await inMemory.client.ensureContext({
        ref: { kind: "meta", agent_id: ref.agentId, room_id: ref.roomId },
        target_residency: "active",
      });
    }
    stub.enqueueWork(codexQueued, "run", "run-codex-1");
    stub.enqueueWork(agQueued, "run", "run-ag-1");
    stub.enqueueWork(agSteered, "steer", "steer-ag-1");
    stub.setRecentlyUsed([
      encodeExecutionContextRef(codexIdle),
      encodeExecutionContextRef(agIdle),
    ]);

    const app = createAgentManagerApplication({
      identityResolver: {
        resolveIdentity: async (agentId) => ({
          actorId: `actor-${agentId}`,
          agentType: "general",
          sponsor: { actorId: "actor-alice", displayName: "Alice" },
        }),
      },
      stateBackend: { kind: "teamhub", client: stub.client },
      runnerGateway: wrapGatewayForActivation(realGateway),
      localMcpRelay: stubLocalMcpRelay,
      contextHost: await createAgentContextHost({ rootPath: root }),
      contextViewSessions: createContextViewSessions(),
    });
    const abort = new AbortController();
    try {
      // Simulate daemon heartbeat 200 OK while antigravity remains unhealthy.
      await connection.receive({
        type: "runner.heartbeat",
        protocol_version: "2",
        runner_id: "runner-local",
        sent_at: "2026-12-22T00:00:05.000Z",
        active_operation_ids: [],
      });
      await app.startRuntimeState(abort.signal);
      await app.agentManager.restore();
      const restartRestore = app.restoreRecentlyUsedRuntimeContexts(
        abort.signal,
      );
      await waitUntil(
        async () =>
          (await app.agentManager.getContextStatus(codexIdle)) === "active" &&
          stub.deliveredWorkIds.includes("run-codex-1"),
      );

      // Codex is unblocked immediately: idle restored to active & queued delivered.
      expect(await app.agentManager.getContextStatus(codexIdle)).toBe("active");
      expect(stub.deliveredWorkIds).toContain("run-codex-1");

      const sendHeartbeat = () =>
        connection.receive({
          type: "runner.heartbeat",
          protocol_version: "2",
          runner_id: "runner-local",
          sent_at: new Date(Date.now()).toISOString(),
          active_operation_ids: [],
        });
      // Advance to T=120s (> legacy 94s cliff) with continuous healthy heartbeats:
      // zero residency churn for parked idle AG, zero 409s, zero manager.restart_restore_failed logs.
      await advanceTimeWithIO(120_000, 30_000, sendHeartbeat);
      expect(
        stub.residencyCalls.filter(
          (call) => call.contextKey === encodeExecutionContextRef(agIdle),
        ),
      ).toEqual([]);
      expect(stub.residencyCalls.filter((call) => call.status === 409)).toEqual(
        [],
      );
      expect(
        loggedLines.some((line) =>
          line.includes("manager.restart_restore_failed"),
        ),
      ).toBe(false);
      expect(await app.agentManager.getContextStatus(agIdle)).toBeNull();

      // At T=120s, Antigravity diagnostics recover with models.
      await connection.receive({
        type: "runner.runtime_diagnostics",
        protocol_version: "2",
        runner_id: "runner-local",
        sent_at: "2026-12-22T00:02:00.000Z",
        revision: 2,
        runtime_diagnostics: [
          codexDiag,
          claudeDiag,
          piDiag,
          {
            type: "antigravity",
            status: "ready",
            protocol: "acp",
            checked_at: "2026-12-22T00:02:00.000Z",
            models: [
              { id: "ag-pro", label: "AG Pro", allowed_reasoning_effort: [] },
            ],
          },
        ],
      });
      await waitUntil(
        async () =>
          (await app.agentManager.getContextStatus(agIdle)) === "active" &&
          stub.deliveredWorkIds.includes("run-ag-1") &&
          stub.deliveredWorkIds.includes("steer-ag-1"),
      );
      await restartRestore;

      // Antigravity idle context restores once; queued & steered deliver exactly once.
      expect(await app.agentManager.getContextStatus(agIdle)).toBe("active");
      expect(
        stub.residencyCalls.filter(
          (call) => call.contextKey === encodeExecutionContextRef(agIdle),
        ),
      ).toHaveLength(1);
      expect(
        stub.deliveredWorkIds.filter((id) => id === "run-ag-1"),
      ).toHaveLength(1);
      expect(
        stub.deliveredWorkIds.filter((id) => id === "steer-ag-1"),
      ).toHaveLength(1);
      expect(stub.failedRunIds).toEqual([]);
      expect(stub.settledSteerIds).toEqual([]);
      expect(
        loggedLines.some((line) =>
          line.includes("manager.restart_restore_failed"),
        ),
      ).toBe(false);
    } finally {
      abort.abort();
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
      setAgentLogOptions();
      await app.agentManager.close();
      await app.closeRuntimeHosts();
      connection.disconnect();
      realGateway.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("Scenario 2: settles continuous unavailability via atomic TeamHub endpoint, protects fresh B via next_eligible_at, stops wakes, and never switches runtime/model", async () => {
    vi.useFakeTimers({
      ...FAKE_TIMER_OPTIONS,
      toFake: [...FAKE_TIMER_OPTIONS.toFake],
    });
    const root = await mkdtemp(path.join(os.tmpdir(), "linger-1999-s2-"));
    const realGateway = createTestRunnerGateway({
      heartbeatIntervalMs: 60_000,
    });
    const [codexDiag, claudeDiag, piDiag] = runtimeDiagnostics({
      ready: ["codex"],
    });
    const connection = await realGateway.acceptConnection(
      authenticatedPrincipal(),
      {
        ...hello(),
        runtimes: ["codex"],
        runtime_diagnostics: [
          codexDiag,
          claudeDiag,
          piDiag,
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
        ],
        workspace_grants: [
          {
            grant_id: "grant-owner",
            tenant_id: "tenant-acme",
            label: "Owner workspace",
            mode: "workspace-write",
            scope: "owner",
          },
        ],
      },
      new RecordingPeer(),
    );
    const inMemory = createInMemoryTeamHubRuntimeState();
    putLocalAgent(inMemory, "agent-codex", "codex", "codex-default");
    putLocalAgent(inMemory, "agent-ag", "antigravity", "ag-pro");
    const stub = createAtomicRuntimeStateStub(inMemory);

    const codexQueued = metaRef("agent-codex", "room-codex-ok");
    const agIdle = metaRef("agent-ag", "room-ag-idle-parked");
    const agQueued = metaRef("agent-ag", "room-ag-continuous");
    const agSteered = metaRef("agent-ag", "room-ag-steered");

    await inMemory.client.ensureContext({
      ref: { kind: "meta", agent_id: agIdle.agentId, room_id: agIdle.roomId },
      target_residency: "suspended",
    });
    for (const ref of [codexQueued, agQueued, agSteered]) {
      await inMemory.client.ensureContext({
        ref: { kind: "meta", agent_id: ref.agentId, room_id: ref.roomId },
        target_residency: "active",
      });
    }
    const t0 = Date.now();
    stub.enqueueWork(codexQueued, "run", "run-codex-ok", t0);
    stub.enqueueWork(agQueued, "run", "run-ag-old-A", t0);
    stub.enqueueWork(agSteered, "steer", "steer-ag-old", t0);
    stub.setRecentlyUsed([encodeExecutionContextRef(agIdle)]);

    const placementChecks: Array<{
      runtimeType: string;
      modelId: string;
      ownerActorId: string;
    }> = [];
    const app = createAgentManagerApplication({
      identityResolver: {
        resolveIdentity: async (agentId) => ({
          actorId: `actor-${agentId}`,
          agentType: "general",
          sponsor: { actorId: "actor-alice", displayName: "Alice" },
        }),
      },
      stateBackend: { kind: "teamhub", client: stub.client },
      runnerGateway: wrapGatewayForActivation(realGateway, {
        onRequirePlacement: (entry) => placementChecks.push(entry),
      }),
      localMcpRelay: stubLocalMcpRelay,
      contextHost: await createAgentContextHost({ rootPath: root }),
      contextViewSessions: createContextViewSessions(),
    });
    const abort = new AbortController();
    try {
      await app.startRuntimeState(abort.signal);
      await app.agentManager.restore();
      void app.restoreRecentlyUsedRuntimeContexts(abort.signal);
      await waitUntil(() => stub.deliveredWorkIds.includes("run-codex-ok"));

      // Codex delivers immediately while idle AG stays parked with zero residency writes.
      expect(stub.deliveredWorkIds).toEqual(["run-codex-ok"]);
      expect(
        stub.residencyCalls.filter(
          (call) => call.contextKey === encodeExecutionContextRef(agIdle),
        ),
      ).toEqual([]);

      const sendHeartbeat = () =>
        connection.receive({
          type: "runner.heartbeat",
          protocol_version: "2",
          runner_id: "runner-local",
          sent_at: new Date(Date.now()).toISOString(),
          active_operation_ids: [],
        });

      // At T=500s, a fresher input B arrives on agQueued before the 750s budget expires.
      await advanceTimeWithIO(500_000, 30_000, sendHeartbeat);
      stub.enqueueWork(agQueued, "run", "run-ag-fresh-B", Date.now());

      // Advance past the 750s 5-retry window (30+60+120+240+300 = 750s) with healthy heartbeats.
      await advanceTimeWithIO(260_000, 20_000, sendHeartbeat);
      await waitUntil(
        () =>
          stub.failedRunIds.includes("run-ag-old-A") &&
          stub.settledSteerIds.includes("steer-ag-old"),
      );

      // Old run A and old orphan steer are atomically settled; fresh B is PROTECTED!
      expect(stub.failedRunIds).toContain("run-ag-old-A");
      expect(stub.failedRunIds).not.toContain("run-ag-fresh-B");
      expect(stub.settledSteerIds).toContain("steer-ag-old");
      expect(
        (await inMemory.client.getContext(encodeExecutionContextRef(agSteered)))
          .target_residency,
      ).toBe("suspended");
      expect(
        (await inMemory.client.getContext(encodeExecutionContextRef(agQueued)))
          .target_residency,
      ).toBe("active");

      // Advance another 510s so fresh B reaches its own 750s wait window (500s + 750s = 1250s).
      await advanceTimeWithIO(510_000, 30_000, sendHeartbeat);
      await waitUntil(() => stub.failedRunIds.includes("run-ag-fresh-B"));
      expect(stub.failedRunIds).toContain("run-ag-fresh-B");
      expect(
        (await inMemory.client.getContext(encodeExecutionContextRef(agQueued)))
          .target_residency,
      ).toBe("suspended");

      // ListWaitingContexts is completely empty -> RunWakeDispatcher stops waking.
      expect(await stub.client.listWaitingContexts()).toEqual([]);

      // Failure payload carried structured runtime info and never switched runtime/model.
      expect(stub.failUnavailableCalls.length).toBeGreaterThanOrEqual(3);
      for (const call of stub.failUnavailableCalls) {
        expect(call.failureCode).toBe("computer_unavailable");
        expect(call.runtimeType).toBe("antigravity");
        expect(call.error).toContain("RUNTIME_DIAGNOSTIC_FAILED");
      }
      const agChecks = placementChecks.filter(
        (entry) => entry.runtimeType === "antigravity",
      );
      expect(agChecks.length).toBeGreaterThan(0);
      for (const attempt of agChecks) {
        expect(attempt.runtimeType).toBe("antigravity");
        expect(attempt.modelId).toBe("ag-pro");
        expect(attempt.ownerActorId).toBe("actor-alice");
      }
    } finally {
      abort.abort();
      await app.agentManager.close();
      await app.closeRuntimeHosts();
      connection.disconnect();
      realGateway.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("protects concurrent ordinary Inbox input during #prepareContext rollback and degrades cleanly on rolling-upgrade 405", async () => {
    vi.useFakeTimers({
      ...FAKE_TIMER_OPTIONS,
      toFake: [...FAKE_TIMER_OPTIONS.toFake],
    });
    const root = await mkdtemp(path.join(os.tmpdir(), "linger-1999-bounds-"));
    const realGateway = createTestRunnerGateway({
      heartbeatIntervalMs: 60_000,
    });
    const [codexDiag, claudeDiag, piDiag] = runtimeDiagnostics({
      ready: ["codex"],
    });
    const connection = await realGateway.acceptConnection(
      authenticatedPrincipal(),
      {
        ...hello(),
        runtimes: ["codex"],
        runtime_diagnostics: [
          codexDiag,
          claudeDiag,
          piDiag,
          {
            type: "antigravity",
            status: "error",
            protocol: "acp",
            checked_at: "2026-12-22T00:00:00.000Z",
            models: [],
            error: {
              code: "RUNTIME_DIAGNOSTIC_FAILED",
              message: "Antigravity catalog empty",
            },
          },
        ],
        workspace_grants: [
          {
            grant_id: "grant-owner",
            tenant_id: "tenant-acme",
            label: "Owner workspace",
            mode: "workspace-write",
            scope: "owner",
          },
        ],
      },
      new RecordingPeer(),
    );
    const inMemory = createInMemoryTeamHubRuntimeState();
    putLocalAgent(inMemory, "agent-codex", "codex", "codex-default");
    putLocalAgent(inMemory, "agent-ag", "antigravity", "ag-pro");
    const stub = createAtomicRuntimeStateStub(inMemory);

    const presenceRef = metaRef("agent-codex", "room-presence-race");
    const presenceKey = encodeExecutionContextRef(presenceRef);
    await inMemory.client.ensureContext({
      ref: {
        kind: "meta",
        agent_id: "agent-codex",
        room_id: "room-presence-race",
      },
      target_residency: "suspended",
    });

    const agRef = metaRef("agent-ag", "room-ag-rolling");
    const agKey = encodeExecutionContextRef(agRef);
    await inMemory.client.ensureContext({
      ref: { kind: "meta", agent_id: "agent-ag", room_id: "room-ag-rolling" },
      target_residency: "active",
    });
    stub.enqueueWork(agRef, "run", "run-ag-rolling", Date.now());

    const mcpError = new TeamHubMcpContextResolverError("resolver_unavailable");
    const admissionError = new LocalRuntimeAdmissionUnavailableError(
      'Local Computer runtime "antigravity" is unavailable (status: error, RUNTIME_DIAGNOSTIC_FAILED)',
      {
        diagnosticStatus: "error",
        diagnosticCode: "RUNTIME_DIAGNOSTIC_FAILED",
      },
    );
    expect(classifyContextRestoreRetryCategory({ error: mcpError })).toBe(
      "mcp_transient",
    );
    expect(classifyContextRestoreRetryCategory({ error: admissionError })).toBe(
      "runtime_admission_unavailable",
    );
    expect(resolveContextRestoreMaxRetryAttempts({ error: mcpError })).toBe(6);
    expect(
      resolveContextRestoreMaxRetryAttempts({ error: admissionError }),
    ).toBe(5);
    expect(isRecoverableContextRestoreFailure({ error: admissionError })).toBe(
      true,
    );
    expect(
      resolveContextRestoreRetryDelayMs({
        error: admissionError,
        ref: agRef,
        retryAttempt: 1,
      }),
    ).toBe(30_000);

    let presenceAttempts = 0;
    const gateway = wrapGatewayForActivation(realGateway, {
      onEnsure: ({ agentId }) => {
        if (agentId === "agent-codex") {
          presenceAttempts += 1;
          if (presenceAttempts === 1) {
            // Ordinary Inbox input arrives concurrently while presence activation fails.
            stub.enqueueWork(presenceRef, "run", "run-concurrent-inbox");
            throw new Error("transient presence start failure");
          }
        }
      },
    });

    const app = createAgentManagerApplication({
      identityResolver: {
        resolveIdentity: async (agentId) => ({
          actorId: `actor-${agentId}`,
          agentType: "general",
          sponsor: { actorId: "actor-alice", displayName: "Alice" },
        }),
      },
      stateBackend: { kind: "teamhub", client: stub.client },
      runnerGateway: gateway,
      localMcpRelay: stubLocalMcpRelay,
      contextHost: await createAgentContextHost({ rootPath: root }),
      contextViewSessions: createContextViewSessions(),
    });
    const abort = new AbortController();
    try {
      await app.startRuntimeState(abort.signal);
      await app.agentManager.restore();

      app.prepareRuntimeContextForPresence(presenceKey);
      await waitUntil(() =>
        stub.residencyCalls.some(
          (call) =>
            call.contextKey === presenceKey &&
            call.onlyIfNoWaitingWork === true &&
            call.status === 409,
        ),
      );
      expect(presenceAttempts).toBeGreaterThanOrEqual(1);
      expect(
        stub.residencyCalls.some(
          (call) =>
            call.contextKey === presenceKey &&
            call.onlyIfNoWaitingWork === true &&
            call.status === 409,
        ),
      ).toBe(true);
      expect(
        (await inMemory.client.getContext(presenceKey)).target_residency,
      ).toBe("active");

      // Rolling-upgrade 405 from older TeamHub pauses convergence cleanly so
      // repeated RunWakeDispatcher periodic scans over 1660s+ never restart the budget,
      // while a newer input (higher max_input_sequence) unpauses cleanly.
      const sendHeartbeat = () =>
        connection.receive({
          type: "runner.heartbeat",
          protocol_version: "2",
          runner_id: "runner-local",
          sent_at: new Date(Date.now()).toISOString(),
          active_operation_ids: [],
        });
      stub.setFailUnavailableError(
        new TeamHubRuntimeStateError(405, "Method Not Allowed"),
      );
      await advanceTimeWithIO(760_000, 30_000, sendHeartbeat);
      await waitUntil(() =>
        stub.failUnavailableCalls.some((call) => call.contextKey === agKey),
      );
      const callsAfterFirstPause = stub.failUnavailableCalls.filter(
        (call) => call.contextKey === agKey,
      ).length;
      expect(callsAfterFirstPause).toBe(1);

      // Advance 900s more (total > 1660s) with active RunWakeDispatcher scans:
      // paused context MUST NOT restart retry budget or call failUnavailableWaiting again.
      for (let scan = 0; scan < 10; scan += 1) {
        await app.runWakes!.scanNow();
        await advanceTimeWithIO(90_000, 30_000, sendHeartbeat);
      }
      expect(
        stub.failUnavailableCalls.filter((call) => call.contextKey === agKey),
      ).toHaveLength(1);

      // A genuine new input (higher max_input_sequence) unpauses the context cleanly!
      stub.enqueueWork(agRef, "run", "run-ag-fresh-after-pause", Date.now());
      await app.runWakes!.scanNow();
      await advanceTimeWithIO(770_000, 30_000, sendHeartbeat);
      await waitUntil(
        () =>
          stub.failUnavailableCalls.filter((call) => call.contextKey === agKey)
            .length >= 2,
      );
      expect(
        stub.failUnavailableCalls.filter((call) => call.contextKey === agKey)
          .length,
      ).toBe(2);
    } finally {
      abort.abort();
      await app.agentManager.close();
      await app.closeRuntimeHosts();
      connection.disconnect();
      realGateway.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("handles in-flight ready generation short-circuit without same-gen loops, independent category budgets, closeAbort, and auth-required orphan steer settlement", async () => {
    vi.useFakeTimers({
      ...FAKE_TIMER_OPTIONS,
      toFake: [...FAKE_TIMER_OPTIONS.toFake],
    });
    const admissionError = new LocalRuntimeAdmissionUnavailableError(
      'Local Computer runtime "antigravity" is unavailable (status: error, RUNTIME_DIAGNOSTIC_FAILED)',
      {
        diagnosticStatus: "error",
        diagnosticCode: "RUNTIME_DIAGNOSTIC_FAILED",
      },
    );
    const mcpError = new TeamHubMcpContextResolverError("resolver_unavailable");
    const ref = metaRef("agent-ag", "room-gen");

    const runtime: LocalRuntimeSettings = {
      type: "local",
      model: "ag-pro",
      placement: {
        type: "local",
        computerId: "runner-local",
        tenantId: "tenant-acme",
        ownerActorId: "actor-alice",
        runtimeType: "antigravity",
        workspaceGrantId: "grant-owner",
        assignmentRevision: 1,
      },
    };
    const root = await mkdtemp(path.join(os.tmpdir(), "linger-1999-gen-"));
    const ghostStore = createInMemoryGhostStore<LocalRuntimeSettings>();
    await ghostStore.insert({
      agentId: "agent-ag",
      tenantId: "tenant-acme",
      revision: "1",
      agent: { name: "AG Agent", instructions: "Help" },
      runtime,
    });
    await ghostStore.setActorId("agent-ag", "actor-ag");
    const contextStore = createInMemoryExecutionContextStore();
    await contextStore.ensure(ref, "active");

    let activeCalls = 0;
    const failCallSignals: AbortSignal[] = [];
    let failAttemptCount = 0;

    const requestActiveSpy = vi
      .spyOn(ContextExecutor.prototype, "requestActive")
      .mockImplementation(async () => {
        activeCalls += 1;
        if (activeCalls === 1) {
          // Simulate a ready event arriving while attempt 1 is in flight.
          registry.wakeDeferredContextRestores(
            () => true,
            ["runner-local\0antigravity"],
          );
          throw admissionError;
        }
        if (activeCalls === 2) {
          // Still failing under the SAME generation -> must take normal 30s backoff.
          throw admissionError;
        }
        if (activeCalls === 3) {
          // Transient MCP error -> must NOT consume runtime_admission_unavailable budget.
          throw mcpError;
        }
        throw admissionError;
      });

    const registry = new ExecutorRegistry<LocalRuntimeSettings>({
      identityResolver: {
        resolveIdentity: async () => ({
          actorId: "actor-ag",
          agentType: "general",
          sponsor: { actorId: "actor-alice", displayName: "Alice" },
        }),
      },
      ghostStore,
      contextStore,
      executorServices: {
        activator: {
          activate: vi.fn(async () => {
            throw admissionError;
          }),
        },
        stateFactory: async ({ ref: stateRef }) =>
          new TestContextRuntimeState({
            databasePath: path.join(root, "gen-state.sqlite"),
            ref: stateRef,
          }),
      },
      features: createBuiltinAgentFeatures({
        services: {
          logger: {
            log: () => undefined,
            child() {
              return this;
            },
          },
        },
      }),
      restoreRecovery: {
        isRecoverable: ({ error }) =>
          isRecoverableContextRestoreFailure({ error }),
        classifyRetryCategory: ({ error }) =>
          classifyContextRestoreRetryCategory({ error }),
        maxRetryAttempts: ({ error }) =>
          error instanceof LocalRuntimeAdmissionUnavailableError ? 2 : 6,
        retryDelayMs: () => 30_000,
        readyScopeKey: (rt) =>
          `${rt.placement.computerId}\0${rt.placement.runtimeType}`,
        failUnavailableWaiting: async ({ signal }) => {
          failAttemptCount += 1;
          failCallSignals.push(signal);
          throw new TeamHubRuntimeStateError(503, "TeamHub restarting");
        },
      },
    });
    try {
      await registry.restore();
      // Attempt 1 failed with an in-flight ready transition -> short-circuited to 0ms.
      await vi.advanceTimersByTimeAsync(10);
      expect(activeCalls).toBe(2);

      // Same generation MUST NOT loop at 0ms — advancing 10s keeps activeCalls at 2.
      await vi.advanceTimersByTimeAsync(10_000);
      expect(activeCalls).toBe(2);

      // After 30s backoff, attempt 3 throws MCP error (independent category).
      await vi.advanceTimersByTimeAsync(20_000);
      expect(activeCalls).toBe(3);

      // Next retry after 30s throws admissionError (#2 of 2) -> still within budget.
      await vi.advanceTimersByTimeAsync(30_000);
      expect(activeCalls).toBe(4);
      expect(failAttemptCount).toBe(0);

      // Next retry after 30s throws admissionError (#3 > 2) -> exhausts budget & calls failUnavailableWaiting.
      await vi.advanceTimersByTimeAsync(30_000);
      expect(activeCalls).toBe(5);
      expect(failAttemptCount).toBe(1);
      expect(failCallSignals[0]?.aborted).toBe(false);

      // Closing registry while failUnavailableWaiting is in retry backoff aborts immediately!
      await registry.close();
      expect(failCallSignals[0]?.aborted).toBe(true);
    } finally {
      requestActiveSpy.mockRestore();
      await registry.close().catch(() => undefined);
    }

    // LocalRuntimeAuthenticationRequiredError settles orphaned steers via failUnavailableWaiting
    // using the authoritative pre-activation allowed_input_ids allowlist (never relative time
    // or sequence upper bounds alone), and never falls back to unbounded claim/finish when
    // unsupported or boundary is missing.
    const authFailWaiting = vi.fn(async () => ({
      skippedRunning: false,
      failedRunIds: ["run-auth-1"],
      settledSteerCount: 1,
      remainingWaitingCount: 0,
      suspended: false,
    }));
    const authRef = metaRef("agent-ag", "room-auth");
    const authState = Object.assign(
      new TestContextRuntimeState({
        databasePath: path.join(root, "auth-state.sqlite"),
        ref: authRef,
      }),
      {
        captureWaitingInputIds: vi.fn(async () => ["msg-auth-1"]),
        failUnavailableWaiting: authFailWaiting,
      },
    );
    const authExecutor = await createStandaloneExecutor<LocalRuntimeSettings>({
      activator: {
        activate: async () => {
          throw new LocalRuntimeAuthenticationRequiredError("antigravity");
        },
      },
      stateFactory: async () => authState,
      options: {
        ref: authRef,
        actorId: "actor-ag",
        tenantId: "tenant-acme",
        agent: { name: "AG Agent", instructions: "Help" },
        runtime,
        resources: { skills: [], mcpServers: [] },
        features: {
          prepareInput: (message) => message,
          onRunEvent: () => [],
          notificationContext: () => [],
          afterInboxInputAccepted: () => undefined,
        },
      },
    });
    try {
      await expect(authExecutor.requestActive("queued_input")).rejects.toThrow(
        LocalRuntimeAuthenticationRequiredError,
      );
      expect(authFailWaiting).toHaveBeenCalledTimes(1);
      expect(authFailWaiting).toHaveBeenCalledWith(
        expect.objectContaining({
          minWaitMs: 0,
          allowedInputIds: ["msg-auth-1"],
          suspendIfEmpty: false,
          failure: expect.objectContaining({
            code: "authentication_required",
            runtime_type: "antigravity",
          }),
        }),
      );
    } finally {
      await authExecutor.stop().catch(() => undefined);
    }

    // P1-1: Old TeamHub 404/405 ("unsupported") or missing/empty boundary MUST NOT fall back to claimLocalRun.
    for (const mode of [
      "unsupported",
      "missing_boundary",
      "empty_boundary",
    ] as const) {
      const claimSpy = vi.fn(async () => null);
      const unsupportedFail = vi.fn(async () => "unsupported" as const);
      const safeRef = metaRef("agent-ag", `room-auth-${mode}`);
      const safeState = Object.assign(
        new TestContextRuntimeState({
          databasePath: path.join(root, `auth-${mode}.sqlite`),
          ref: safeRef,
        }),
        {
          claimLocalRun: claimSpy,
          captureWaitingInputIds: vi.fn(async () =>
            mode === "missing_boundary"
              ? undefined
              : mode === "empty_boundary"
                ? []
                : ["msg-auth-safe"],
          ),
          failUnavailableWaiting: unsupportedFail,
        },
      );
      const safeExec = await createStandaloneExecutor<LocalRuntimeSettings>({
        activator: {
          activate: async () => {
            throw new LocalRuntimeAuthenticationRequiredError("antigravity");
          },
        },
        stateFactory: async () => safeState,
        options: {
          ref: safeRef,
          actorId: "actor-ag",
          tenantId: "tenant-acme",
          agent: { name: "AG Agent", instructions: "Help" },
          runtime,
          resources: { skills: [], mcpServers: [] },
          features: {
            prepareInput: (message) => message,
            onRunEvent: () => [],
            notificationContext: () => [],
            afterInboxInputAccepted: () => undefined,
          },
        },
      });
      try {
        await expect(safeExec.requestActive("queued_input")).rejects.toThrow(
          LocalRuntimeAuthenticationRequiredError,
        );
        expect(claimSpy).not.toHaveBeenCalled();
        expect(unsupportedFail).toHaveBeenCalledTimes(
          mode === "unsupported" ? 1 : 0,
        );
      } finally {
        await safeExec.stop().catch(() => undefined);
      }
    }

    vi.useRealTimers();
    await rm(root, { recursive: true, force: true });
  });

  it("Round 1 regressions: P2-1 in-flight ready before 59s timer, P2-5 old TeamHub 400 safe skip, P2-6 400 pause across periodic scans, P2-7 ready preserves MCP backoff, P2-8 clock-skew-immune retryAfterMs, Nit scope reclamation", async () => {
    vi.useFakeTimers({
      ...FAKE_TIMER_OPTIONS,
      toFake: [...FAKE_TIMER_OPTIONS.toFake],
    });
    const root = await mkdtemp(path.join(os.tmpdir(), "linger-1999-r1-"));
    const runtime: LocalRuntimeSettings = {
      type: "local",
      model: "ag-pro",
      placement: {
        type: "local",
        computerId: "runner-local",
        tenantId: "tenant-acme",
        ownerActorId: "actor-alice",
        runtimeType: "antigravity",
        workspaceGrantId: "grant-owner",
        assignmentRevision: 1,
      },
    };
    const admissionError = new LocalRuntimeAdmissionUnavailableError(
      'Local Computer runtime "antigravity" is unavailable (status: error, RUNTIME_DIAGNOSTIC_FAILED)',
      {
        diagnosticStatus: "error",
        diagnosticCode: "RUNTIME_DIAGNOSTIC_FAILED",
      },
    );
    const mcpError = new TeamHubMcpContextResolverError("resolver_unavailable");
    const offlineError = new LocalComputerOfflineError(
      "Local Computer is offline",
    );

    try {
      // P2-8 / R2 P2-5: Server-computed retryAfterMs is immune to +/-30m clock skew,
      // and when an older server omits retryAfterMs, never subtract Date.now() from
      // nextEligibleAt (always use fixed bounded 30_000ms recheck delay).
      const serverNextAt = new Date(Date.now() + 749_000).toISOString();
      expect(
        computeUnavailableRecheckDelayMs({
          retryAfterMs: 749_000,
          nextEligibleAt: serverNextAt,
        }),
      ).toBe(749_050);
      const dateNowSpy = vi.spyOn(Date, "now");
      try {
        const baseNow = 1_800_000_000_000;
        const nextAt59s = new Date(baseNow + 59_000).toISOString();
        dateNowSpy.mockReturnValue(baseNow + 30 * 60_000);
        expect(
          computeUnavailableRecheckDelayMs({ nextEligibleAt: nextAt59s }),
        ).toBe(30_000);
        dateNowSpy.mockReturnValue(baseNow - 30 * 60_000);
        expect(
          computeUnavailableRecheckDelayMs({ nextEligibleAt: nextAt59s }),
        ).toBe(30_000);
      } finally {
        dateNowSpy.mockRestore();
      }

      // Nit / R2 Nit: ReadyWakeGenerationTracker reclaims per-(computerId, runtimeType)
      // generations once idle, including overlapping FIFO track() completions on the same key.
      const tracker = new ReadyWakeGenerationTracker<LocalRuntimeSettings>();
      for (let i = 0; i < 100; i += 1) {
        const scope = `ephemeral-computer-${i}\0antigravity`;
        const ctxKey = encodeExecutionContextRef(metaRef("agent-ag", `r-${i}`));
        tracker.retainScope(scope);
        await tracker.track(ctxKey, scope, runtime, async () => {
          tracker.bump(() => true, [scope]);
        });
        tracker.markShortCircuited(ctxKey, scope);
        tracker.releaseScope(scope);
        tracker.clearKey(ctxKey);
      }
      // Overlapping FIFO completion on the same key must NOT resurrect finished call 1.
      const fifoKey = encodeExecutionContextRef(
        metaRef("agent-ag", "r-fifo-overlap"),
      );
      const fifoScope = "fifo-computer\0antigravity";
      let releaseFirst!: () => void;
      let releaseSecond!: () => void;
      const firstTrack = tracker.track(
        fifoKey,
        fifoScope,
        runtime,
        () => new Promise<void>((resolve) => (releaseFirst = resolve)),
      );
      const secondTrack = tracker.track(
        fifoKey,
        fifoScope,
        runtime,
        () => new Promise<void>((resolve) => (releaseSecond = resolve)),
      );
      tracker.bump(() => true, [fifoScope]);
      expect(tracker.trackedScopeCount).toBe(1);
      releaseFirst();
      await firstTrack;
      expect(tracker.trackedScopeCount).toBe(1);
      releaseSecond();
      await secondTrack;
      // Bumping completely idle computers allocates zero entries.
      tracker.bump(() => false, ["never-active\0codex"]);
      expect(tracker.trackedScopeCount).toBe(0);

      // P2-1: In-flight ready event during failUnavailableWaiting returning remaining=1 + 59s retryAfterMs
      // MUST NOT arm the 59s timer; it immediately wakes via onRecoveredDuringConvergence instead.
      const p21Ref = metaRef("agent-ag", "room-p21");
      const p21Key = encodeExecutionContextRef(p21Ref);
      const p21Scope = "runner-local\0antigravity";
      const p21Tracker = new ReadyWakeGenerationTracker<LocalRuntimeSettings>();
      const onRecheckLater = vi.fn(async () => undefined);
      const onRecovered = vi.fn();
      const onPause = vi.fn();
      await convergeUnavailableWaitingWork({
        key: p21Key,
        ref: p21Ref,
        runtime,
        error: admissionError,
        minWaitMs: 750_000,
        scopeKey: p21Scope,
        readyGenBefore: undefined,
        signal: new AbortController().signal,
        readyTracker: p21Tracker,
        failUnavailableWaiting: async () => {
          // Exact matching ready arrives while RPC is in flight.
          p21Tracker.bump(() => true, [p21Scope]);
          return {
            skippedRunning: false,
            failedRunIds: [],
            settledSteerCount: 0,
            remainingWaitingCount: 1,
            retryAfterMs: 59_000,
            nextEligibleAt: new Date(Date.now() + 59_000).toISOString(),
            suspended: false,
          };
        },
        logger: {
          log: () => undefined,
          child() {
            return this;
          },
        },
        hasDeferredRestore: () => false,
        onSuspended: async () => undefined,
        onRecheckLater,
        onPauseConvergence: onPause,
        onRecoveredDuringConvergence: onRecovered,
      });
      expect(onRecheckLater).not.toHaveBeenCalled();
      expect(onPause).not.toHaveBeenCalled();
      expect(onRecovered).toHaveBeenCalledTimes(1);

      // P2-5: Old TeamHub rejecting only_if_no_waiting_work with 400 INVALID_REQUEST
      // returns "unsupported" without issuing any second unguarded suspended write.
      const inMemory = createInMemoryTeamHubRuntimeState();
      putLocalAgent(inMemory, "agent-ag", "antigravity", "ag-pro");
      const p25Ref = metaRef("agent-ag", "room-p25");
      const p25Key = encodeExecutionContextRef(p25Ref);
      await inMemory.client.ensureContext({
        ref: { kind: "meta", agent_id: "agent-ag", room_id: "room-p25" },
        target_residency: "active",
      });
      let setResidencyAttempts = 0;
      const oldTeamHubClient = new Proxy(inMemory.client, {
        get(target, prop) {
          if (prop === "setContextResidency") {
            return async (
              body: Parameters<
                TeamHubRuntimeStateClient["setContextResidency"]
              >[0],
            ) => {
              setResidencyAttempts += 1;
              if (body.only_if_no_waiting_work) {
                throw new TeamHubRuntimeStateError(
                  400,
                  "unknown field only_if_no_waiting_work",
                  "INVALID_REQUEST",
                );
              }
              return target.setContextResidency(body);
            };
          }
          return Reflect.get(target, prop, target);
        },
      });
      const store = new TeamHubExecutionContextStore({
        client: oldTeamHubClient,
      });
      await store.start();
      const guardResult = await store.suspendIfNoWaitingWork(p25Ref);
      expect(guardResult).toBe("unsupported");
      expect(setResidencyAttempts).toBe(1);
      expect((await inMemory.client.getContext(p25Key)).target_residency).toBe(
        "active",
      );
      await store.close();

      // P2-7: Matching ready event MUST NOT interrupt mcp_transient 30s backoff,
      // while still waking computer_offline and runtime_admission_unavailable.
      const ghostStore = createInMemoryGhostStore<LocalRuntimeSettings>();
      await ghostStore.insert({
        agentId: "agent-ag",
        tenantId: "tenant-acme",
        revision: "1",
        agent: { name: "AG Agent", instructions: "Help" },
        runtime,
      });
      await ghostStore.setActorId("agent-ag", "actor-ag");
      const ctxStore = createInMemoryExecutionContextStore();
      const mcpRef = metaRef("agent-ag", "room-p27-mcp");
      const offlineRef = metaRef("agent-ag", "room-p27-offline");
      const pauseRef = metaRef("agent-ag", "room-p26-pause");
      await ctxStore.ensure(mcpRef, "active");
      await ctxStore.ensure(offlineRef, "active");
      await ctxStore.ensure(pauseRef, "active");

      let mcpAttempts = 0;
      let offlineAttempts = 0;
      let pauseAttempts = 0;
      let pauseFailCalls = 0;
      let pauseRuntimeReady = false;
      const mcpKey = encodeExecutionContextRef(mcpRef);
      const offlineKey = encodeExecutionContextRef(offlineRef);
      const pauseKey = encodeExecutionContextRef(pauseRef);

      const reqSpy = vi
        .spyOn(ContextExecutor.prototype, "requestActive")
        .mockImplementation(async function (
          this: ContextExecutor<LocalRuntimeSettings>,
        ) {
          if (this.key === mcpKey) {
            mcpAttempts += 1;
            throw mcpError;
          }
          if (this.key === offlineKey) {
            offlineAttempts += 1;
            if (offlineAttempts === 1) throw offlineError;
            return;
          }
          if (this.key === pauseKey) {
            pauseAttempts += 1;
            if (!pauseRuntimeReady) throw admissionError;
            return;
          }
        });

      const registry = new ExecutorRegistry<LocalRuntimeSettings>({
        identityResolver: {
          resolveIdentity: async () => ({
            actorId: "actor-ag",
            agentType: "general",
            sponsor: { actorId: "actor-alice", displayName: "Alice" },
          }),
        },
        ghostStore,
        contextStore: ctxStore,
        executorServices: {
          activator: {
            activate: vi.fn(async () => {
              throw admissionError;
            }),
          },
          stateFactory: async ({ ref: stateRef }) =>
            new TestContextRuntimeState({
              databasePath: path.join(
                root,
                `${encodeExecutionContextRef(stateRef).replaceAll(/[^a-z0-9]/gi, "_")}.sqlite`,
              ),
              ref: stateRef,
            }),
        },
        features: createBuiltinAgentFeatures({
          services: {
            logger: {
              log: () => undefined,
              child() {
                return this;
              },
            },
          },
        }),
        restoreRecovery: {
          isRecoverable: ({ error }) =>
            isRecoverableContextRestoreFailure({ error }),
          classifyRetryCategory: ({ error }) =>
            classifyContextRestoreRetryCategory({ error }),
          maxRetryAttempts: ({ error }) =>
            error instanceof LocalRuntimeAdmissionUnavailableError ? 1 : 6,
          retryDelayMs: () => 30_000,
          readyScopeKey: (rt) =>
            `${rt.placement.computerId}\0${rt.placement.runtimeType}`,
          isRuntimeReady: () => pauseRuntimeReady,
          failUnavailableWaiting: async () => {
            pauseFailCalls += 1;
            // Non-retryable 400 triggers pause state (P2-6).
            throw new TeamHubRuntimeStateError(
              400,
              "bad request",
              "INVALID_REQUEST",
              false,
            );
          },
        },
      });
      try {
        await registry.restore();
        expect(mcpAttempts).toBe(1);
        expect(offlineAttempts).toBe(1);
        expect(pauseAttempts).toBe(1);

        // Matching ready at T=1ms wakes computer_offline immediately,
        // but MUST NOT interrupt mcp_transient's 30s timer!
        await vi.advanceTimersByTimeAsync(1);
        registry.wakeDeferredContextRestores(
          ({ runtime: rt }) => rt.placement.computerId === "runner-local",
          ["runner-local\0antigravity"],
        );
        await vi.advanceTimersByTimeAsync(10);
        expect(offlineAttempts).toBe(2);
        expect(mcpAttempts).toBe(1);

        // Advance past 30s: pauseRef exhausts 1-retry budget, calls failUnavailableWaiting ONCE,
        // gets non-retryable 400, and enters paused state.
        await vi.advanceTimersByTimeAsync(35_000);
        await waitUntil(() => pauseFailCalls === 1);
        expect(pauseFailCalls).toBe(1);
        const attemptsAtPause = pauseAttempts;

        // P2-6: Simulate periodic RunWakeDispatcher scans over 1660s -> MUST NOT restart budget or re-converge!
        for (let step = 0; step < 20; step += 1) {
          await vi.advanceTimersByTimeAsync(90_000);
          // Even direct store_sync / periodic wake must not restart a paused context.
          const existingCtx = await registry.getContextStatus(pauseRef);
          expect(existingCtx).not.toBeNull();
        }
        expect(pauseFailCalls).toBe(1);
        expect(pauseAttempts).toBe(attemptsAtPause);

        // Matching ready event cleanly unpauses and recovers immediately!
        pauseRuntimeReady = true;
        registry.wakeDeferredContextRestores(
          ({ runtime: rt }) => rt.placement.computerId === "runner-local",
          ["runner-local\0antigravity"],
        );
        await vi.advanceTimersByTimeAsync(20);
        expect(pauseAttempts).toBe(attemptsAtPause + 1);
      } finally {
        reqSpy.mockRestore();
        await registry.close().catch(() => undefined);
      }
    } finally {
      vi.useRealTimers();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("Round 2 regressions: P2-2 settles subsequent B under continued auth failure after A clears cache, and P2-4 self-heals empty-baseline legacy 405 pause on live new-input event while scans stay paused", async () => {
    vi.useFakeTimers({
      ...FAKE_TIMER_OPTIONS,
      toFake: [...FAKE_TIMER_OPTIONS.toFake],
    });
    const root = await mkdtemp(path.join(os.tmpdir(), "linger-1999-r2-"));
    const runtime: LocalRuntimeSettings = {
      type: "local",
      model: "ag-pro",
      placement: {
        type: "local",
        computerId: "runner-local",
        tenantId: "tenant-acme",
        ownerActorId: "actor-alice",
        runtimeType: "antigravity",
        workspaceGrantId: "grant-owner",
        assignmentRevision: 1,
      },
    };
    const admissionError = new LocalRuntimeAdmissionUnavailableError(
      'Local Computer runtime "antigravity" is unavailable (status: error, RUNTIME_DIAGNOSTIC_FAILED)',
      {
        diagnosticStatus: "error",
        diagnosticCode: "RUNTIME_DIAGNOSTIC_FAILED",
      },
    );

    try {
      // P2-2: A settles on authentication_required (clearing cache to empty/0), then B
      // arrives while auth is still missing and wakes via RunWakeDispatcher (requestActive
      // runs before notifyQueuedInput). B MUST refresh work-state and settle cleanly!
      const p22State = createInMemoryTeamHubRuntimeState();
      putLocalAgent(p22State, "agent-ag", "antigravity", "ag-pro");
      const p22Ref = metaRef("agent-ag", "room-p22-auth");
      const p22Key = encodeExecutionContextRef(p22Ref);
      await p22State.client.ensureContext({
        ref: { kind: "meta", agent_id: "agent-ag", room_id: "room-p22-auth" },
        target_residency: "active",
      });
      let serverWaitingIds: string[] = ["msg-a"];
      let serverMaxSeq = "1";
      const settledBatches: Array<readonly string[] | undefined> = [];
      const p22Client = new Proxy(p22State.client, {
        get(target, prop) {
          if (prop === "getWorkState") {
            return async () => ({
              has_pending_work: serverWaitingIds.length > 0,
              has_queued_runs: serverWaitingIds.length > 0,
              message_steers: [],
              max_input_sequence: serverMaxSeq,
              waiting_input_ids: [...serverWaitingIds],
            });
          }
          if (prop === "failUnavailableWaiting") {
            return async (body: {
              readonly allowed_input_ids?: readonly string[];
            }) => {
              settledBatches.push(body.allowed_input_ids);
              const allowed = new Set(body.allowed_input_ids ?? []);
              const failedIds = serverWaitingIds.filter((id) =>
                allowed.has(id),
              );
              serverWaitingIds = serverWaitingIds.filter(
                (id) => !allowed.has(id),
              );
              return {
                skipped_running: false,
                failed_run_ids: failedIds.map((id) => `run-${id}`),
                settled_steer_count: 0,
                remaining_waiting_count: serverWaitingIds.length,
                suspended: false,
              };
            };
          }
          return Reflect.get(target, prop, target);
        },
      });
      const p22Wakes = new RunWakeDispatcher({
        claimContext: async () => undefined,
        listWaitingContexts: async () =>
          serverWaitingIds.length > 0 ? [p22Key] : [],
      });
      const p22GhostStore = createInMemoryGhostStore<LocalRuntimeSettings>();
      await p22GhostStore.insert({
        agentId: "agent-ag",
        tenantId: "tenant-acme",
        revision: "1",
        agent: { name: "AG Agent", instructions: "Help" },
        runtime,
      });
      await p22GhostStore.setActorId("agent-ag", "actor-ag");
      const p22CtxStore = createInMemoryExecutionContextStore();
      await p22CtxStore.ensure(p22Ref, "active");
      const p22Registry = new ExecutorRegistry<LocalRuntimeSettings>({
        identityResolver: {
          resolveIdentity: async () => ({
            actorId: "actor-ag",
            agentType: "general",
            sponsor: { actorId: "actor-alice", displayName: "Alice" },
          }),
        },
        ghostStore: p22GhostStore,
        contextStore: p22CtxStore,
        executorServices: {
          activator: {
            activate: vi.fn(async () => {
              throw new LocalRuntimeAuthenticationRequiredError("antigravity");
            }),
          },
          stateFactory: async ({ ref: stateRef }) =>
            createTeamHubContextRuntimeState({
              client: p22Client,
              ref: stateRef,
              configurationRevision: "1",
              providerKind: "antigravity",
              nativeProviderType: "antigravity",
            }),
        },
        features: createBuiltinAgentFeatures({
          services: {
            runWakes: p22Wakes,
            logger: {
              log: () => undefined,
              child() {
                return this;
              },
            },
          },
        }),
      });
      try {
        // Restore materializes Context and settles A on auth failure (cache -> empty).
        await expect(p22Registry.restore()).rejects.toThrow(AggregateError);
        expect(settledBatches).toEqual([["msg-a"]]);
        expect(serverWaitingIds).toEqual([]);

        // Now B arrives while auth is STILL missing, waking via RunWakeDispatcher
        // (where requestActive runs before notifyQueuedInput).
        serverWaitingIds = ["msg-b"];
        serverMaxSeq = "2";
        p22Wakes.wake(p22Key, "queued");
        await vi.advanceTimersByTimeAsync(20);
        await waitUntil(() => settledBatches.length >= 2);
        expect(settledBatches).toEqual([["msg-a"], ["msg-b"]]);
        expect(serverWaitingIds).toEqual([]);
      } finally {
        p22Wakes.close();
        await p22Registry.close().catch(() => undefined);
      }

      // P2-4: Old TeamHub omits max_input_sequence / waiting_input_ids AND returns 405
      // on fail-unavailable-waiting -> pauses with empty baseline -> 3 periodic scans
      // do 0 activations -> TeamHub upgrades & live queued wake for B arrives -> unpauses
      // immediately, reads upgraded work-state, and recovers/converges B!
      const p24State = createInMemoryTeamHubRuntimeState();
      putLocalAgent(p24State, "agent-ag", "antigravity", "ag-pro");
      const p24Ref = metaRef("agent-ag", "room-p24-legacy");
      const p24Key = encodeExecutionContextRef(p24Ref);
      await p24State.client.ensureContext({
        ref: { kind: "meta", agent_id: "agent-ag", room_id: "room-p24-legacy" },
        target_residency: "active",
      });
      let serverUpgraded = false;
      let workStateReads = 0;
      let failEndpointCalls = 0;
      let activationCalls = 0;
      const p24Client = new Proxy(p24State.client, {
        get(target, prop) {
          if (prop === "getWorkState") {
            return async () => {
              workStateReads += 1;
              if (!serverUpgraded) {
                return {
                  has_pending_work: true,
                  has_queued_runs: true,
                  message_steers: [],
                };
              }
              return {
                has_pending_work: true,
                has_queued_runs: true,
                message_steers: [],
                max_input_sequence: "2",
                waiting_input_ids: ["msg-a", "msg-b"],
              };
            };
          }
          return Reflect.get(target, prop, target);
        },
      });
      const p24Wakes = new RunWakeDispatcher({
        claimContext: async () => undefined,
        listWaitingContexts: async () => [p24Key],
      });
      const p24GhostStore = createInMemoryGhostStore<LocalRuntimeSettings>();
      await p24GhostStore.insert({
        agentId: "agent-ag",
        tenantId: "tenant-acme",
        revision: "1",
        agent: { name: "AG Agent", instructions: "Help" },
        runtime,
      });
      await p24GhostStore.setActorId("agent-ag", "actor-ag");
      const p24CtxStore = createInMemoryExecutionContextStore();
      await p24CtxStore.ensure(p24Ref, "active");
      const p24Registry = new ExecutorRegistry<LocalRuntimeSettings>({
        identityResolver: {
          resolveIdentity: async () => ({
            actorId: "actor-ag",
            agentType: "general",
            sponsor: { actorId: "actor-alice", displayName: "Alice" },
          }),
        },
        ghostStore: p24GhostStore,
        contextStore: p24CtxStore,
        executorServices: {
          activator: {
            activate: vi.fn(async () => {
              activationCalls += 1;
              throw admissionError;
            }),
          },
          stateFactory: async ({ ref: stateRef }) =>
            createTeamHubContextRuntimeState({
              client: p24Client,
              ref: stateRef,
              configurationRevision: "1",
              providerKind: "antigravity",
              nativeProviderType: "antigravity",
            }),
        },
        features: createBuiltinAgentFeatures({
          services: {
            runWakes: p24Wakes,
            logger: {
              log: () => undefined,
              child() {
                return this;
              },
            },
          },
        }),
        restoreRecovery: {
          isRecoverable: ({ error }) =>
            isRecoverableContextRestoreFailure({ error }),
          classifyRetryCategory: ({ error }) =>
            classifyContextRestoreRetryCategory({ error }),
          maxRetryAttempts: () => 1,
          retryDelayMs: () => 30_000,
          readyScopeKey: (rt) =>
            `${rt.placement.computerId}\0${rt.placement.runtimeType}`,
          isRuntimeReady: () => false,
          failUnavailableWaiting: async () => {
            failEndpointCalls += 1;
            if (!serverUpgraded) return "unsupported";
            return {
              skippedRunning: false,
              failedRunIds: ["run-a", "run-b"],
              settledSteerCount: 0,
              remainingWaitingCount: 0,
              suspended: true,
            };
          },
        },
      });
      try {
        await p24Registry.restore();
        await vi.advanceTimersByTimeAsync(35_000);
        await waitUntil(() => failEndpointCalls === 1);
        const activationsAtPause = activationCalls;
        const readsAtPause = workStateReads;

        // 3 periodic scans on empty baseline pause MUST NOT trigger activations or work-state reads.
        for (let i = 0; i < 3; i += 1) {
          await p24Wakes.scanNow();
          await vi.advanceTimersByTimeAsync(35_000);
        }
        expect(activationCalls).toBe(activationsAtPause);
        expect(workStateReads).toBe(readsAtPause);
        expect(failEndpointCalls).toBe(1);

        // TeamHub upgrades and live new-input event ("queued") arrives for B:
        // MUST bypass empty-baseline pause, refresh upgraded work-state, and converge!
        serverUpgraded = true;
        p24Wakes.wake(p24Key, "queued");
        await vi.advanceTimersByTimeAsync(50);
        await waitUntil(() => activationCalls > activationsAtPause);
        expect(workStateReads).toBeGreaterThan(readsAtPause);
        await vi.advanceTimersByTimeAsync(35_000);
        await waitUntil(() => failEndpointCalls === 2);
        expect(failEndpointCalls).toBe(2);
      } finally {
        p24Wakes.close();
        await p24Registry.close().catch(() => undefined);
      }
    } finally {
      vi.useRealTimers();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("Round 3 regressions: P2-2 retryRestore re-tracks switched placement scope, P2-3 trusted/start/resume track in-flight ready, P2-4 cold [A] invalidates for coalesced B on first queued/steered wake, P2-5 auth missing-boundary/405 pauses scanNow and self-heals", async () => {
    vi.useFakeTimers({
      ...FAKE_TIMER_OPTIONS,
      toFake: [...FAKE_TIMER_OPTIONS.toFake],
    });
    const root = await mkdtemp(path.join(os.tmpdir(), "linger-1999-r3-"));
    const makePlacementRuntime = (
      computerId: string,
      runtimeType: LocalRuntimeType,
      model: string,
    ): LocalRuntimeSettings => ({
      type: "local",
      model,
      placement: {
        type: "local",
        computerId,
        tenantId: "tenant-acme",
        ownerActorId: "actor-alice",
        runtimeType,
        workspaceGrantId: "grant-owner",
        assignmentRevision: 1,
      },
    });
    const c1Codex = makePlacementRuntime("c1", "codex", "gpt-5.4");
    const c2Ag = makePlacementRuntime("c2", "antigravity", "ag-pro");
    const admissionError = new LocalRuntimeAdmissionUnavailableError(
      'Local Computer runtime "antigravity" is unavailable (status: error, RUNTIME_DIAGNOSTIC_FAILED)',
      {
        diagnosticStatus: "error",
        diagnosticCode: "RUNTIME_DIAGNOSTIC_FAILED",
      },
    );

    const makeActivatedRuntime = (
      ref: ExecutionContextRef,
      name: string,
    ): ActivatedContextRuntime => ({
      ref,
      provider: {
        createSession: async () => ({ threadId: `thread-${name}` }),
        resumeSession: async (session) => session,
        inspectHistory: async () => {
          throw new Error("unused");
        },
        compactSession: async () => {
          throw new Error("unused");
        },
        startRun: async () => {
          throw new Error("unused");
        },
        steer: async () => ({ turnId: "turn-1" }),
        close: async () => undefined,
      },
      runtimeName: "test",
      runtimeSession: { threadId: `thread-${name}` },
      sessionSpec: {
        workingDirectory: "/workspace",
        threadName: name,
        sandboxMode: "workspace-write",
        resources: { mcpServers: [] },
      },
      prepareNextRun: () => Promise.resolve(true),
      setActiveRunContext() {},
      deactivate: async () => undefined,
    });

    try {
      // P2-2: #retryRestore switches from c1/codex to c2/antigravity during materialize;
      // the ONLY c2 ready fires during c2 activation before throwing admissionError.
      // Must short-circuit immediately at 0ms instead of sleeping 60_000ms!
      const p22Ghost = createInMemoryGhostStore<LocalRuntimeSettings>();
      await p22Ghost.insert({
        agentId: "agent-switch",
        tenantId: "tenant-acme",
        revision: "1",
        agent: { name: "Switch Agent", instructions: "Help" },
        runtime: c1Codex,
      });
      await p22Ghost.setActorId("agent-switch", "actor-switch");
      const p22Store = createInMemoryExecutionContextStore();
      const p22Ref = metaRef("agent-switch", "room-switch");
      await p22Store.ensure(p22Ref, "active");

      let p22Attempts = 0;
      const p22Registry: ExecutorRegistry<LocalRuntimeSettings> =
        new ExecutorRegistry<LocalRuntimeSettings>({
          identityResolver: {
            resolveIdentity: async () => ({
              actorId: "actor-switch",
              agentType: "general",
              sponsor: { actorId: "actor-alice", displayName: "Alice" },
            }),
          },
          ghostStore: p22Ghost,
          contextStore: p22Store,
          executorServices: {
            activator: {
              activate: vi.fn(async ({ ref }) => {
                p22Attempts += 1;
                if (p22Attempts === 1) throw admissionError;
                if (p22Attempts === 2) {
                  // Inside c2/antigravity activation: fire ONLY c2/antigravity ready, then fail.
                  p22Registry.wakeDeferredContextRestores(
                    ({ runtime: rt }) =>
                      rt.placement.computerId === "c2" &&
                      rt.placement.runtimeType === "antigravity",
                    ["c2\0antigravity"],
                  );
                  throw admissionError;
                }
                return makeActivatedRuntime(ref, "c2");
              }),
            },
            stateFactory: async ({ ref }) =>
              new TestContextRuntimeState({
                databasePath: path.join(root, `p22-${ref.agentId}.sqlite`),
                ref,
              }),
          },
          features: createBuiltinAgentFeatures({
            services: {
              logger: {
                log: () => undefined,
                child() {
                  return this;
                },
              },
            },
          }),
          restoreRecovery: {
            isRecoverable: ({ error }) =>
              isRecoverableContextRestoreFailure({ error }),
            classifyRetryCategory: ({ error }) =>
              classifyContextRestoreRetryCategory({ error }),
            maxRetryAttempts: () => 5,
            retryDelayMs: () => 60_000,
            readyScopeKey: (rt) =>
              `${rt.placement.computerId}\0${rt.placement.runtimeType}`,
          },
        });
      try {
        await p22Registry.restore();
        expect(p22Attempts).toBe(1);

        // Switch placement to c2/antigravity, then wake via c1/codex ready.
        const currentGhost = (await p22Ghost.get("agent-switch"))!;
        await p22Ghost.replace?.("agent-switch", "1", {
          ...currentGhost,
          revision: "2",
          runtimeRevision: "2",
          runtime: c2Ag,
        });
        p22Registry.wakeDeferredContextRestores(
          ({ runtime: rt }) =>
            rt.placement.computerId === "c1" &&
            rt.placement.runtimeType === "codex",
          ["c1\0codex"],
        );
        // Must immediately run attempt 2 (c2), catch c2 ready, short-circuit at 0ms,
        // and succeed on attempt 3 well before the 60_000ms backoff!
        await vi.advanceTimersByTimeAsync(100);
        await waitUntil(() => p22Attempts === 3);
        expect(p22Attempts).toBe(3);
      } finally {
        await p22Registry.close().catch(() => undefined);
      }

      // P2-3: submitTrustedTurn, startContext, and resumeContext on bound active Contexts
      // must track scope/generation across retryActivationLater so an in-flight matching
      // ready triggers immediate 0ms retry instead of waiting 30_000ms.
      const p23Ghost = createInMemoryGhostStore<LocalRuntimeSettings>();
      await p23Ghost.insert({
        agentId: "agent-p23",
        tenantId: "tenant-acme",
        revision: "1",
        agent: { name: "P23 Agent", instructions: "Help" },
        runtime: c2Ag,
      });
      await p23Ghost.setActorId("agent-p23", "actor-p23");
      const p23Store = createInMemoryExecutionContextStore();
      const trustedRef = metaRef("agent-p23", "room-p23-trusted");
      const startRef = metaRef("agent-p23", "room-p23-start");
      const resumeRef = metaRef("agent-p23", "room-p23-resume");
      await p23Store.ensure(trustedRef, "active");
      await p23Store.ensure(startRef, "active");
      await p23Store.ensure(resumeRef, "active");
      const p23AttemptsByRoom = new Map<string, number>();
      const p23Registry: ExecutorRegistry<LocalRuntimeSettings> =
        new ExecutorRegistry<LocalRuntimeSettings>({
          identityResolver: {
            resolveIdentity: async () => ({
              actorId: "actor-p23",
              agentType: "general",
              sponsor: { actorId: "actor-alice", displayName: "Alice" },
            }),
          },
          ghostStore: p23Ghost,
          contextStore: p23Store,
          executorServices: {
            activator: {
              activate: vi.fn(async ({ ref }) => {
                const room = ref.kind === "meta" ? ref.roomId : "other";
                const count = (p23AttemptsByRoom.get(room) ?? 0) + 1;
                p23AttemptsByRoom.set(room, count);
                if (count === 1) {
                  p23Registry.wakeDeferredContextRestores(
                    ({ runtime: rt }) =>
                      rt.placement.computerId === "c2" &&
                      rt.placement.runtimeType === "antigravity",
                    ["c2\0antigravity"],
                  );
                  throw admissionError;
                }
                return makeActivatedRuntime(ref, room);
              }),
            },
            stateFactory: async ({ ref }) =>
              new TestContextRuntimeState({
                databasePath: path.join(
                  root,
                  `p23-${ref.kind === "meta" ? ref.roomId : "x"}.sqlite`,
                ),
                ref,
              }),
          },
          features: createBuiltinAgentFeatures({
            services: {
              logger: {
                log: () => undefined,
                child() {
                  return this;
                },
              },
            },
          }),
          restoreRecovery: {
            isRecoverable: ({ error }) =>
              isRecoverableContextRestoreFailure({ error }),
            classifyRetryCategory: ({ error }) =>
              classifyContextRestoreRetryCategory({ error }),
            maxRetryAttempts: () => 5,
            retryDelayMs: () => 30_000,
            readyScopeKey: (rt) =>
              `${rt.placement.computerId}\0${rt.placement.runtimeType}`,
          },
        });
      try {
        // Trigger all 3 entry points; each fails once with in-flight matching ready.
        await expect(
          p23Registry.submitTrustedTurn({
            target: trustedRef,
            messages: [
              {
                messageId: "msg-p23-trusted",
                rawMessage: "hi",
                segments: [{ type: "text", content: "hi" }],
              },
            ],
          }),
        ).rejects.toThrow(LocalRuntimeAdmissionUnavailableError);
        await expect(p23Registry.startContext(startRef)).rejects.toThrow(
          LocalRuntimeAdmissionUnavailableError,
        );
        await expect(p23Registry.resumeContext(resumeRef)).rejects.toThrow(
          LocalRuntimeAdmissionUnavailableError,
        );

        // Well before 30_000ms backoff, all three must immediately short-circuit and succeed!
        await vi.advanceTimersByTimeAsync(100);
        await waitUntil(
          () =>
            p23AttemptsByRoom.get("room-p23-trusted") === 2 &&
            p23AttemptsByRoom.get("room-p23-start") === 2 &&
            p23AttemptsByRoom.get("room-p23-resume") === 2,
        );
        expect(p23AttemptsByRoom.get("room-p23-trusted")).toBe(2);
        expect(p23AttemptsByRoom.get("room-p23-start")).toBe(2);
        expect(p23AttemptsByRoom.get("room-p23-resume")).toBe(2);
      } finally {
        await p23Registry.close().catch(() => undefined);
      }

      // P2-4: Cold Context loaded from suspended with non-empty [A], then B coalesces into
      // the same Inbox Run ([A, B]). First queued OR steered wake MUST invalidate the older
      // [A] snapshot and pass allowedInputIds=["msg-a","msg-b"] on the very first activation!
      for (const wakeKind of ["queued", "steered"] as const) {
        const p24State = createInMemoryTeamHubRuntimeState();
        putLocalAgent(p24State, "agent-ag", "antigravity", "ag-pro");
        const roomId = `room-p24-${wakeKind}`;
        const ref = metaRef("agent-ag", roomId);
        const key = encodeExecutionContextRef(ref);
        await p24State.client.ensureContext({
          ref: { kind: "meta", agent_id: "agent-ag", room_id: roomId },
          target_residency: "suspended",
        });
        let serverWaitingIds: string[] = ["msg-a"];
        let serverMaxSeq = "1";
        const receivedAllowlists: Array<readonly string[] | undefined> = [];
        const p24Client = new Proxy(p24State.client, {
          get(target, prop) {
            if (prop === "getWorkState") {
              return async () => ({
                has_pending_work: serverWaitingIds.length > 0,
                has_queued_runs: serverWaitingIds.length > 0,
                message_steers: [],
                max_input_sequence: serverMaxSeq,
                waiting_input_ids: [...serverWaitingIds],
              });
            }
            if (prop === "failUnavailableWaiting") {
              return async (body: {
                readonly allowed_input_ids?: readonly string[];
              }) => {
                receivedAllowlists.push(body.allowed_input_ids);
                const allowed = new Set(body.allowed_input_ids ?? []);
                // Coalesced Run requires ALL inputs in serverWaitingIds to be allowed.
                const allAllowed =
                  serverWaitingIds.length > 0 &&
                  serverWaitingIds.every((id) => allowed.has(id));
                if (allAllowed) {
                  serverWaitingIds = [];
                  return {
                    skipped_running: false,
                    failed_run_ids: ["run-ab"],
                    settled_steer_count: 0,
                    remaining_waiting_count: 0,
                    suspended: false,
                  };
                }
                return {
                  skipped_running: false,
                  failed_run_ids: [],
                  settled_steer_count: 0,
                  remaining_waiting_count: 1,
                  suspended: false,
                };
              };
            }
            return Reflect.get(target, prop, target);
          },
        });
        const wakes = new RunWakeDispatcher({
          claimContext: async () => undefined,
          listWaitingContexts: async () =>
            serverWaitingIds.length > 0 ? [key] : [],
        });
        const ghost = createInMemoryGhostStore<LocalRuntimeSettings>();
        await ghost.insert({
          agentId: "agent-ag",
          tenantId: "tenant-acme",
          revision: "1",
          agent: { name: "AG Agent", instructions: "Help" },
          runtime: c2Ag,
        });
        await ghost.setActorId("agent-ag", "actor-ag");
        const ctxStore = createInMemoryExecutionContextStore();
        await ctxStore.ensure(ref, "suspended");
        const reg = new ExecutorRegistry<LocalRuntimeSettings>({
          identityResolver: {
            resolveIdentity: async () => ({
              actorId: "actor-ag",
              agentType: "general",
              sponsor: { actorId: "actor-alice", displayName: "Alice" },
            }),
          },
          ghostStore: ghost,
          contextStore: ctxStore,
          executorServices: {
            activator: {
              activate: vi.fn(async () => {
                throw new LocalRuntimeAuthenticationRequiredError(
                  "antigravity",
                );
              }),
            },
            stateFactory: async ({ ref: stateRef }) =>
              createTeamHubContextRuntimeState({
                client: p24Client,
                ref: stateRef,
                configurationRevision: "1",
                providerKind: "antigravity",
                nativeProviderType: "antigravity",
              }),
          },
          features: createBuiltinAgentFeatures({
            services: {
              runWakes: wakes,
              logger: {
                log: () => undefined,
                child() {
                  return this;
                },
              },
            },
          }),
        });
        try {
          // Cold restore loads [A] while Context stays suspended (never activated yet).
          await reg.restore();
          expect(receivedAllowlists).toEqual([]);

          // B coalesces into A's same-Inbox Run BEFORE the wake arrives.
          serverWaitingIds = ["msg-a", "msg-b"];
          serverMaxSeq = "2";
          wakes.wake(key, wakeKind);
          await vi.advanceTimersByTimeAsync(20);
          await waitUntil(() => receivedAllowlists.length === 1);
          // First wake MUST pass ["msg-a", "msg-b"] and fail the coalesced Run immediately!
          expect(receivedAllowlists).toEqual([["msg-a", "msg-b"]]);
          expect(serverWaitingIds).toEqual([]);
        } finally {
          wakes.close();
          await reg.close().catch(() => undefined);
        }
      }

      // P2-5: Authentication failure hitting missing boundary OR old TeamHub 405 must
      // pause periodic scanNow (3 scans -> 0 new activations / 0 new 405s even if
      // isRuntimeReady returns true!), and unlock on live new-input wake or ready transition.
      for (const scenario of ["missing_boundary", "legacy_405"] as const) {
        const p25State = createInMemoryTeamHubRuntimeState();
        putLocalAgent(p25State, "agent-ag", "antigravity", "ag-pro");
        const roomId = `room-p25-${scenario}`;
        const ref = metaRef("agent-ag", roomId);
        const key = encodeExecutionContextRef(ref);
        await p25State.client.ensureContext({
          ref: { kind: "meta", agent_id: "agent-ag", room_id: roomId },
          target_residency: "active",
        });
        let upgraded = false;
        let activateCalls = 0;
        let failEndpointCalls = 0;
        let serverWaitingIds: string[] = ["msg-a"];
        const p25Client = new Proxy(p25State.client, {
          get(target, prop) {
            if (prop === "getWorkState") {
              return async () => {
                if (!upgraded && scenario === "missing_boundary") {
                  return {
                    has_pending_work: true,
                    has_queued_runs: true,
                    message_steers: [],
                  };
                }
                return {
                  has_pending_work: serverWaitingIds.length > 0,
                  has_queued_runs: serverWaitingIds.length > 0,
                  message_steers: [],
                  max_input_sequence: upgraded ? "2" : "1",
                  waiting_input_ids: [...serverWaitingIds],
                };
              };
            }
            if (prop === "failUnavailableWaiting") {
              return async (body: {
                readonly allowed_input_ids?: readonly string[];
              }) => {
                failEndpointCalls += 1;
                if (!upgraded) {
                  throw new TeamHubRuntimeStateError(
                    405,
                    "method not allowed",
                    "METHOD_NOT_ALLOWED",
                    false,
                  );
                }
                const allowed = new Set(body.allowed_input_ids ?? []);
                serverWaitingIds = serverWaitingIds.filter(
                  (id) => !allowed.has(id),
                );
                return {
                  skipped_running: false,
                  failed_run_ids: ["run-settled"],
                  settled_steer_count: 0,
                  remaining_waiting_count: serverWaitingIds.length,
                  suspended: false,
                };
              };
            }
            return Reflect.get(target, prop, target);
          },
        });
        const wakes = new RunWakeDispatcher({
          claimContext: async () => undefined,
          listWaitingContexts: async () =>
            serverWaitingIds.length > 0 ? [key] : [],
        });
        const ghost = createInMemoryGhostStore<LocalRuntimeSettings>();
        await ghost.insert({
          agentId: "agent-ag",
          tenantId: "tenant-acme",
          revision: "1",
          agent: { name: "AG Agent", instructions: "Help" },
          runtime: c2Ag,
        });
        await ghost.setActorId("agent-ag", "actor-ag");
        const ctxStore = createInMemoryExecutionContextStore();
        await ctxStore.ensure(ref, "active");
        const reg = new ExecutorRegistry<LocalRuntimeSettings>({
          identityResolver: {
            resolveIdentity: async () => ({
              actorId: "actor-ag",
              agentType: "general",
              sponsor: { actorId: "actor-alice", displayName: "Alice" },
            }),
          },
          ghostStore: ghost,
          contextStore: ctxStore,
          executorServices: {
            activator: {
              activate: vi.fn(async () => {
                activateCalls += 1;
                throw new LocalRuntimeAuthenticationRequiredError(
                  "antigravity",
                );
              }),
            },
            stateFactory: async ({ ref: stateRef }) =>
              createTeamHubContextRuntimeState({
                client: p25Client,
                ref: stateRef,
                configurationRevision: "1",
                providerKind: "antigravity",
                nativeProviderType: "antigravity",
              }),
          },
          features: createBuiltinAgentFeatures({
            services: {
              runWakes: wakes,
              logger: {
                log: () => undefined,
                child() {
                  return this;
                },
              },
            },
          }),
          restoreRecovery: {
            isRecoverable: ({ error }) =>
              isRecoverableContextRestoreFailure({ error }),
            classifyRetryCategory: ({ error }) =>
              classifyContextRestoreRetryCategory({ error }),
            readyScopeKey: (rt) =>
              `${rt.placement.computerId}\0${rt.placement.runtimeType}`,
            // Even if runtime diagnostics still report ready, scanNow MUST stay paused!
            isRuntimeReady: () => true,
          },
        });
        try {
          await expect(reg.restore()).rejects.toThrow(AggregateError);
          expect(activateCalls).toBe(1);
          expect(failEndpointCalls).toBe(scenario === "legacy_405" ? 1 : 0);

          // 3 periodic scans MUST NOT re-activate or repeat 405s!
          for (let i = 0; i < 3; i += 1) {
            await wakes.scanNow();
            await vi.advanceTimersByTimeAsync(35_000);
          }
          expect(activateCalls).toBe(1);
          expect(failEndpointCalls).toBe(scenario === "legacy_405" ? 1 : 0);

          // TeamHub upgrades and live new input B arrives -> unlocks pause & settles!
          upgraded = true;
          serverWaitingIds = ["msg-a", "msg-b"];
          wakes.wake(key, "queued");
          await vi.advanceTimersByTimeAsync(50);
          await waitUntil(() => serverWaitingIds.length === 0);
          expect(activateCalls).toBe(2);
          expect(failEndpointCalls).toBe(scenario === "legacy_405" ? 2 : 1);
        } finally {
          wakes.close();
          await reg.close().catch(() => undefined);
        }
      }
    } finally {
      vi.useRealTimers();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("Round 4 regressions: P2-1 immutable pause baseline & stale empty start retry, P2-2 in-flight ready before 405 pause, P2-3 work-state 503 retry, P2-4 suspended->active paused record, P2-5 shared activation earliest ready gen, P2-6 delayed cancelTrustedTurn read rejected", async () => {
    vi.useFakeTimers({
      ...FAKE_TIMER_OPTIONS,
      toFake: [...FAKE_TIMER_OPTIONS.toFake],
    });
    const root = await mkdtemp(path.join(os.tmpdir(), "linger-1999-r4-"));
    const c2Ag: LocalRuntimeSettings = {
      type: "local",
      model: "ag-pro",
      placement: {
        type: "local",
        computerId: "c2",
        tenantId: "tenant-acme",
        ownerActorId: "actor-alice",
        runtimeType: "antigravity",
        workspaceGrantId: "grant-owner",
        assignmentRevision: 1,
      },
    };
    const admissionError = new LocalRuntimeAdmissionUnavailableError(
      'Local Computer runtime "antigravity" is unavailable (status: error, RUNTIME_DIAGNOSTIC_FAILED)',
      {
        diagnosticStatus: "error",
        diagnosticCode: "RUNTIME_DIAGNOSTIC_FAILED",
      },
    );
    const makeActivatedRuntime = (
      ref: ExecutionContextRef,
      name: string,
    ): ActivatedContextRuntime => ({
      ref,
      provider: {
        createSession: async () => ({ threadId: `thread-${name}` }),
        resumeSession: async (session) => session,
        inspectHistory: async () => {
          throw new Error("unused");
        },
        compactSession: async () => {
          throw new Error("unused");
        },
        startRun: async () => {
          throw new Error("unused");
        },
        steer: async () => ({ turnId: "turn-1" }),
        close: async () => undefined,
      },
      runtimeName: "test",
      runtimeSession: { threadId: `thread-${name}` },
      sessionSpec: {
        workingDirectory: "/workspace",
        threadName: name,
        sandboxMode: "workspace-write",
        resources: { mcpServers: [] },
      },
      prepareNextRun: () => Promise.resolve(true),
      setActiveRunContext() {},
      deactivate: async () => undefined,
    });
    const silentLogger = {
      log: () => undefined,
      child() {
        return this;
      },
    };
    const textMessage = (messageId: string, text: string) => ({
      messageId,
      rawMessage: text,
      segments: [{ type: "text" as const, content: text }] as const,
    });

    try {
      // P2-1a: startContext with empty snapshot [] receives trusted B mid-activation
      // then hits authentication_required -> MUST NOT swallow B into pause baseline;
      // schedules immediate follow-up retry and settles ["msg-b"] without manual start.
      {
        const th = createInMemoryTeamHubRuntimeState();
        putLocalAgent(th, "agent-ag", "antigravity", "ag-pro");
        const ref = metaRef("agent-ag", "room-r4-p21a");
        await th.client.ensureContext({
          ref: { kind: "meta", agent_id: "agent-ag", room_id: "room-r4-p21a" },
          target_residency: "active",
        });
        let serverWaitingIds: string[] = [];
        let serverMaxSeq = "0";
        const settledAllowlists: Array<readonly string[] | undefined> = [];
        const client = new Proxy(th.client, {
          get(target, prop) {
            if (prop === "getWorkState") {
              return async () => ({
                has_pending_work: serverWaitingIds.length > 0,
                has_queued_runs: serverWaitingIds.length > 0,
                message_steers: [],
                max_input_sequence: serverMaxSeq,
                waiting_input_ids: [...serverWaitingIds],
              });
            }
            if (prop === "submitTrustedTurn") {
              return async (body: {
                readonly inputs: readonly { readonly input_id: string }[];
              }) => {
                for (const input of body.inputs) {
                  if (!serverWaitingIds.includes(input.input_id)) {
                    serverWaitingIds.push(input.input_id);
                  }
                }
                serverMaxSeq = String(Number(serverMaxSeq) + 1);
                return {
                  run_id: `run-${serverMaxSeq}`,
                  created: true,
                  context: {
                    context_key: encodeExecutionContextRef(ref),
                    target_residency: "active" as const,
                    state_revision: serverMaxSeq,
                    next_input_sequence: serverMaxSeq,
                  },
                };
              };
            }
            if (prop === "failUnavailableWaiting") {
              return async (body: {
                readonly allowed_input_ids?: readonly string[];
              }) => {
                settledAllowlists.push(body.allowed_input_ids);
                const allowed = new Set(body.allowed_input_ids ?? []);
                const failed = serverWaitingIds.filter((id) => allowed.has(id));
                serverWaitingIds = serverWaitingIds.filter(
                  (id) => !allowed.has(id),
                );
                return {
                  skipped_running: false,
                  failed_run_ids: failed.map((id) => `run-${id}`),
                  settled_steer_count: 0,
                  remaining_waiting_count: serverWaitingIds.length,
                  suspended: false,
                };
              };
            }
            return Reflect.get(target, prop, target);
          },
        });
        const ghost = createInMemoryGhostStore<LocalRuntimeSettings>();
        await ghost.insert({
          agentId: "agent-ag",
          tenantId: "tenant-acme",
          revision: "1",
          agent: { name: "AG Agent", instructions: "Help" },
          runtime: c2Ag,
        });
        await ghost.setActorId("agent-ag", "actor-ag");
        const ctxStore = createInMemoryExecutionContextStore();
        await ctxStore.ensure(ref, "active");

        let activateCalls = 0;
        let releaseStartActivate!: () => void;
        let startEntered!: () => void;
        const startEnteredPromise = new Promise<void>(
          (resolve) => (startEntered = resolve),
        );
        const reg = new ExecutorRegistry<LocalRuntimeSettings>({
          identityResolver: {
            resolveIdentity: async () => ({
              actorId: "actor-ag",
              agentType: "general",
              sponsor: { actorId: "actor-alice", displayName: "Alice" },
            }),
          },
          ghostStore: ghost,
          contextStore: ctxStore,
          executorServices: {
            activator: {
              activate: vi.fn(async () => {
                activateCalls += 1;
                if (activateCalls === 1) {
                  startEntered();
                  await new Promise<void>(
                    (resolve) => (releaseStartActivate = resolve),
                  );
                }
                throw new LocalRuntimeAuthenticationRequiredError(
                  "antigravity",
                );
              }),
            },
            stateFactory: async ({ ref: stateRef }) =>
              createTeamHubContextRuntimeState({
                client,
                ref: stateRef,
                configurationRevision: "1",
                providerKind: "antigravity",
                nativeProviderType: "antigravity",
              }),
          },
          features: createBuiltinAgentFeatures({
            services: { logger: silentLogger },
          }),
          restoreRecovery: {
            isRecoverable: ({ error }) =>
              isRecoverableContextRestoreFailure({ error }),
            classifyRetryCategory: ({ error }) =>
              classifyContextRestoreRetryCategory({ error }),
            readyScopeKey: (rt) =>
              `${rt.placement.computerId}\0${rt.placement.runtimeType}`,
          },
        });
        try {
          const startPromise = reg.startContext(ref);
          await startEnteredPromise;
          // Trusted B arrives while empty-snapshot start activation is in flight.
          const trustedBPromise = reg.submitTrustedTurn({
            target: ref,
            messages: [textMessage("msg-b", "hello B")],
          });
          await waitUntil(() => serverWaitingIds.includes("msg-b"));
          releaseStartActivate();
          await expect(startPromise).rejects.toThrow(
            LocalRuntimeAuthenticationRequiredError,
          );
          await expect(trustedBPromise).rejects.toThrow(
            LocalRuntimeAuthenticationRequiredError,
          );
          // Immediate follow-up retry settles ["msg-b"] automatically.
          await vi.advanceTimersByTimeAsync(50);
          await waitUntil(() => serverWaitingIds.length === 0);
          expect(settledAllowlists).toEqual([["msg-b"]]);
          expect(activateCalls).toBe(2);
        } finally {
          await reg.close().catch(() => undefined);
        }
      }

      // P2-1b: [A] hits 405 while trusted B arrives during the in-flight 405 RPC ->
      // pause baseline stays strictly frozen at ["msg-a"] (never copies mutable B),
      // so after upgrade scanNow() sees B and settles ["msg-a", "msg-b"].
      {
        const th = createInMemoryTeamHubRuntimeState();
        putLocalAgent(th, "agent-ag", "antigravity", "ag-pro");
        const ref = metaRef("agent-ag", "room-r4-p21b");
        const key = encodeExecutionContextRef(ref);
        await th.client.ensureContext({
          ref: { kind: "meta", agent_id: "agent-ag", room_id: "room-r4-p21b" },
          target_residency: "active",
        });
        let serverWaitingIds: string[] = ["msg-a"];
        let serverMaxSeq = "1";
        let upgraded = false;
        let rpcEntered!: () => void;
        const rpcEnteredPromise = new Promise<void>(
          (resolve) => (rpcEntered = resolve),
        );
        let releaseRpc405!: () => void;
        const settledAllowlists: Array<readonly string[] | undefined> = [];
        const client = new Proxy(th.client, {
          get(target, prop) {
            if (prop === "getWorkState") {
              return async () => ({
                has_pending_work: serverWaitingIds.length > 0,
                has_queued_runs: serverWaitingIds.length > 0,
                message_steers: [],
                max_input_sequence: serverMaxSeq,
                waiting_input_ids: [...serverWaitingIds],
              });
            }
            if (prop === "submitTrustedTurn") {
              return async (body: {
                readonly inputs: readonly { readonly input_id: string }[];
              }) => {
                for (const input of body.inputs) {
                  if (!serverWaitingIds.includes(input.input_id)) {
                    serverWaitingIds.push(input.input_id);
                  }
                }
                serverMaxSeq = String(Number(serverMaxSeq) + 1);
                return {
                  run_id: `run-${serverMaxSeq}`,
                  created: true,
                  context: {
                    context_key: key,
                    target_residency: "active" as const,
                    state_revision: serverMaxSeq,
                    next_input_sequence: serverMaxSeq,
                  },
                };
              };
            }
            if (prop === "failUnavailableWaiting") {
              return async (body: {
                readonly allowed_input_ids?: readonly string[];
              }) => {
                settledAllowlists.push(body.allowed_input_ids);
                if (!upgraded) {
                  rpcEntered();
                  await new Promise<void>(
                    (resolve) => (releaseRpc405 = resolve),
                  );
                  throw new TeamHubRuntimeStateError(
                    405,
                    "method not allowed",
                    "METHOD_NOT_ALLOWED",
                    false,
                  );
                }
                const allowed = new Set(body.allowed_input_ids ?? []);
                serverWaitingIds = serverWaitingIds.filter(
                  (id) => !allowed.has(id),
                );
                return {
                  skipped_running: false,
                  failed_run_ids: ["run-ab"],
                  settled_steer_count: 0,
                  remaining_waiting_count: serverWaitingIds.length,
                  suspended: false,
                };
              };
            }
            return Reflect.get(target, prop, target);
          },
        });
        const wakes = new RunWakeDispatcher({
          claimContext: async () => undefined,
          listWaitingContexts: async () =>
            serverWaitingIds.length > 0 ? [key] : [],
        });
        const ghost = createInMemoryGhostStore<LocalRuntimeSettings>();
        await ghost.insert({
          agentId: "agent-ag",
          tenantId: "tenant-acme",
          revision: "1",
          agent: { name: "AG Agent", instructions: "Help" },
          runtime: c2Ag,
        });
        await ghost.setActorId("agent-ag", "actor-ag");
        const ctxStore = createInMemoryExecutionContextStore();
        await ctxStore.ensure(ref, "active");
        const reg = new ExecutorRegistry<LocalRuntimeSettings>({
          identityResolver: {
            resolveIdentity: async () => ({
              actorId: "actor-ag",
              agentType: "general",
              sponsor: { actorId: "actor-alice", displayName: "Alice" },
            }),
          },
          ghostStore: ghost,
          contextStore: ctxStore,
          executorServices: {
            activator: {
              activate: vi.fn(async () => {
                throw new LocalRuntimeAuthenticationRequiredError(
                  "antigravity",
                );
              }),
            },
            stateFactory: async ({ ref: stateRef }) =>
              createTeamHubContextRuntimeState({
                client,
                ref: stateRef,
                configurationRevision: "1",
                providerKind: "antigravity",
                nativeProviderType: "antigravity",
              }),
          },
          features: createBuiltinAgentFeatures({
            services: { runWakes: wakes, logger: silentLogger },
          }),
          restoreRecovery: {
            isRecoverable: ({ error }) =>
              isRecoverableContextRestoreFailure({ error }),
            classifyRetryCategory: ({ error }) =>
              classifyContextRestoreRetryCategory({ error }),
            readyScopeKey: (rt) =>
              `${rt.placement.computerId}\0${rt.placement.runtimeType}`,
          },
        });
        try {
          const restorePromise = reg.restore();
          await rpcEnteredPromise;
          // Trusted B arrives while the 405 RPC for [A] is still in flight.
          const trustedBPromise = reg.submitTrustedTurn({
            target: ref,
            messages: [textMessage("msg-b", "hello B during 405")],
          });
          await waitUntil(() => serverWaitingIds.includes("msg-b"));
          releaseRpc405();
          await expect(restorePromise).rejects.toThrow(AggregateError);
          await expect(trustedBPromise).rejects.toThrow(
            LocalRuntimeAuthenticationRequiredError,
          );
          // TeamHub upgrades; periodic scanNow() MUST see B is outside frozen ["msg-a"]
          // baseline and immediately settle ["msg-a", "msg-b"].
          upgraded = true;
          await wakes.scanNow();
          await vi.advanceTimersByTimeAsync(50);
          await waitUntil(() => serverWaitingIds.length === 0);
          expect(settledAllowlists).toEqual([["msg-a"], ["msg-a", "msg-b"]]);
        } finally {
          wakes.close();
          await reg.close().catch(() => undefined);
        }
      }

      // P2-2: Unique matching ready fires BEFORE auth-settlement 405 RPC returns ->
      // MUST NOT write requireReadyTransition pause; consumes ready once and schedules
      // immediate 0ms retry!
      {
        const th = createInMemoryTeamHubRuntimeState();
        putLocalAgent(th, "agent-ag", "antigravity", "ag-pro");
        const ref = metaRef("agent-ag", "room-r4-p22");
        await th.client.ensureContext({
          ref: { kind: "meta", agent_id: "agent-ag", room_id: "room-r4-p22" },
          target_residency: "active",
        });
        let activateCalls = 0;
        let readyWokenCount = -1;
        const readyHook = { fire: () => -1 };
        const client = new Proxy(th.client, {
          get(target, prop) {
            if (prop === "getWorkState") {
              return async () => ({
                has_pending_work: true,
                has_queued_runs: true,
                message_steers: [],
                max_input_sequence: "1",
                waiting_input_ids: ["msg-a"],
              });
            }
            if (prop === "failUnavailableWaiting") {
              return async () => {
                // Only matching ready fires BEFORE 405 resolves (not paused yet -> wakeCount 0).
                readyWokenCount = readyHook.fire();
                throw new TeamHubRuntimeStateError(
                  405,
                  "method not allowed",
                  "METHOD_NOT_ALLOWED",
                  false,
                );
              };
            }
            return Reflect.get(target, prop, target);
          },
        });
        const ghost = createInMemoryGhostStore<LocalRuntimeSettings>();
        await ghost.insert({
          agentId: "agent-ag",
          tenantId: "tenant-acme",
          revision: "1",
          agent: { name: "AG Agent", instructions: "Help" },
          runtime: c2Ag,
        });
        await ghost.setActorId("agent-ag", "actor-ag");
        const ctxStore = createInMemoryExecutionContextStore();
        await ctxStore.ensure(ref, "active");
        const reg = new ExecutorRegistry<LocalRuntimeSettings>({
          identityResolver: {
            resolveIdentity: async () => ({
              actorId: "actor-ag",
              agentType: "general",
              sponsor: { actorId: "actor-alice", displayName: "Alice" },
            }),
          },
          ghostStore: ghost,
          contextStore: ctxStore,
          executorServices: {
            activator: {
              activate: vi.fn(async ({ ref: actRef }) => {
                activateCalls += 1;
                if (activateCalls === 1) {
                  throw new LocalRuntimeAuthenticationRequiredError(
                    "antigravity",
                  );
                }
                return makeActivatedRuntime(actRef, "p22-recovered");
              }),
            },
            stateFactory: async ({ ref: stateRef }) =>
              createTeamHubContextRuntimeState({
                client,
                ref: stateRef,
                configurationRevision: "1",
                providerKind: "antigravity",
                nativeProviderType: "antigravity",
              }),
          },
          features: createBuiltinAgentFeatures({
            services: { logger: silentLogger },
          }),
          restoreRecovery: {
            isRecoverable: ({ error }) =>
              isRecoverableContextRestoreFailure({ error }),
            classifyRetryCategory: ({ error }) =>
              classifyContextRestoreRetryCategory({ error }),
            readyScopeKey: (rt) =>
              `${rt.placement.computerId}\0${rt.placement.runtimeType}`,
          },
        });
        readyHook.fire = () =>
          reg.wakeDeferredContextRestores(
            ({ runtime: rt }) =>
              rt.placement.computerId === "c2" &&
              rt.placement.runtimeType === "antigravity",
            ["c2\0antigravity"],
          );
        try {
          await expect(reg.restore()).rejects.toThrow(AggregateError);
          expect(readyWokenCount).toBe(0);
          expect(activateCalls).toBe(1);
          // Immediate 0ms retry must fire and recover without needing a second ready!
          await vi.advanceTimersByTimeAsync(50);
          await waitUntil(() => activateCalls === 2);
          expect(activateCalls).toBe(2);
        } finally {
          await reg.close().catch(() => undefined);
        }
      }

      // P2-3: Cold-loaded [A] -> first wake work-state refresh throws transient 503 ->
      // MUST NOT enter legacy permanent pause; both bounded retry and scanNow() after
      // 503 clears recover and settle ["msg-a"].
      for (const recoveryTrigger of ["timer", "scan"] as const) {
        const th = createInMemoryTeamHubRuntimeState();
        putLocalAgent(th, "agent-ag", "antigravity", "ag-pro");
        const roomId = `room-r4-p23-${recoveryTrigger}`;
        const ref = metaRef("agent-ag", roomId);
        const key = encodeExecutionContextRef(ref);
        await th.client.ensureContext({
          ref: { kind: "meta", agent_id: "agent-ag", room_id: roomId },
          target_residency: "suspended",
        });
        let serverWaitingIds: string[] = ["msg-a"];
        let workStateReads = 0;
        let failNextWorkState503 = false;
        const settledAllowlists: Array<readonly string[] | undefined> = [];
        const client = new Proxy(th.client, {
          get(target, prop) {
            if (prop === "getWorkState") {
              return async () => {
                workStateReads += 1;
                if (failNextWorkState503) {
                  failNextWorkState503 = false;
                  throw new TeamHubRuntimeStateError(
                    503,
                    "Service Unavailable",
                    "SERVICE_UNAVAILABLE",
                    true,
                  );
                }
                return {
                  has_pending_work: serverWaitingIds.length > 0,
                  has_queued_runs: serverWaitingIds.length > 0,
                  message_steers: [],
                  max_input_sequence: "1",
                  waiting_input_ids: [...serverWaitingIds],
                };
              };
            }
            if (prop === "failUnavailableWaiting") {
              return async (body: {
                readonly allowed_input_ids?: readonly string[];
              }) => {
                settledAllowlists.push(body.allowed_input_ids);
                const allowed = new Set(body.allowed_input_ids ?? []);
                serverWaitingIds = serverWaitingIds.filter(
                  (id) => !allowed.has(id),
                );
                return {
                  skipped_running: false,
                  failed_run_ids: ["run-a"],
                  settled_steer_count: 0,
                  remaining_waiting_count: serverWaitingIds.length,
                  suspended: false,
                };
              };
            }
            return Reflect.get(target, prop, target);
          },
        });
        const wakes = new RunWakeDispatcher({
          claimContext: async () => undefined,
          listWaitingContexts: async () =>
            serverWaitingIds.length > 0 ? [key] : [],
        });
        const ghost = createInMemoryGhostStore<LocalRuntimeSettings>();
        await ghost.insert({
          agentId: "agent-ag",
          tenantId: "tenant-acme",
          revision: "1",
          agent: { name: "AG Agent", instructions: "Help" },
          runtime: c2Ag,
        });
        await ghost.setActorId("agent-ag", "actor-ag");
        const ctxStore = createInMemoryExecutionContextStore();
        await ctxStore.ensure(ref, "suspended");
        const reg = new ExecutorRegistry<LocalRuntimeSettings>({
          identityResolver: {
            resolveIdentity: async () => ({
              actorId: "actor-ag",
              agentType: "general",
              sponsor: { actorId: "actor-alice", displayName: "Alice" },
            }),
          },
          ghostStore: ghost,
          contextStore: ctxStore,
          executorServices: {
            activator: {
              activate: vi.fn(async () => {
                throw new LocalRuntimeAuthenticationRequiredError(
                  "antigravity",
                );
              }),
            },
            stateFactory: async ({ ref: stateRef }) =>
              createTeamHubContextRuntimeState({
                client,
                ref: stateRef,
                configurationRevision: "1",
                providerKind: "antigravity",
                nativeProviderType: "antigravity",
              }),
          },
          features: createBuiltinAgentFeatures({
            services: { runWakes: wakes, logger: silentLogger },
          }),
          restoreRecovery: {
            isRecoverable: ({ error }) =>
              isRecoverableContextRestoreFailure({ error }),
            classifyRetryCategory: ({ error }) =>
              classifyContextRestoreRetryCategory({ error }),
            readyScopeKey: (rt) =>
              `${rt.placement.computerId}\0${rt.placement.runtimeType}`,
          },
        });
        try {
          // Cold restore loads [A] while suspended.
          await reg.restore();
          expect(workStateReads).toBe(1);
          // First wake hits transient 503 on work-state refresh + auth failure.
          failNextWorkState503 = true;
          wakes.wake(key, "queued");
          await vi.advanceTimersByTimeAsync(50);
          expect(settledAllowlists).toEqual([]);
          expect(workStateReads).toBe(2);

          if (recoveryTrigger === "timer") {
            // Bounded retry timer automatically recovers and settles ["msg-a"].
            await vi.advanceTimersByTimeAsync(1_100);
          } else {
            // Explicit scan after 503 clears immediately recovers without manual start.
            await wakes.scanNow();
            await vi.advanceTimersByTimeAsync(50);
          }
          await waitUntil(() => serverWaitingIds.length === 0);
          expect(settledAllowlists).toEqual([["msg-a"]]);
        } finally {
          wakes.close();
          await reg.close().catch(() => undefined);
        }
      }

      // P2-4: Suspended Context activated via queued wake persists "active" before 405
      // pause -> pause MUST save persisted "active" record so matching ready recovers
      // immediately (not skipped as stale "suspended"), while a genuine later suspend
      // still causes #retryRestore to skip.
      for (const externallySuspended of [false, true] as const) {
        const th = createInMemoryTeamHubRuntimeState();
        putLocalAgent(th, "agent-ag", "antigravity", "ag-pro");
        const roomId = `room-r4-p24-${externallySuspended ? "sus" : "act"}`;
        const ref = metaRef("agent-ag", roomId);
        const key = encodeExecutionContextRef(ref);
        await th.client.ensureContext({
          ref: { kind: "meta", agent_id: "agent-ag", room_id: roomId },
          target_residency: "suspended",
        });
        let upgraded = false;
        let activateCalls = 0;
        let serverWaitingIds: string[] = ["msg-a"];
        const client = new Proxy(th.client, {
          get(target, prop) {
            if (prop === "getWorkState") {
              return async () => ({
                has_pending_work: serverWaitingIds.length > 0,
                has_queued_runs: serverWaitingIds.length > 0,
                message_steers: [],
                max_input_sequence: "1",
                waiting_input_ids: [...serverWaitingIds],
              });
            }
            if (prop === "failUnavailableWaiting") {
              return async (body: {
                readonly allowed_input_ids?: readonly string[];
              }) => {
                if (!upgraded) {
                  throw new TeamHubRuntimeStateError(
                    405,
                    "method not allowed",
                    "METHOD_NOT_ALLOWED",
                    false,
                  );
                }
                const allowed = new Set(body.allowed_input_ids ?? []);
                serverWaitingIds = serverWaitingIds.filter(
                  (id) => !allowed.has(id),
                );
                return {
                  skipped_running: false,
                  failed_run_ids: ["run-a"],
                  settled_steer_count: 0,
                  remaining_waiting_count: serverWaitingIds.length,
                  suspended: false,
                };
              };
            }
            return Reflect.get(target, prop, target);
          },
        });
        const wakes = new RunWakeDispatcher({
          claimContext: async () => undefined,
          listWaitingContexts: async () =>
            serverWaitingIds.length > 0 ? [key] : [],
        });
        const ghost = createInMemoryGhostStore<LocalRuntimeSettings>();
        await ghost.insert({
          agentId: "agent-ag",
          tenantId: "tenant-acme",
          revision: "1",
          agent: { name: "AG Agent", instructions: "Help" },
          runtime: c2Ag,
        });
        await ghost.setActorId("agent-ag", "actor-ag");
        const ctxStore = createInMemoryExecutionContextStore();
        await ctxStore.ensure(ref, "suspended");
        const reg = new ExecutorRegistry<LocalRuntimeSettings>({
          identityResolver: {
            resolveIdentity: async () => ({
              actorId: "actor-ag",
              agentType: "general",
              sponsor: { actorId: "actor-alice", displayName: "Alice" },
            }),
          },
          ghostStore: ghost,
          contextStore: ctxStore,
          executorServices: {
            activator: {
              activate: vi.fn(async () => {
                activateCalls += 1;
                throw new LocalRuntimeAuthenticationRequiredError(
                  "antigravity",
                );
              }),
            },
            stateFactory: async ({ ref: stateRef }) =>
              createTeamHubContextRuntimeState({
                client,
                ref: stateRef,
                configurationRevision: "1",
                providerKind: "antigravity",
                nativeProviderType: "antigravity",
              }),
          },
          features: createBuiltinAgentFeatures({
            services: { runWakes: wakes, logger: silentLogger },
          }),
          restoreRecovery: {
            isRecoverable: ({ error }) =>
              isRecoverableContextRestoreFailure({ error }),
            classifyRetryCategory: ({ error }) =>
              classifyContextRestoreRetryCategory({ error }),
            readyScopeKey: (rt) =>
              `${rt.placement.computerId}\0${rt.placement.runtimeType}`,
          },
        });
        try {
          await reg.restore();
          wakes.wake(key, "queued");
          await vi.advanceTimersByTimeAsync(50);
          await waitUntil(() => activateCalls === 1);
          expect((await ctxStore.get(ref))?.targetResidency).toBe("active");

          upgraded = true;
          if (externallySuspended) {
            await ctxStore.setTargetResidency(ref, "suspended");
          }
          const woken = reg.wakeDeferredContextRestores(
            ({ runtime: rt }) =>
              rt.placement.computerId === "c2" &&
              rt.placement.runtimeType === "antigravity",
            ["c2\0antigravity"],
          );
          expect(woken).toBe(1);
          await vi.advanceTimersByTimeAsync(100);
          if (externallySuspended) {
            expect(activateCalls).toBe(1);
            expect(serverWaitingIds).toEqual(["msg-a"]);
          } else {
            await waitUntil(() => serverWaitingIds.length === 0);
            expect(activateCalls).toBe(2);
          }
        } finally {
          wakes.close();
          await reg.close().catch(() => undefined);
        }
      }

      // P2-5: Shared activation on bound active Context: trusted B starts -> ONLY ready
      // fires -> trusted C joins same shared activation -> throws admissionError.
      // Latecomer C MUST NOT overwrite initiator B's earlier ready generation -> retries
      // immediately at 0ms instead of waiting 30_000ms!
      {
        const ghost = createInMemoryGhostStore<LocalRuntimeSettings>();
        await ghost.insert({
          agentId: "agent-p25-shared",
          tenantId: "tenant-acme",
          revision: "1",
          agent: { name: "Shared Agent", instructions: "Help" },
          runtime: c2Ag,
        });
        await ghost.setActorId("agent-p25-shared", "actor-p25-shared");
        const ctxStore = createInMemoryExecutionContextStore();
        const ref = metaRef("agent-p25-shared", "room-r4-p25");
        await ctxStore.ensure(ref, "active");

        let activateCalls = 0;
        let firstEntered!: () => void;
        const firstEnteredPromise = new Promise<void>(
          (resolve) => (firstEntered = resolve),
        );
        let releaseFirst!: () => void;
        const reg = new ExecutorRegistry<LocalRuntimeSettings>({
          identityResolver: {
            resolveIdentity: async () => ({
              actorId: "actor-p25-shared",
              agentType: "general",
              sponsor: { actorId: "actor-alice", displayName: "Alice" },
            }),
          },
          ghostStore: ghost,
          contextStore: ctxStore,
          executorServices: {
            activator: {
              activate: vi.fn(async ({ ref: actRef }) => {
                activateCalls += 1;
                if (activateCalls === 1) {
                  firstEntered();
                  await new Promise<void>(
                    (resolve) => (releaseFirst = resolve),
                  );
                  throw admissionError;
                }
                return makeActivatedRuntime(actRef, "p25-shared");
              }),
            },
            stateFactory: async ({ ref: stateRef }) =>
              new TestContextRuntimeState({
                databasePath: path.join(root, "r4-p25.sqlite"),
                ref: stateRef,
              }),
          },
          features: createBuiltinAgentFeatures({
            services: { logger: silentLogger },
          }),
          restoreRecovery: {
            isRecoverable: ({ error }) =>
              isRecoverableContextRestoreFailure({ error }),
            classifyRetryCategory: ({ error }) =>
              classifyContextRestoreRetryCategory({ error }),
            maxRetryAttempts: () => 5,
            retryDelayMs: () => 30_000,
            readyScopeKey: (rt) =>
              `${rt.placement.computerId}\0${rt.placement.runtimeType}`,
          },
        });
        let requestActiveCalls = 0;
        const origRequestActive = ContextExecutor.prototype.requestActive;
        const requestActiveSpy = vi.spyOn(
          ContextExecutor.prototype,
          "requestActive",
        );
        requestActiveSpy.mockImplementation(function (
          this: ContextExecutor<LocalRuntimeSettings>,
          reason: string,
          persistTarget?: boolean,
        ) {
          requestActiveCalls += 1;
          return origRequestActive.call(this, reason, persistTarget);
        });
        try {
          const turnB = reg.submitTrustedTurn({
            target: ref,
            messages: [textMessage("msg-b", "B starts")],
          });
          await firstEnteredPromise;
          expect(requestActiveCalls).toBe(1);
          // ONLY ready fires while B's activation is in flight.
          reg.wakeDeferredContextRestores(
            ({ runtime: rt }) =>
              rt.placement.computerId === "c2" &&
              rt.placement.runtimeType === "antigravity",
            ["c2\0antigravity"],
          );
          // Latecomer C joins the same shared activation after ready already bumped gen.
          const turnC = reg.submitTrustedTurn({
            target: ref,
            messages: [textMessage("msg-c", "C joins")],
          });
          await waitUntil(() => requestActiveCalls === 2);
          releaseFirst();
          await expect(turnB).rejects.toThrow(
            LocalRuntimeAdmissionUnavailableError,
          );
          await expect(turnC).rejects.toThrow(
            LocalRuntimeAdmissionUnavailableError,
          );
          // Well below 30_000ms backoff, must short-circuit to 0ms and succeed!
          await vi.advanceTimersByTimeAsync(100);
          await waitUntil(() => activateCalls === 2);
          expect(activateCalls).toBe(2);
        } finally {
          requestActiveSpy.mockRestore();
          await reg.close().catch(() => undefined);
        }
      }

      // P2-6: Delayed getWorkState [A] started by cancelTrustedTurn BEFORE wake resolves
      // DURING persistTargetResidency("active") after B coalesced -> MUST be rejected by
      // minValidWaitingSnapshotTick (never marked fresh), so first activation passes [A, B]!
      for (const wakeKind of ["queued", "steered"] as const) {
        const th = createInMemoryTeamHubRuntimeState();
        putLocalAgent(th, "agent-ag", "antigravity", "ag-pro");
        const roomId = `room-r4-p26-${wakeKind}`;
        const ref = metaRef("agent-ag", roomId);
        const key = encodeExecutionContextRef(ref);
        await th.client.ensureContext({
          ref: { kind: "meta", agent_id: "agent-ag", room_id: roomId },
          target_residency: "suspended",
        });
        let serverWaitingIds: string[] = ["msg-a"];
        let serverMaxSeq = "1";
        let holdNextWorkState = false;
        let delayedReadStarted!: () => void;
        const delayedReadStartedPromise = new Promise<void>(
          (resolve) => (delayedReadStarted = resolve),
        );
        let releaseDelayedRead!: () => void;
        let delayedReadDone!: () => void;
        const delayedReadDonePromise = new Promise<void>(
          (resolve) => (delayedReadDone = resolve),
        );
        const receivedAllowlists: Array<readonly string[] | undefined> = [];
        const client = new Proxy(th.client, {
          get(target, prop) {
            if (prop === "getWorkState") {
              return async () => {
                if (holdNextWorkState) {
                  holdNextWorkState = false;
                  const staleSnapshot = {
                    has_pending_work: true,
                    has_queued_runs: true,
                    message_steers: [],
                    max_input_sequence: serverMaxSeq,
                    waiting_input_ids: [...serverWaitingIds],
                  };
                  delayedReadStarted();
                  await new Promise<void>(
                    (resolve) => (releaseDelayedRead = resolve),
                  );
                  return staleSnapshot;
                }
                return {
                  has_pending_work: serverWaitingIds.length > 0,
                  has_queued_runs: serverWaitingIds.length > 0,
                  message_steers: [],
                  max_input_sequence: serverMaxSeq,
                  waiting_input_ids: [...serverWaitingIds],
                };
              };
            }
            if (prop === "submitTrustedTurn") {
              return async () => ({
                run_id: "run-c-terminal",
                created: false,
              });
            }
            if (prop === "cancelRun") {
              return async () => ({
                status: "already_terminal" as const,
              });
            }
            if (prop === "failUnavailableWaiting") {
              return async (body: {
                readonly allowed_input_ids?: readonly string[];
              }) => {
                receivedAllowlists.push(body.allowed_input_ids);
                const allowed = new Set(body.allowed_input_ids ?? []);
                const allAllowed =
                  serverWaitingIds.length > 0 &&
                  serverWaitingIds.every((id) => allowed.has(id));
                if (allAllowed) {
                  serverWaitingIds = [];
                  return {
                    skipped_running: false,
                    failed_run_ids: ["run-ab"],
                    settled_steer_count: 0,
                    remaining_waiting_count: 0,
                    suspended: false,
                  };
                }
                return {
                  skipped_running: false,
                  failed_run_ids: [],
                  settled_steer_count: 0,
                  remaining_waiting_count: 1,
                  suspended: false,
                };
              };
            }
            return Reflect.get(target, prop, target);
          },
        });
        const wakes = new RunWakeDispatcher({
          claimContext: async () => undefined,
          listWaitingContexts: async () =>
            serverWaitingIds.length > 0 ? [key] : [],
        });
        const ghost = createInMemoryGhostStore<LocalRuntimeSettings>();
        await ghost.insert({
          agentId: "agent-ag",
          tenantId: "tenant-acme",
          revision: "1",
          agent: { name: "AG Agent", instructions: "Help" },
          runtime: c2Ag,
        });
        await ghost.setActorId("agent-ag", "actor-ag");
        const baseStore = createInMemoryExecutionContextStore();
        await baseStore.ensure(ref, "suspended");
        let releasedDuringPersist = false;
        const ctxStore: ExecutionContextStore = new Proxy(baseStore, {
          get(target, prop) {
            if (prop === "setTargetResidency") {
              return async (
                targetRef: ExecutionContextRef,
                residency: "active" | "suspended",
              ) => {
                // Release the pre-wake stale [A] read right during persistTargetResidency("active")!
                if (residency === "active" && !releasedDuringPersist) {
                  releasedDuringPersist = true;
                  releaseDelayedRead();
                  await delayedReadDonePromise;
                }
                return target.setTargetResidency(targetRef, residency);
              };
            }
            const value = Reflect.get(target, prop, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
        const reg = new ExecutorRegistry<LocalRuntimeSettings>({
          identityResolver: {
            resolveIdentity: async () => ({
              actorId: "actor-ag",
              agentType: "general",
              sponsor: { actorId: "actor-alice", displayName: "Alice" },
            }),
          },
          ghostStore: ghost,
          contextStore: ctxStore,
          executorServices: {
            activator: {
              activate: vi.fn(async () => {
                throw new LocalRuntimeAuthenticationRequiredError(
                  "antigravity",
                );
              }),
            },
            stateFactory: async ({ ref: stateRef }) =>
              createTeamHubContextRuntimeState({
                client,
                ref: stateRef,
                configurationRevision: "1",
                providerKind: "antigravity",
                nativeProviderType: "antigravity",
              }),
          },
          features: createBuiltinAgentFeatures({
            services: { runWakes: wakes, logger: silentLogger },
          }),
        });
        try {
          await reg.restore();
          // cancelTrustedTurn for terminal C starts getWorkState returning [A] and pauses it.
          holdNextWorkState = true;
          const cancelPromise = reg
            .cancelTrustedTurn({
              target: ref,
              messages: [textMessage("msg-c", "canceled C")],
            })
            .finally(() => delayedReadDone());
          await delayedReadStartedPromise;

          // B coalesces into A and wake arrives BEFORE the delayed [A] read resolves!
          serverWaitingIds = ["msg-a", "msg-b"];
          serverMaxSeq = "2";
          wakes.wake(key, wakeKind);
          await vi.advanceTimersByTimeAsync(50);
          await cancelPromise;
          await waitUntil(() => receivedAllowlists.length === 1);
          // Delayed [A] read MUST NOT mark cache fresh; first activation passes ["msg-a", "msg-b"]!
          expect(receivedAllowlists).toEqual([["msg-a", "msg-b"]]);
          expect(serverWaitingIds).toEqual([]);
        } finally {
          wakes.close();
          await reg.close().catch(() => undefined);
        }
      }
    } finally {
      vi.useRealTimers();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("Round 5 regressions: P2-1 auth 0ms retry replaces stale 30s backoff, P2-2 XOR pause cancels stale timers and dedupes ready wakes, P2-3 prolonged work-state 503 exhaustion preserves ready wakes and probes lightly without 4->8->12 storms", async () => {
    vi.useFakeTimers({
      ...FAKE_TIMER_OPTIONS,
      toFake: [...FAKE_TIMER_OPTIONS.toFake],
    });
    const root = await mkdtemp(path.join(os.tmpdir(), "linger-1999-r5-"));
    const c2Ag: LocalRuntimeSettings = {
      type: "local",
      model: "ag-pro",
      placement: {
        type: "local",
        computerId: "c2",
        tenantId: "tenant-acme",
        ownerActorId: "actor-alice",
        runtimeType: "antigravity",
        workspaceGrantId: "grant-owner",
        assignmentRevision: 1,
      },
    };
    const admissionError = new LocalRuntimeAdmissionUnavailableError(
      'Local Computer runtime "antigravity" is unavailable (status: error, RUNTIME_DIAGNOSTIC_FAILED)',
      {
        diagnosticStatus: "error",
        diagnosticCode: "RUNTIME_DIAGNOSTIC_FAILED",
      },
    );
    const makeActivatedRuntime = (
      ref: ExecutionContextRef,
      name: string,
    ): ActivatedContextRuntime => ({
      ref,
      provider: {
        createSession: async () => ({ threadId: `thread-${name}` }),
        resumeSession: async (session) => session,
        inspectHistory: async () => {
          throw new Error("unused");
        },
        compactSession: async () => {
          throw new Error("unused");
        },
        startRun: async () => {
          throw new Error("unused");
        },
        steer: async () => ({ turnId: "turn-1" }),
        close: async () => undefined,
      },
      runtimeName: "test",
      runtimeSession: { threadId: `thread-${name}` },
      sessionSpec: {
        workingDirectory: "/workspace",
        threadName: name,
        sandboxMode: "workspace-write",
        resources: { mcpServers: [] },
      },
      prepareNextRun: () => Promise.resolve(true),
      setActiveRunContext() {},
      deactivate: async () => undefined,
    });
    const silentLogger = {
      log: () => undefined,
      child() {
        return this;
      },
    };
    const textMessage = (messageId: string, text: string) => ({
      messageId,
      rawMessage: text,
      segments: [{ type: "text" as const, content: text }] as const,
    });

    try {
      // P2-1: First start hits admission unavailable leaving a 30s backoff timer;
      // second start freezes [] then trusted B joins and fails authentication_required ->
      // 0ms auth settlement retry MUST replace the stale 30s timer and settle ["msg-b"]
      // immediately (well before 30s), with zero leftover 30s firing afterward.
      {
        const th = createInMemoryTeamHubRuntimeState();
        putLocalAgent(th, "agent-ag", "antigravity", "ag-pro");
        const ref = metaRef("agent-ag", "room-r5-p21");
        const key = encodeExecutionContextRef(ref);
        await th.client.ensureContext({
          ref: { kind: "meta", agent_id: "agent-ag", room_id: "room-r5-p21" },
          target_residency: "active",
        });
        let serverWaitingIds: string[] = [];
        let serverMaxSeq = "0";
        const settledAllowlists: Array<readonly string[] | undefined> = [];
        const client = new Proxy(th.client, {
          get(target, prop) {
            if (prop === "getWorkState") {
              return async () => ({
                has_pending_work: serverWaitingIds.length > 0,
                has_queued_runs: serverWaitingIds.length > 0,
                message_steers: [],
                max_input_sequence: serverMaxSeq,
                waiting_input_ids: [...serverWaitingIds],
              });
            }
            if (prop === "submitTrustedTurn") {
              return async (body: {
                readonly inputs: readonly { readonly input_id: string }[];
              }) => {
                for (const input of body.inputs) {
                  if (!serverWaitingIds.includes(input.input_id)) {
                    serverWaitingIds.push(input.input_id);
                  }
                }
                serverMaxSeq = String(Number(serverMaxSeq) + 1);
                return {
                  run_id: `run-${serverMaxSeq}`,
                  created: true,
                  context: {
                    context_key: key,
                    target_residency: "active" as const,
                    state_revision: serverMaxSeq,
                    next_input_sequence: serverMaxSeq,
                  },
                };
              };
            }
            if (prop === "failUnavailableWaiting") {
              return async (body: {
                readonly allowed_input_ids?: readonly string[];
              }) => {
                settledAllowlists.push(body.allowed_input_ids);
                const allowed = new Set(body.allowed_input_ids ?? []);
                serverWaitingIds = serverWaitingIds.filter(
                  (id) => !allowed.has(id),
                );
                return {
                  skipped_running: false,
                  failed_run_ids: ["run-b"],
                  settled_steer_count: 0,
                  remaining_waiting_count: serverWaitingIds.length,
                  suspended: false,
                };
              };
            }
            return Reflect.get(target, prop, target);
          },
        });
        const ghost = createInMemoryGhostStore<LocalRuntimeSettings>();
        await ghost.insert({
          agentId: "agent-ag",
          tenantId: "tenant-acme",
          revision: "1",
          agent: { name: "AG Agent", instructions: "Help" },
          runtime: c2Ag,
        });
        await ghost.setActorId("agent-ag", "actor-ag");
        const ctxStore = createInMemoryExecutionContextStore();
        await ctxStore.ensure(ref, "active");

        let activateCalls = 0;
        let secondStartEntered!: () => void;
        const secondStartEnteredPromise = new Promise<void>(
          (resolve) => (secondStartEntered = resolve),
        );
        let releaseSecondStart!: () => void;
        const reg = new ExecutorRegistry<LocalRuntimeSettings>({
          identityResolver: {
            resolveIdentity: async () => ({
              actorId: "actor-ag",
              agentType: "general",
              sponsor: { actorId: "actor-alice", displayName: "Alice" },
            }),
          },
          ghostStore: ghost,
          contextStore: ctxStore,
          executorServices: {
            activator: {
              activate: vi.fn(async () => {
                activateCalls += 1;
                if (activateCalls === 1) throw admissionError;
                if (activateCalls === 2) {
                  secondStartEntered();
                  await new Promise<void>(
                    (resolve) => (releaseSecondStart = resolve),
                  );
                }
                throw new LocalRuntimeAuthenticationRequiredError(
                  "antigravity",
                );
              }),
            },
            stateFactory: async ({ ref: stateRef }) =>
              createTeamHubContextRuntimeState({
                client,
                ref: stateRef,
                configurationRevision: "1",
                providerKind: "antigravity",
                nativeProviderType: "antigravity",
              }),
          },
          features: createBuiltinAgentFeatures({
            services: { logger: silentLogger },
          }),
          restoreRecovery: {
            isRecoverable: ({ error }) =>
              isRecoverableContextRestoreFailure({ error }),
            classifyRetryCategory: ({ error }) =>
              classifyContextRestoreRetryCategory({ error }),
            maxRetryAttempts: () => 5,
            retryDelayMs: () => 30_000,
            readyScopeKey: (rt) =>
              `${rt.placement.computerId}\0${rt.placement.runtimeType}`,
          },
        });
        try {
          // 1st start leaves a 30s runtime_admission_unavailable deferred timer.
          await expect(reg.startContext(ref)).rejects.toThrow(
            LocalRuntimeAdmissionUnavailableError,
          );
          expect(activateCalls).toBe(1);

          // 2nd start freezes [] while trusted B commits & joins; hits auth failure.
          const secondStart = reg.startContext(ref);
          await secondStartEnteredPromise;
          const trustedB = reg.submitTrustedTurn({
            target: ref,
            messages: [textMessage("msg-b", "hello B")],
          });
          await waitUntil(() => serverWaitingIds.includes("msg-b"));
          releaseSecondStart();
          await expect(secondStart).rejects.toThrow(
            LocalRuntimeAuthenticationRequiredError,
          );
          await expect(trustedB).rejects.toThrow(
            LocalRuntimeAuthenticationRequiredError,
          );

          // Must settle immediately via 0ms retry (replacing the stale 30s timer)!
          await vi.advanceTimersByTimeAsync(100);
          await waitUntil(() => serverWaitingIds.length === 0);
          expect(settledAllowlists).toEqual([["msg-b"]]);
          expect(activateCalls).toBe(3);

          // Advancing past the old 30s mark MUST NOT trigger any stale timer!
          await vi.advanceTimersByTimeAsync(35_000);
          expect(activateCalls).toBe(3);
        } finally {
          await reg.close().catch(() => undefined);
        }
      }

      // P2-2a: restore() hits admission unavailable (30s timer), then explicit resume()
      // hits 405 pause -> pause MUST cancel the stale 30s timer (strict XOR) so:
      // (i) upgraded live queued B / scanNow unpauses and settles immediately, AND
      // (ii) single matching ready wakes ONCE (returns 1, activations +1, never 2 / +2).
      for (const followUp of ["queued_upgrade", "single_ready"] as const) {
        const th = createInMemoryTeamHubRuntimeState();
        putLocalAgent(th, "agent-ag", "antigravity", "ag-pro");
        const roomId = `room-r5-p22a-${followUp}`;
        const ref = metaRef("agent-ag", roomId);
        const key = encodeExecutionContextRef(ref);
        await th.client.ensureContext({
          ref: { kind: "meta", agent_id: "agent-ag", room_id: roomId },
          target_residency: "active",
        });
        let serverWaitingIds: string[] = ["msg-a"];
        let serverMaxSeq = "1";
        let upgraded = false;
        let activateCalls = 0;
        const settledAllowlists: Array<readonly string[] | undefined> = [];
        const client = new Proxy(th.client, {
          get(target, prop) {
            if (prop === "getWorkState") {
              return async () => ({
                has_pending_work: serverWaitingIds.length > 0,
                has_queued_runs: serverWaitingIds.length > 0,
                message_steers: [],
                max_input_sequence: serverMaxSeq,
                waiting_input_ids: [...serverWaitingIds],
              });
            }
            if (prop === "failUnavailableWaiting") {
              return async (body: {
                readonly allowed_input_ids?: readonly string[];
              }) => {
                settledAllowlists.push(body.allowed_input_ids);
                if (!upgraded) {
                  throw new TeamHubRuntimeStateError(
                    405,
                    "method not allowed",
                    "METHOD_NOT_ALLOWED",
                    false,
                  );
                }
                const allowed = new Set(body.allowed_input_ids ?? []);
                serverWaitingIds = serverWaitingIds.filter(
                  (id) => !allowed.has(id),
                );
                return {
                  skipped_running: false,
                  failed_run_ids: ["run-settled"],
                  settled_steer_count: 0,
                  remaining_waiting_count: serverWaitingIds.length,
                  suspended: false,
                };
              };
            }
            return Reflect.get(target, prop, target);
          },
        });
        const wakes = new RunWakeDispatcher({
          claimContext: async () => undefined,
          listWaitingContexts: async () =>
            serverWaitingIds.length > 0 ? [key] : [],
        });
        const ghost = createInMemoryGhostStore<LocalRuntimeSettings>();
        await ghost.insert({
          agentId: "agent-ag",
          tenantId: "tenant-acme",
          revision: "1",
          agent: { name: "AG Agent", instructions: "Help" },
          runtime: c2Ag,
        });
        await ghost.setActorId("agent-ag", "actor-ag");
        const ctxStore = createInMemoryExecutionContextStore();
        await ctxStore.ensure(ref, "active");
        const reg = new ExecutorRegistry<LocalRuntimeSettings>({
          identityResolver: {
            resolveIdentity: async () => ({
              actorId: "actor-ag",
              agentType: "general",
              sponsor: { actorId: "actor-alice", displayName: "Alice" },
            }),
          },
          ghostStore: ghost,
          contextStore: ctxStore,
          executorServices: {
            activator: {
              activate: vi.fn(async () => {
                activateCalls += 1;
                if (activateCalls === 1) throw admissionError;
                throw new LocalRuntimeAuthenticationRequiredError(
                  "antigravity",
                );
              }),
            },
            stateFactory: async ({ ref: stateRef }) =>
              createTeamHubContextRuntimeState({
                client,
                ref: stateRef,
                configurationRevision: "1",
                providerKind: "antigravity",
                nativeProviderType: "antigravity",
              }),
          },
          features: createBuiltinAgentFeatures({
            services: { runWakes: wakes, logger: silentLogger },
          }),
          restoreRecovery: {
            isRecoverable: ({ error }) =>
              isRecoverableContextRestoreFailure({ error }),
            classifyRetryCategory: ({ error }) =>
              classifyContextRestoreRetryCategory({ error }),
            maxRetryAttempts: () => 5,
            retryDelayMs: () => 30_000,
            readyScopeKey: (rt) =>
              `${rt.placement.computerId}\0${rt.placement.runtimeType}`,
          },
        });
        try {
          // 1st activation via restore() leaves a 30s admission backoff timer.
          await reg.restore();
          expect(activateCalls).toBe(1);

          // Explicit resumeContext() hits auth failure + 405 -> pauses & cancels 30s timer!
          await expect(reg.resumeContext(ref)).rejects.toThrow(
            LocalRuntimeAuthenticationRequiredError,
          );
          expect(activateCalls).toBe(2);

          if (followUp === "queued_upgrade") {
            upgraded = true;
            serverWaitingIds = ["msg-a", "msg-b"];
            serverMaxSeq = "2";
            wakes.wake(key, "queued");
            await vi.advanceTimersByTimeAsync(100);
            await waitUntil(() => serverWaitingIds.length === 0);
            expect(activateCalls).toBe(3);
            expect(settledAllowlists).toEqual([["msg-a"], ["msg-a", "msg-b"]]);
          } else {
            upgraded = true;
            const woken = reg.wakeDeferredContextRestores(
              ({ runtime: rt }) =>
                rt.placement.computerId === "c2" &&
                rt.placement.runtimeType === "antigravity",
              ["c2\0antigravity"],
            );
            expect(woken).toBe(1);
            await vi.advanceTimersByTimeAsync(100);
            await waitUntil(() => serverWaitingIds.length === 0);
            expect(activateCalls).toBe(3);
            // Advancing past 30s confirms the stale timer was cancelled (still 3).
            await vi.advanceTimersByTimeAsync(35_000);
            expect(activateCalls).toBe(3);
          }
        } finally {
          wakes.close();
          await reg.close().catch(() => undefined);
        }
      }

      // P2-2b: 503 arms a 1s auth_settlement_retry timer, then explicit start() hits 405
      // and writes pause -> MUST cancel the residual 1s timer so advancing 5s with no ready
      // triggers ZERO extra activations.
      {
        const th = createInMemoryTeamHubRuntimeState();
        putLocalAgent(th, "agent-ag", "antigravity", "ag-pro");
        const ref = metaRef("agent-ag", "room-r5-p22b");
        const key = encodeExecutionContextRef(ref);
        await th.client.ensureContext({
          ref: { kind: "meta", agent_id: "agent-ag", room_id: "room-r5-p22b" },
          target_residency: "suspended",
        });
        let failNextWorkState503 = false;
        let activateCalls = 0;
        const client = new Proxy(th.client, {
          get(target, prop) {
            if (prop === "getWorkState") {
              return async () => {
                if (failNextWorkState503) {
                  failNextWorkState503 = false;
                  throw new TeamHubRuntimeStateError(
                    503,
                    "Service Unavailable",
                    "SERVICE_UNAVAILABLE",
                    true,
                  );
                }
                return {
                  has_pending_work: true,
                  has_queued_runs: true,
                  message_steers: [],
                  max_input_sequence: "1",
                  waiting_input_ids: ["msg-a"],
                };
              };
            }
            if (prop === "failUnavailableWaiting") {
              return async () => {
                throw new TeamHubRuntimeStateError(
                  405,
                  "method not allowed",
                  "METHOD_NOT_ALLOWED",
                  false,
                );
              };
            }
            return Reflect.get(target, prop, target);
          },
        });
        const wakes = new RunWakeDispatcher({
          claimContext: async () => undefined,
          listWaitingContexts: async () => [key],
        });
        const ghost = createInMemoryGhostStore<LocalRuntimeSettings>();
        await ghost.insert({
          agentId: "agent-ag",
          tenantId: "tenant-acme",
          revision: "1",
          agent: { name: "AG Agent", instructions: "Help" },
          runtime: c2Ag,
        });
        await ghost.setActorId("agent-ag", "actor-ag");
        const ctxStore = createInMemoryExecutionContextStore();
        await ctxStore.ensure(ref, "suspended");
        const reg = new ExecutorRegistry<LocalRuntimeSettings>({
          identityResolver: {
            resolveIdentity: async () => ({
              actorId: "actor-ag",
              agentType: "general",
              sponsor: { actorId: "actor-alice", displayName: "Alice" },
            }),
          },
          ghostStore: ghost,
          contextStore: ctxStore,
          executorServices: {
            activator: {
              activate: vi.fn(async () => {
                activateCalls += 1;
                throw new LocalRuntimeAuthenticationRequiredError(
                  "antigravity",
                );
              }),
            },
            stateFactory: async ({ ref: stateRef }) =>
              createTeamHubContextRuntimeState({
                client,
                ref: stateRef,
                configurationRevision: "1",
                providerKind: "antigravity",
                nativeProviderType: "antigravity",
              }),
          },
          features: createBuiltinAgentFeatures({
            services: { runWakes: wakes, logger: silentLogger },
          }),
          restoreRecovery: {
            isRecoverable: ({ error }) =>
              isRecoverableContextRestoreFailure({ error }),
            classifyRetryCategory: ({ error }) =>
              classifyContextRestoreRetryCategory({ error }),
            readyScopeKey: (rt) =>
              `${rt.placement.computerId}\0${rt.placement.runtimeType}`,
          },
        });
        try {
          await reg.restore();
          // 1st wake hits 503 -> arms 1s auth_settlement_retry timer.
          failNextWorkState503 = true;
          wakes.wake(key, "queued");
          await vi.advanceTimersByTimeAsync(50);
          expect(activateCalls).toBe(1);

          // Before 1s fires, explicit start() reads [A] and hits 405 -> pauses & cancels 1s timer!
          await expect(reg.startContext(ref)).rejects.toThrow(
            LocalRuntimeAuthenticationRequiredError,
          );
          expect(activateCalls).toBe(2);

          // Advance 5s with NO ready -> residual 1s timer MUST NOT fire!
          await vi.advanceTimersByTimeAsync(5_000);
          expect(activateCalls).toBe(2);
        } finally {
          wakes.close();
          await reg.close().catch(() => undefined);
        }
      }

      // P2-3: Continuous work-state 503 exhaustion (4 activations):
      // (a) matching ready DURING 4th activation consumes ready and retries immediately at 0ms;
      // (b) matching ready AFTER exhaustion wakes the exhausted pause immediately at 0ms;
      // (c) under prolonged 503, 2x scanNow() probes work-state lightly with 0 new activations
      //     (stays strictly at 4, never 8/12), and once 503 clears, scanNow() settles ["msg-a"]!
      for (const mode of [
        "ready_during_4th",
        "ready_after_exhaustion",
        "prolonged_503_scans_then_recover",
      ] as const) {
        const th = createInMemoryTeamHubRuntimeState();
        putLocalAgent(th, "agent-ag", "antigravity", "ag-pro");
        const roomId = `room-r5-p23-${mode}`;
        const ref = metaRef("agent-ag", roomId);
        const key = encodeExecutionContextRef(ref);
        await th.client.ensureContext({
          ref: { kind: "meta", agent_id: "agent-ag", room_id: roomId },
          target_residency: "suspended",
        });
        let serverWaitingIds: string[] = ["msg-a"];
        let workState503 = false;
        let workStateReads = 0;
        let activateCalls = 0;
        let authRecovered = false;
        const settledAllowlists: Array<readonly string[] | undefined> = [];
        const readyHook = { fire: () => -1 };
        const client = new Proxy(th.client, {
          get(target, prop) {
            if (prop === "getWorkState") {
              return async () => {
                workStateReads += 1;
                if (workState503) {
                  throw new TeamHubRuntimeStateError(
                    503,
                    "Service Unavailable",
                    "SERVICE_UNAVAILABLE",
                    true,
                  );
                }
                return {
                  has_pending_work: serverWaitingIds.length > 0,
                  has_queued_runs: serverWaitingIds.length > 0,
                  message_steers: [],
                  max_input_sequence: "1",
                  waiting_input_ids: [...serverWaitingIds],
                };
              };
            }
            if (prop === "failUnavailableWaiting") {
              return async (body: {
                readonly allowed_input_ids?: readonly string[];
              }) => {
                settledAllowlists.push(body.allowed_input_ids);
                const allowed = new Set(body.allowed_input_ids ?? []);
                serverWaitingIds = serverWaitingIds.filter(
                  (id) => !allowed.has(id),
                );
                return {
                  skipped_running: false,
                  failed_run_ids: ["run-a"],
                  settled_steer_count: 0,
                  remaining_waiting_count: serverWaitingIds.length,
                  suspended: false,
                };
              };
            }
            return Reflect.get(target, prop, target);
          },
        });
        const wakes = new RunWakeDispatcher({
          claimContext: async () => undefined,
          listWaitingContexts: async () =>
            serverWaitingIds.length > 0 ? [key] : [],
        });
        const ghost = createInMemoryGhostStore<LocalRuntimeSettings>();
        await ghost.insert({
          agentId: "agent-ag",
          tenantId: "tenant-acme",
          revision: "1",
          agent: { name: "AG Agent", instructions: "Help" },
          runtime: c2Ag,
        });
        await ghost.setActorId("agent-ag", "actor-ag");
        const ctxStore = createInMemoryExecutionContextStore();
        await ctxStore.ensure(ref, "suspended");
        const reg = new ExecutorRegistry<LocalRuntimeSettings>({
          identityResolver: {
            resolveIdentity: async () => ({
              actorId: "actor-ag",
              agentType: "general",
              sponsor: { actorId: "actor-alice", displayName: "Alice" },
            }),
          },
          ghostStore: ghost,
          contextStore: ctxStore,
          executorServices: {
            activator: {
              activate: vi.fn(async ({ ref: actRef }) => {
                activateCalls += 1;
                if (authRecovered) {
                  return makeActivatedRuntime(actRef, `p23-${mode}`);
                }
                if (mode === "ready_during_4th" && activateCalls === 4) {
                  // Only matching ready fires DURING the 4th activation before exhaustion!
                  authRecovered = true;
                  readyHook.fire();
                }
                throw new LocalRuntimeAuthenticationRequiredError(
                  "antigravity",
                );
              }),
            },
            stateFactory: async ({ ref: stateRef }) =>
              createTeamHubContextRuntimeState({
                client,
                ref: stateRef,
                configurationRevision: "1",
                providerKind: "antigravity",
                nativeProviderType: "antigravity",
              }),
          },
          features: createBuiltinAgentFeatures({
            services: { runWakes: wakes, logger: silentLogger },
          }),
          restoreRecovery: {
            isRecoverable: ({ error }) =>
              isRecoverableContextRestoreFailure({ error }),
            classifyRetryCategory: ({ error }) =>
              classifyContextRestoreRetryCategory({ error }),
            readyScopeKey: (rt) =>
              `${rt.placement.computerId}\0${rt.placement.runtimeType}`,
          },
        });
        readyHook.fire = () =>
          reg.wakeDeferredContextRestores(
            ({ runtime: rt }) =>
              rt.placement.computerId === "c2" &&
              rt.placement.runtimeType === "antigravity",
            ["c2\0antigravity"],
          );
        try {
          await reg.restore();
          // Drive 4 activations across 1s + 2s + 4s bounded retries under continuous 503.
          workState503 = true;
          wakes.wake(key, "queued");
          await vi.advanceTimersByTimeAsync(50);
          expect(activateCalls).toBe(1);
          await vi.advanceTimersByTimeAsync(1_050);
          expect(activateCalls).toBe(2);
          await vi.advanceTimersByTimeAsync(2_050);
          expect(activateCalls).toBe(3);
          await vi.advanceTimersByTimeAsync(4_050);

          if (mode === "ready_during_4th") {
            // 4th activation received in-flight ready -> immediately ran 5th and recovered!
            await vi.advanceTimersByTimeAsync(50);
            await waitUntil(() => activateCalls === 5);
            expect(activateCalls).toBe(5);
          } else if (mode === "ready_after_exhaustion") {
            expect(activateCalls).toBe(4);
            // Exhausted pause must wake immediately on single post-exhaustion ready!
            authRecovered = true;
            expect(readyHook.fire()).toBe(1);
            await vi.advanceTimersByTimeAsync(50);
            await waitUntil(() => activateCalls === 5);
            expect(activateCalls).toBe(5);
          } else {
            expect(activateCalls).toBe(4);
            const readsAfterExhaustion = workStateReads;
            // Two scanNow() cycles while 503 persists MUST only probe work-state
            // lightly (0 new activations; stays strictly at 4, never 8/12).
            await wakes.scanNow();
            await vi.advanceTimersByTimeAsync(10_000);
            await wakes.scanNow();
            await vi.advanceTimersByTimeAsync(10_000);
            expect(activateCalls).toBe(4);
            expect(workStateReads).toBe(readsAfterExhaustion + 2);

            // Once 503 clears, next scanNow() probes successfully, unpauses, activates
            // once (5), and settles ["msg-a"] immediately!
            workState503 = false;
            await wakes.scanNow();
            await vi.advanceTimersByTimeAsync(100);
            await waitUntil(() => serverWaitingIds.length === 0);
            expect(activateCalls).toBe(5);
            expect(settledAllowlists).toEqual([["msg-a"]]);
          }
        } finally {
          wakes.close();
          await reg.close().catch(() => undefined);
        }
      }
    } finally {
      vi.useRealTimers();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("Round 6 regressions: P2-1 queued restore retry token revoked on pause/replace, P2-2 scanNow probe exits no-op if ready took over pause during await, P2-3 post-exhaustion ready under continued 503 stays single-shot (4->5, never 8)", async () => {
    vi.useFakeTimers({
      ...FAKE_TIMER_OPTIONS,
      toFake: [...FAKE_TIMER_OPTIONS.toFake],
    });
    const root = await mkdtemp(path.join(os.tmpdir(), "linger-1999-r6-"));
    const c2Ag: LocalRuntimeSettings = {
      type: "local",
      model: "ag-pro",
      placement: {
        type: "local",
        computerId: "c2",
        tenantId: "tenant-acme",
        ownerActorId: "actor-alice",
        runtimeType: "antigravity",
        workspaceGrantId: "grant-owner",
        assignmentRevision: 1,
      },
    };
    const silentLogger = {
      log: () => undefined,
      child() {
        return this;
      },
    };

    try {
      // P2-1 (both paths):
      // (a) queued hits 503 -> 1s timer; immediate start hits 405 and matching ready fires
      //     during 405 (queuing the old 1s deferred behind start while #pauseUnsettledWaitingWork
      //     arms a 0ms retry); 25ms delayed follow-up 405 must NOT execute both -> total 3 (never 4)!
      // (b) queued hits 503 -> 1s timer; immediate start hits 405 taking 1080ms with NO ready
      //     (1s timer expires at 1000ms and queues behind start, then 405 pauses at 1080ms);
      //     queued old retry MUST see revoked token and no-op -> total 2 (never 3)!
      for (const variant of [
        "ready_during_405",
        "slow_405_no_ready",
      ] as const) {
        const th = createInMemoryTeamHubRuntimeState();
        putLocalAgent(th, "agent-ag", "antigravity", "ag-pro");
        const roomId = `room-r6-p21-${variant}`;
        const ref = metaRef("agent-ag", roomId);
        const key = encodeExecutionContextRef(ref);
        await th.client.ensureContext({
          ref: { kind: "meta", agent_id: "agent-ag", room_id: roomId },
          target_residency: "suspended",
        });
        let failNextWorkState503 = false;
        let activateCalls = 0;
        let failEndpointCalls = 0;
        const readyHook = { fire: () => -1 };
        const client = new Proxy(th.client, {
          get(target, prop) {
            if (prop === "getWorkState") {
              return async () => {
                if (failNextWorkState503) {
                  failNextWorkState503 = false;
                  throw new TeamHubRuntimeStateError(
                    503,
                    "Service Unavailable",
                    "SERVICE_UNAVAILABLE",
                    true,
                  );
                }
                return {
                  has_pending_work: true,
                  has_queued_runs: true,
                  message_steers: [],
                  max_input_sequence: "1",
                  waiting_input_ids: ["msg-a"],
                };
              };
            }
            if (prop === "failUnavailableWaiting") {
              return async () => {
                failEndpointCalls += 1;
                if (variant === "ready_during_405") {
                  if (failEndpointCalls === 1) {
                    readyHook.fire();
                  } else {
                    await new Promise<void>((resolve) =>
                      setTimeout(resolve, 25),
                    );
                  }
                } else {
                  await new Promise<void>((resolve) =>
                    setTimeout(resolve, 1_080),
                  );
                }
                throw new TeamHubRuntimeStateError(
                  405,
                  "method not allowed",
                  "METHOD_NOT_ALLOWED",
                  false,
                );
              };
            }
            return Reflect.get(target, prop, target);
          },
        });
        const wakes = new RunWakeDispatcher({
          claimContext: async () => undefined,
          listWaitingContexts: async () => [key],
        });
        const ghost = createInMemoryGhostStore<LocalRuntimeSettings>();
        await ghost.insert({
          agentId: "agent-ag",
          tenantId: "tenant-acme",
          revision: "1",
          agent: { name: "AG Agent", instructions: "Help" },
          runtime: c2Ag,
        });
        await ghost.setActorId("agent-ag", "actor-ag");
        const ctxStore = createInMemoryExecutionContextStore();
        await ctxStore.ensure(ref, "suspended");
        const reg = new ExecutorRegistry<LocalRuntimeSettings>({
          identityResolver: {
            resolveIdentity: async () => ({
              actorId: "actor-ag",
              agentType: "general",
              sponsor: { actorId: "actor-alice", displayName: "Alice" },
            }),
          },
          ghostStore: ghost,
          contextStore: ctxStore,
          executorServices: {
            activator: {
              activate: vi.fn(async () => {
                activateCalls += 1;
                throw new LocalRuntimeAuthenticationRequiredError(
                  "antigravity",
                );
              }),
            },
            stateFactory: async ({ ref: stateRef }) =>
              createTeamHubContextRuntimeState({
                client,
                ref: stateRef,
                configurationRevision: "1",
                providerKind: "antigravity",
                nativeProviderType: "antigravity",
              }),
          },
          features: createBuiltinAgentFeatures({
            services: { runWakes: wakes, logger: silentLogger },
          }),
          restoreRecovery: {
            isRecoverable: ({ error }) =>
              isRecoverableContextRestoreFailure({ error }),
            classifyRetryCategory: ({ error }) =>
              classifyContextRestoreRetryCategory({ error }),
            readyScopeKey: (rt) =>
              `${rt.placement.computerId}\0${rt.placement.runtimeType}`,
          },
        });
        readyHook.fire = () =>
          reg.wakeDeferredContextRestores(
            ({ runtime: rt }) =>
              rt.placement.computerId === "c2" &&
              rt.placement.runtimeType === "antigravity",
            ["c2\0antigravity"],
          );
        try {
          await reg.restore();
          // 1st wake hits 503 -> arms 1s auth_settlement_retry timer.
          failNextWorkState503 = true;
          wakes.wake(key, "queued");
          await vi.advanceTimersByTimeAsync(50);
          expect(activateCalls).toBe(1);

          // Immediate start() hits 405; attach rejection handler before advancing fake timers.
          const startRejection = reg.startContext(ref).catch((error) => error);
          if (variant === "ready_during_405") {
            await vi.advanceTimersByTimeAsync(200);
            expect(await startRejection).toBeInstanceOf(
              LocalRuntimeAuthenticationRequiredError,
            );
            await vi.advanceTimersByTimeAsync(5_000);
            // Old queued 1s task was revoked by the 0ms replacement -> 3 total (never 4)!
            expect(activateCalls).toBe(3);
            expect(failEndpointCalls).toBe(2);
          } else {
            await vi.advanceTimersByTimeAsync(1_200);
            expect(await startRejection).toBeInstanceOf(
              LocalRuntimeAuthenticationRequiredError,
            );
            await vi.advanceTimersByTimeAsync(5_000);
            // Expired 1s task queued behind start saw revoked token after pause -> 2 total (never 3)!
            expect(activateCalls).toBe(2);
            expect(failEndpointCalls).toBe(1);
          }
        } finally {
          wakes.close();
          await reg.close().catch(() => undefined);
        }
      }

      // P2-2: After 503 exhaustion (4 activations), scanNow() starts a 25ms delayed successful
      // probe; unique matching ready fires during that 25ms await, removing the paused entry
      // and scheduling recovery -> stale probe MUST exit no-op -> 4 -> 5 (1 call to 405, never 6 / 2)!
      {
        const th = createInMemoryTeamHubRuntimeState();
        putLocalAgent(th, "agent-ag", "antigravity", "ag-pro");
        const ref = metaRef("agent-ag", "room-r6-p22");
        const key = encodeExecutionContextRef(ref);
        await th.client.ensureContext({
          ref: { kind: "meta", agent_id: "agent-ag", room_id: "room-r6-p22" },
          target_residency: "suspended",
        });
        let workState503 = false;
        let delayProbeAndFireReady = false;
        let activateCalls = 0;
        let fail405Calls = 0;
        const readyHook = { fire: () => -1 };
        const client = new Proxy(th.client, {
          get(target, prop) {
            if (prop === "getWorkState") {
              return async () => {
                if (workState503) {
                  throw new TeamHubRuntimeStateError(
                    503,
                    "Service Unavailable",
                    "SERVICE_UNAVAILABLE",
                    true,
                  );
                }
                if (delayProbeAndFireReady) {
                  delayProbeAndFireReady = false;
                  expect(readyHook.fire()).toBe(1);
                  await new Promise<void>((resolve) => setTimeout(resolve, 25));
                }
                return {
                  has_pending_work: true,
                  has_queued_runs: true,
                  message_steers: [],
                  max_input_sequence: "1",
                  waiting_input_ids: ["msg-a"],
                };
              };
            }
            if (prop === "failUnavailableWaiting") {
              return async () => {
                fail405Calls += 1;
                throw new TeamHubRuntimeStateError(
                  405,
                  "method not allowed",
                  "METHOD_NOT_ALLOWED",
                  false,
                );
              };
            }
            return Reflect.get(target, prop, target);
          },
        });
        const wakes = new RunWakeDispatcher({
          claimContext: async () => undefined,
          listWaitingContexts: async () => [key],
        });
        const ghost = createInMemoryGhostStore<LocalRuntimeSettings>();
        await ghost.insert({
          agentId: "agent-ag",
          tenantId: "tenant-acme",
          revision: "1",
          agent: { name: "AG Agent", instructions: "Help" },
          runtime: c2Ag,
        });
        await ghost.setActorId("agent-ag", "actor-ag");
        const ctxStore = createInMemoryExecutionContextStore();
        await ctxStore.ensure(ref, "suspended");
        const reg = new ExecutorRegistry<LocalRuntimeSettings>({
          identityResolver: {
            resolveIdentity: async () => ({
              actorId: "actor-ag",
              agentType: "general",
              sponsor: { actorId: "actor-alice", displayName: "Alice" },
            }),
          },
          ghostStore: ghost,
          contextStore: ctxStore,
          executorServices: {
            activator: {
              activate: vi.fn(async () => {
                activateCalls += 1;
                throw new LocalRuntimeAuthenticationRequiredError(
                  "antigravity",
                );
              }),
            },
            stateFactory: async ({ ref: stateRef }) =>
              createTeamHubContextRuntimeState({
                client,
                ref: stateRef,
                configurationRevision: "1",
                providerKind: "antigravity",
                nativeProviderType: "antigravity",
              }),
          },
          features: createBuiltinAgentFeatures({
            services: { runWakes: wakes, logger: silentLogger },
          }),
          restoreRecovery: {
            isRecoverable: ({ error }) =>
              isRecoverableContextRestoreFailure({ error }),
            classifyRetryCategory: ({ error }) =>
              classifyContextRestoreRetryCategory({ error }),
            readyScopeKey: (rt) =>
              `${rt.placement.computerId}\0${rt.placement.runtimeType}`,
          },
        });
        readyHook.fire = () =>
          reg.wakeDeferredContextRestores(
            ({ runtime: rt }) =>
              rt.placement.computerId === "c2" &&
              rt.placement.runtimeType === "antigravity",
            ["c2\0antigravity"],
          );
        try {
          await reg.restore();
          // Exhaust 503 retries across 4 activations (1 + 1s + 2s + 4s).
          workState503 = true;
          wakes.wake(key, "queued");
          await vi.advanceTimersByTimeAsync(50);
          await vi.advanceTimersByTimeAsync(1_050);
          await vi.advanceTimersByTimeAsync(2_050);
          await vi.advanceTimersByTimeAsync(4_050);
          expect(activateCalls).toBe(4);
          expect(fail405Calls).toBe(0);

          // Service recovers; scanNow() probe awaits 25ms while matching ready takes over pause.
          workState503 = false;
          delayProbeAndFireReady = true;
          const scanPromise = wakes.scanNow();
          await vi.advanceTimersByTimeAsync(200);
          await scanPromise;
          // Stale scan probe MUST exit no-op; only ready-woken recovery runs (4->5, 1x 405)!
          expect(activateCalls).toBe(5);
          expect(fail405Calls).toBe(1);
        } finally {
          wakes.close();
          await reg.close().catch(() => undefined);
        }
      }

      // P2-3: Post-exhaustion unique ready from retryBoundaryProbeOnly pause under continued
      // 503 MUST stay single-shot (4->5, immediately re-parking in retryBoundaryProbeOnly
      // without burning another 4 attempts across 7s or 3x scanNow), and still reset + settle
      // once 503 clears!
      {
        const th = createInMemoryTeamHubRuntimeState();
        putLocalAgent(th, "agent-ag", "antigravity", "ag-pro");
        const ref = metaRef("agent-ag", "room-r6-p23");
        const key = encodeExecutionContextRef(ref);
        await th.client.ensureContext({
          ref: { kind: "meta", agent_id: "agent-ag", room_id: "room-r6-p23" },
          target_residency: "suspended",
        });
        let serverWaitingIds: string[] = ["msg-a"];
        let workState503 = false;
        let activateCalls = 0;
        const settledAllowlists: Array<readonly string[] | undefined> = [];
        const client = new Proxy(th.client, {
          get(target, prop) {
            if (prop === "getWorkState") {
              return async () => {
                if (workState503) {
                  throw new TeamHubRuntimeStateError(
                    503,
                    "Service Unavailable",
                    "SERVICE_UNAVAILABLE",
                    true,
                  );
                }
                return {
                  has_pending_work: serverWaitingIds.length > 0,
                  has_queued_runs: serverWaitingIds.length > 0,
                  message_steers: [],
                  max_input_sequence: "1",
                  waiting_input_ids: [...serverWaitingIds],
                };
              };
            }
            if (prop === "failUnavailableWaiting") {
              return async (body: {
                readonly allowed_input_ids?: readonly string[];
              }) => {
                settledAllowlists.push(body.allowed_input_ids);
                const allowed = new Set(body.allowed_input_ids ?? []);
                serverWaitingIds = serverWaitingIds.filter(
                  (id) => !allowed.has(id),
                );
                return {
                  skipped_running: false,
                  failed_run_ids: ["run-a"],
                  settled_steer_count: 0,
                  remaining_waiting_count: serverWaitingIds.length,
                  suspended: false,
                };
              };
            }
            return Reflect.get(target, prop, target);
          },
        });
        const wakes = new RunWakeDispatcher({
          claimContext: async () => undefined,
          listWaitingContexts: async () =>
            serverWaitingIds.length > 0 ? [key] : [],
        });
        const ghost = createInMemoryGhostStore<LocalRuntimeSettings>();
        await ghost.insert({
          agentId: "agent-ag",
          tenantId: "tenant-acme",
          revision: "1",
          agent: { name: "AG Agent", instructions: "Help" },
          runtime: c2Ag,
        });
        await ghost.setActorId("agent-ag", "actor-ag");
        const ctxStore = createInMemoryExecutionContextStore();
        await ctxStore.ensure(ref, "suspended");
        const reg = new ExecutorRegistry<LocalRuntimeSettings>({
          identityResolver: {
            resolveIdentity: async () => ({
              actorId: "actor-ag",
              agentType: "general",
              sponsor: { actorId: "actor-alice", displayName: "Alice" },
            }),
          },
          ghostStore: ghost,
          contextStore: ctxStore,
          executorServices: {
            activator: {
              activate: vi.fn(async () => {
                activateCalls += 1;
                throw new LocalRuntimeAuthenticationRequiredError(
                  "antigravity",
                );
              }),
            },
            stateFactory: async ({ ref: stateRef }) =>
              createTeamHubContextRuntimeState({
                client,
                ref: stateRef,
                configurationRevision: "1",
                providerKind: "antigravity",
                nativeProviderType: "antigravity",
              }),
          },
          features: createBuiltinAgentFeatures({
            services: { runWakes: wakes, logger: silentLogger },
          }),
          restoreRecovery: {
            isRecoverable: ({ error }) =>
              isRecoverableContextRestoreFailure({ error }),
            classifyRetryCategory: ({ error }) =>
              classifyContextRestoreRetryCategory({ error }),
            readyScopeKey: (rt) =>
              `${rt.placement.computerId}\0${rt.placement.runtimeType}`,
          },
        });
        try {
          await reg.restore();
          // Exhaust 503 retries across 4 activations (1 + 1s + 2s + 4s).
          workState503 = true;
          wakes.wake(key, "queued");
          await vi.advanceTimersByTimeAsync(50);
          await vi.advanceTimersByTimeAsync(1_050);
          await vi.advanceTimersByTimeAsync(2_050);
          await vi.advanceTimersByTimeAsync(4_050);
          expect(activateCalls).toBe(4);

          // Single post-exhaustion ready under continued 503 grants ONLY ONE attempt (4->5).
          expect(
            reg.wakeDeferredContextRestores(
              ({ runtime: rt }) =>
                rt.placement.computerId === "c2" &&
                rt.placement.runtimeType === "antigravity",
              ["c2\0antigravity"],
            ),
          ).toBe(1);
          await vi.advanceTimersByTimeAsync(50);
          expect(activateCalls).toBe(5);

          // Neither 10s of timer advancement nor 3x scanNow() may burn another 3 attempts!
          await vi.advanceTimersByTimeAsync(10_000);
          for (let i = 0; i < 3; i += 1) {
            await wakes.scanNow();
            await vi.advanceTimersByTimeAsync(100);
          }
          expect(activateCalls).toBe(5);

          // Once 503 clears, next scanNow() probes successfully, resets budget, and settles ["msg-a"]!
          workState503 = false;
          await wakes.scanNow();
          await vi.advanceTimersByTimeAsync(100);
          await waitUntil(() => serverWaitingIds.length === 0);
          expect(activateCalls).toBe(6);
          expect(settledAllowlists).toEqual([["msg-a"]]);
        } finally {
          wakes.close();
          await reg.close().catch(() => undefined);
        }
      }
    } finally {
      vi.useRealTimers();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("Round 7 regressions: P2-1 retry token stays valid across pre-activation awaits in #retryRestore against concurrent trusted B 405 pause/ready, P2-2 singleShotReadFailed clears when ready wake transitions to admission backoff", async () => {
    vi.useFakeTimers({
      ...FAKE_TIMER_OPTIONS,
      toFake: [...FAKE_TIMER_OPTIONS.toFake],
    });
    const root = await mkdtemp(path.join(os.tmpdir(), "linger-1999-r7-"));
    const c2Ag: LocalRuntimeSettings = {
      type: "local",
      model: "ag-pro",
      placement: {
        type: "local",
        computerId: "c2",
        tenantId: "tenant-acme",
        ownerActorId: "actor-alice",
        runtimeType: "antigravity",
        workspaceGrantId: "grant-owner",
        assignmentRevision: 1,
      },
    };
    const admissionError = new LocalRuntimeAdmissionUnavailableError(
      'Local Computer runtime "antigravity" is unavailable (status: error, RUNTIME_DIAGNOSTIC_FAILED)',
      {
        diagnosticStatus: "error",
        diagnosticCode: "RUNTIME_DIAGNOSTIC_FAILED",
      },
    );
    const silentLogger = {
      log: () => undefined,
      child() {
        return this;
      },
    };
    const textMessage = (messageId: string, text: string) => ({
      messageId,
      rawMessage: text,
      segments: [{ type: "text" as const, content: text }] as const,
    });

    try {
      // P2-1 (both paths):
      // queued hits 503 -> 1s retry; at 900ms concurrent trusted B runs (bypassing runContext)
      // and hits 405 taking 180ms (t=1080ms), while 1s retry fires at t=1000ms and awaits
      // getContext taking 190ms (t=1190ms).
      // (a) no ready: 405 pauses at t=1080ms -> revokes 1s retry token -> t=1190ms getContext
      //     return exits no-op -> total 2 activations, 1x 405 (never 3 / 2)!
      // (b) ready inside first 405 + follow-up settlement succeeds: 405 arms 0ms replacement
      //     at t=1080ms -> revokes 1s retry token -> t=1190ms getContext exits no-op ->
      //     0ms replacement runs alone and settles -> total 3 activations (never 4)!
      for (const variant of ["no_ready_pause", "ready_then_settle"] as const) {
        const th = createInMemoryTeamHubRuntimeState();
        putLocalAgent(th, "agent-ag", "antigravity", "ag-pro");
        const roomId = `room-r7-p21-${variant}`;
        const ref = metaRef("agent-ag", roomId);
        const key = encodeExecutionContextRef(ref);
        await th.client.ensureContext({
          ref: { kind: "meta", agent_id: "agent-ag", room_id: roomId },
          target_residency: "suspended",
        });
        let serverWaitingIds: string[] = ["msg-a"];
        let serverMaxSeq = "1";
        let failNextWorkState503 = false;
        let delayNextRetryGetContext = false;
        let activateCalls = 0;
        let failEndpointCalls = 0;
        const readyHook = { fire: () => -1 };
        const client = new Proxy(th.client, {
          get(target, prop) {
            if (prop === "getWorkState") {
              return async () => {
                if (failNextWorkState503) {
                  failNextWorkState503 = false;
                  throw new TeamHubRuntimeStateError(
                    503,
                    "Service Unavailable",
                    "SERVICE_UNAVAILABLE",
                    true,
                  );
                }
                return {
                  has_pending_work: serverWaitingIds.length > 0,
                  has_queued_runs: serverWaitingIds.length > 0,
                  message_steers: [],
                  max_input_sequence: serverMaxSeq,
                  waiting_input_ids: [...serverWaitingIds],
                };
              };
            }
            if (prop === "submitTrustedTurn") {
              return async (body: {
                readonly inputs: readonly { readonly input_id: string }[];
              }) => {
                for (const input of body.inputs) {
                  if (!serverWaitingIds.includes(input.input_id)) {
                    serverWaitingIds.push(input.input_id);
                  }
                }
                serverMaxSeq = String(Number(serverMaxSeq) + 1);
                return {
                  run_id: `run-${serverMaxSeq}`,
                  created: true,
                  context: {
                    context_key: key,
                    target_residency: "active" as const,
                    state_revision: serverMaxSeq,
                    next_input_sequence: serverMaxSeq,
                  },
                };
              };
            }
            if (prop === "failUnavailableWaiting") {
              return async (body: {
                readonly allowed_input_ids?: readonly string[];
              }) => {
                failEndpointCalls += 1;
                if (failEndpointCalls === 1) {
                  await new Promise<void>((resolve) =>
                    setTimeout(resolve, 180),
                  );
                  if (variant === "ready_then_settle") {
                    readyHook.fire();
                  }
                  throw new TeamHubRuntimeStateError(
                    405,
                    "method not allowed",
                    "METHOD_NOT_ALLOWED",
                    false,
                  );
                }
                if (variant === "ready_then_settle") {
                  const allowed = new Set(body.allowed_input_ids ?? []);
                  serverWaitingIds = serverWaitingIds.filter(
                    (id) => !allowed.has(id),
                  );
                  return {
                    skipped_running: false,
                    failed_run_ids: ["run-ab"],
                    settled_steer_count: 0,
                    remaining_waiting_count: serverWaitingIds.length,
                    suspended: false,
                  };
                }
                throw new TeamHubRuntimeStateError(
                  405,
                  "method not allowed",
                  "METHOD_NOT_ALLOWED",
                  false,
                );
              };
            }
            return Reflect.get(target, prop, target);
          },
        });
        const wakes = new RunWakeDispatcher({
          claimContext: async () => undefined,
          listWaitingContexts: async () =>
            serverWaitingIds.length > 0 ? [key] : [],
        });
        const ghost = createInMemoryGhostStore<LocalRuntimeSettings>();
        await ghost.insert({
          agentId: "agent-ag",
          tenantId: "tenant-acme",
          revision: "1",
          agent: { name: "AG Agent", instructions: "Help" },
          runtime: c2Ag,
        });
        await ghost.setActorId("agent-ag", "actor-ag");
        const baseStore = createInMemoryExecutionContextStore();
        await baseStore.ensure(ref, "suspended");
        const ctxStore: ExecutionContextStore = new Proxy(baseStore, {
          get(target, prop) {
            if (prop === "get") {
              return async (targetRef: ExecutionContextRef) => {
                if (delayNextRetryGetContext) {
                  delayNextRetryGetContext = false;
                  await new Promise<void>((resolve) =>
                    setTimeout(resolve, 190),
                  );
                }
                return target.get(targetRef);
              };
            }
            const value = Reflect.get(target, prop, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
        const reg = new ExecutorRegistry<LocalRuntimeSettings>({
          identityResolver: {
            resolveIdentity: async () => ({
              actorId: "actor-ag",
              agentType: "general",
              sponsor: { actorId: "actor-alice", displayName: "Alice" },
            }),
          },
          ghostStore: ghost,
          contextStore: ctxStore,
          executorServices: {
            activator: {
              activate: vi.fn(async () => {
                activateCalls += 1;
                throw new LocalRuntimeAuthenticationRequiredError(
                  "antigravity",
                );
              }),
            },
            stateFactory: async ({ ref: stateRef }) =>
              createTeamHubContextRuntimeState({
                client,
                ref: stateRef,
                configurationRevision: "1",
                providerKind: "antigravity",
                nativeProviderType: "antigravity",
              }),
          },
          features: createBuiltinAgentFeatures({
            services: { runWakes: wakes, logger: silentLogger },
          }),
          restoreRecovery: {
            isRecoverable: ({ error }) =>
              isRecoverableContextRestoreFailure({ error }),
            classifyRetryCategory: ({ error }) =>
              classifyContextRestoreRetryCategory({ error }),
            readyScopeKey: (rt) =>
              `${rt.placement.computerId}\0${rt.placement.runtimeType}`,
          },
        });
        readyHook.fire = () =>
          reg.wakeDeferredContextRestores(
            ({ runtime: rt }) =>
              rt.placement.computerId === "c2" &&
              rt.placement.runtimeType === "antigravity",
            ["c2\0antigravity"],
          );
        try {
          await reg.restore();
          // t=0: 1st wake hits 503 -> arms 1s auth_settlement_retry timer.
          failNextWorkState503 = true;
          wakes.wake(key, "queued");
          await vi.advanceTimersByTimeAsync(900);
          expect(activateCalls).toBe(1);

          // t=900: concurrent trusted B enters activation & 180ms 405 RPC (finishes t=1080).
          const trustedB = reg
            .submitTrustedTurn({
              target: ref,
              messages: [textMessage("msg-b", "concurrent B")],
            })
            .catch((error) => error);
          await vi.advanceTimersByTimeAsync(50);
          expect(activateCalls).toBe(2);

          // Next getContext (the 1s retry firing at t=1000) will take 190ms (finishing t=1190,
          // AFTER trusted B's 405 pause/replacement already committed at t=1080!).
          delayNextRetryGetContext = true;
          await vi.advanceTimersByTimeAsync(500);
          expect(await trustedB).toBeInstanceOf(
            LocalRuntimeAuthenticationRequiredError,
          );
          await vi.advanceTimersByTimeAsync(5_000);

          if (variant === "no_ready_pause") {
            expect(activateCalls).toBe(2);
            expect(failEndpointCalls).toBe(1);
          } else {
            await waitUntil(() => serverWaitingIds.length === 0);
            expect(activateCalls).toBe(3);
            expect(failEndpointCalls).toBe(2);
          }
        } finally {
          wakes.close();
          await reg.close().catch(() => undefined);
        }
      }

      // P2-2: After 503 exhaustion (4 activations), ready wake runs Activation #5 which
      // reads work-state [A] cleanly but hits admission unavailable -> 30s backoff.
      // 30s later Activation #6 hits a fresh 1st 503 + auth failure -> MUST NOT inherit
      // exhausted MAX count; schedules normal 1s retry and Activation #7 settles ["msg-a"]!
      {
        const th = createInMemoryTeamHubRuntimeState();
        putLocalAgent(th, "agent-ag", "antigravity", "ag-pro");
        const ref = metaRef("agent-ag", "room-r7-p22");
        const key = encodeExecutionContextRef(ref);
        await th.client.ensureContext({
          ref: { kind: "meta", agent_id: "agent-ag", room_id: "room-r7-p22" },
          target_residency: "suspended",
        });
        let serverWaitingIds: string[] = ["msg-a"];
        let workState503 = false;
        let failNextWorkState503Once = false;
        let activateCalls = 0;
        const settledAllowlists: Array<readonly string[] | undefined> = [];
        const client = new Proxy(th.client, {
          get(target, prop) {
            if (prop === "getWorkState") {
              return async () => {
                if (workState503 || failNextWorkState503Once) {
                  failNextWorkState503Once = false;
                  throw new TeamHubRuntimeStateError(
                    503,
                    "Service Unavailable",
                    "SERVICE_UNAVAILABLE",
                    true,
                  );
                }
                return {
                  has_pending_work: serverWaitingIds.length > 0,
                  has_queued_runs: serverWaitingIds.length > 0,
                  message_steers: [],
                  max_input_sequence: "1",
                  waiting_input_ids: [...serverWaitingIds],
                };
              };
            }
            if (prop === "failUnavailableWaiting") {
              return async (body: {
                readonly allowed_input_ids?: readonly string[];
              }) => {
                settledAllowlists.push(body.allowed_input_ids);
                const allowed = new Set(body.allowed_input_ids ?? []);
                serverWaitingIds = serverWaitingIds.filter(
                  (id) => !allowed.has(id),
                );
                return {
                  skipped_running: false,
                  failed_run_ids: ["run-a"],
                  settled_steer_count: 0,
                  remaining_waiting_count: serverWaitingIds.length,
                  suspended: false,
                };
              };
            }
            return Reflect.get(target, prop, target);
          },
        });
        const wakes = new RunWakeDispatcher({
          claimContext: async () => undefined,
          listWaitingContexts: async () =>
            serverWaitingIds.length > 0 ? [key] : [],
        });
        const ghost = createInMemoryGhostStore<LocalRuntimeSettings>();
        await ghost.insert({
          agentId: "agent-ag",
          tenantId: "tenant-acme",
          revision: "1",
          agent: { name: "AG Agent", instructions: "Help" },
          runtime: c2Ag,
        });
        await ghost.setActorId("agent-ag", "actor-ag");
        const ctxStore = createInMemoryExecutionContextStore();
        await ctxStore.ensure(ref, "suspended");
        const reg = new ExecutorRegistry<LocalRuntimeSettings>({
          identityResolver: {
            resolveIdentity: async () => ({
              actorId: "actor-ag",
              agentType: "general",
              sponsor: { actorId: "actor-alice", displayName: "Alice" },
            }),
          },
          ghostStore: ghost,
          contextStore: ctxStore,
          executorServices: {
            activator: {
              activate: vi.fn(async () => {
                activateCalls += 1;
                if (activateCalls === 5) throw admissionError;
                throw new LocalRuntimeAuthenticationRequiredError(
                  "antigravity",
                );
              }),
            },
            stateFactory: async ({ ref: stateRef }) =>
              createTeamHubContextRuntimeState({
                client,
                ref: stateRef,
                configurationRevision: "1",
                providerKind: "antigravity",
                nativeProviderType: "antigravity",
              }),
          },
          features: createBuiltinAgentFeatures({
            services: { runWakes: wakes, logger: silentLogger },
          }),
          restoreRecovery: {
            isRecoverable: ({ error }) =>
              isRecoverableContextRestoreFailure({ error }),
            classifyRetryCategory: ({ error }) =>
              classifyContextRestoreRetryCategory({ error }),
            maxRetryAttempts: () => 5,
            retryDelayMs: () => 30_000,
            readyScopeKey: (rt) =>
              `${rt.placement.computerId}\0${rt.placement.runtimeType}`,
          },
        });
        try {
          await reg.restore();
          // Exhaust 503 retries across 4 activations (1 + 1s + 2s + 4s).
          workState503 = true;
          wakes.wake(key, "queued");
          await vi.advanceTimersByTimeAsync(50);
          await vi.advanceTimersByTimeAsync(1_050);
          await vi.advanceTimersByTimeAsync(2_050);
          await vi.advanceTimersByTimeAsync(4_050);
          expect(activateCalls).toBe(4);

          // Service recovers for Activation #5 (woken via ready), which reads [A] OK
          // but hits admission unavailable -> schedules 30s backoff!
          workState503 = false;
          expect(
            reg.wakeDeferredContextRestores(
              ({ runtime: rt }) =>
                rt.placement.computerId === "c2" &&
                rt.placement.runtimeType === "antigravity",
              ["c2\0antigravity"],
            ),
          ).toBe(1);
          await vi.advanceTimersByTimeAsync(50);
          expect(activateCalls).toBe(5);

          // 30s later Activation #6 hits a fresh 1st 503 + auth failure -> must get a
          // fresh 1s retry budget (NOT re-park immediately) and settle on Activation #7!
          failNextWorkState503Once = true;
          await vi.advanceTimersByTimeAsync(30_050);
          expect(activateCalls).toBe(6);
          expect(settledAllowlists).toEqual([]);

          // 1s later Activation #7 runs automatically without scan and settles ["msg-a"]!
          await vi.advanceTimersByTimeAsync(1_100);
          await waitUntil(() => serverWaitingIds.length === 0);
          expect(activateCalls).toBe(7);
          expect(settledAllowlists).toEqual([["msg-a"]]);
        } finally {
          wakes.close();
          await reg.close().catch(() => undefined);
        }
      }
    } finally {
      vi.useRealTimers();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("Round 8 regressions: P2-1 queued scanNow/wake preserves 0ms singleShotReadFailed timer from 4th-activation ready, P2-2 pre-activation getContext 503 preserves singleShotReadFailed and ordinary 503 budget", async () => {
    vi.useFakeTimers({
      ...FAKE_TIMER_OPTIONS,
      toFake: [...FAKE_TIMER_OPTIONS.toFake],
    });
    const root = await mkdtemp(path.join(os.tmpdir(), "linger-1999-r8-"));
    const c2Ag: LocalRuntimeSettings = {
      type: "local",
      model: "ag-pro",
      placement: {
        type: "local",
        computerId: "c2",
        tenantId: "tenant-acme",
        ownerActorId: "actor-alice",
        runtimeType: "antigravity",
        workspaceGrantId: "grant-owner",
        assignmentRevision: 1,
      },
    };
    const silentLogger = {
      log: () => undefined,
      child() {
        return this;
      },
    };

    try {
      // P2-1 (both scanNow and queued wake): under continuous work-state 503 + auth failure,
      // 4th activation fires unique matching ready and queues scanNow/queued before returning.
      // The queued wake MUST NOT cancel the 0ms singleShotReadFailed timer -> stays strictly
      // at 5 activations (never 8), and settles on the next scan once work-state recovers!
      for (const trigger of ["scan", "queued"] as const) {
        const th = createInMemoryTeamHubRuntimeState();
        putLocalAgent(th, "agent-ag", "antigravity", "ag-pro");
        const roomId = `room-r8-p21-${trigger}`;
        const ref = metaRef("agent-ag", roomId);
        const key = encodeExecutionContextRef(ref);
        await th.client.ensureContext({
          ref: { kind: "meta", agent_id: "agent-ag", room_id: roomId },
          target_residency: "suspended",
        });
        let serverWaitingIds: string[] = ["msg-a"];
        let workState503 = false;
        let activateCalls = 0;
        const settledAllowlists: Array<readonly string[] | undefined> = [];
        const readyHook = { fire: () => -1 };
        const wakes = new RunWakeDispatcher({
          claimContext: async () => undefined,
          listWaitingContexts: async () =>
            serverWaitingIds.length > 0 ? [key] : [],
        });
        const client = new Proxy(th.client, {
          get(target, prop) {
            if (prop === "getWorkState") {
              return async () => {
                if (workState503) {
                  throw new TeamHubRuntimeStateError(
                    503,
                    "Service Unavailable",
                    "SERVICE_UNAVAILABLE",
                    true,
                  );
                }
                return {
                  has_pending_work: serverWaitingIds.length > 0,
                  has_queued_runs: serverWaitingIds.length > 0,
                  message_steers: [],
                  max_input_sequence: "1",
                  waiting_input_ids: [...serverWaitingIds],
                };
              };
            }
            if (prop === "failUnavailableWaiting") {
              return async (body: {
                readonly allowed_input_ids?: readonly string[];
              }) => {
                settledAllowlists.push(body.allowed_input_ids);
                const allowed = new Set(body.allowed_input_ids ?? []);
                serverWaitingIds = serverWaitingIds.filter(
                  (id) => !allowed.has(id),
                );
                return {
                  skipped_running: false,
                  failed_run_ids: ["run-a"],
                  settled_steer_count: 0,
                  remaining_waiting_count: serverWaitingIds.length,
                  suspended: false,
                };
              };
            }
            return Reflect.get(target, prop, target);
          },
        });
        const ghost = createInMemoryGhostStore<LocalRuntimeSettings>();
        await ghost.insert({
          agentId: "agent-ag",
          tenantId: "tenant-acme",
          revision: "1",
          agent: { name: "AG Agent", instructions: "Help" },
          runtime: c2Ag,
        });
        await ghost.setActorId("agent-ag", "actor-ag");
        const ctxStore = createInMemoryExecutionContextStore();
        await ctxStore.ensure(ref, "suspended");
        let queuedDuring4th: Promise<void> | undefined;
        const reg = new ExecutorRegistry<LocalRuntimeSettings>({
          identityResolver: {
            resolveIdentity: async () => ({
              actorId: "actor-ag",
              agentType: "general",
              sponsor: { actorId: "actor-alice", displayName: "Alice" },
            }),
          },
          ghostStore: ghost,
          contextStore: ctxStore,
          executorServices: {
            activator: {
              activate: vi.fn(async () => {
                activateCalls += 1;
                if (activateCalls === 4) {
                  readyHook.fire();
                  // Queue scanNow or live wake BEFORE 4th activation exits runContext!
                  if (trigger === "scan") {
                    queuedDuring4th = wakes.scanNow().then(() => undefined);
                  } else {
                    wakes.wake(key, "queued");
                  }
                }
                throw new LocalRuntimeAuthenticationRequiredError(
                  "antigravity",
                );
              }),
            },
            stateFactory: async ({ ref: stateRef }) =>
              createTeamHubContextRuntimeState({
                client,
                ref: stateRef,
                configurationRevision: "1",
                providerKind: "antigravity",
                nativeProviderType: "antigravity",
              }),
          },
          features: createBuiltinAgentFeatures({
            services: { runWakes: wakes, logger: silentLogger },
          }),
          restoreRecovery: {
            isRecoverable: ({ error }) =>
              isRecoverableContextRestoreFailure({ error }),
            classifyRetryCategory: ({ error }) =>
              classifyContextRestoreRetryCategory({ error }),
            readyScopeKey: (rt) =>
              `${rt.placement.computerId}\0${rt.placement.runtimeType}`,
          },
        });
        readyHook.fire = () =>
          reg.wakeDeferredContextRestores(
            ({ runtime: rt }) =>
              rt.placement.computerId === "c2" &&
              rt.placement.runtimeType === "antigravity",
            ["c2\0antigravity"],
          );
        try {
          await reg.restore();
          workState503 = true;
          wakes.wake(key, "queued");
          await vi.advanceTimersByTimeAsync(50);
          await vi.advanceTimersByTimeAsync(1_050);
          await vi.advanceTimersByTimeAsync(2_050);
          await vi.advanceTimersByTimeAsync(4_050);
          await queuedDuring4th;

          // Single-shot 5th activation runs at 0ms and immediately re-parks -> stays at 5!
          await vi.advanceTimersByTimeAsync(10_000);
          expect(activateCalls).toBe(5);
          expect(settledAllowlists).toEqual([]);

          // Once work-state recovers, next scan settles ["msg-a"] cleanly!
          workState503 = false;
          await wakes.scanNow();
          await vi.advanceTimersByTimeAsync(100);
          await waitUntil(() => serverWaitingIds.length === 0);
          expect(activateCalls).toBe(6);
          expect(settledAllowlists).toEqual([["msg-a"]]);
        } finally {
          wakes.close();
          await reg.close().catch(() => undefined);
        }
      }

      // P2-2a: Post-exhaustion ready wake encounters retryable 503 in pre-activation
      // getContext then recovers -> rescheduled retry MUST preserve singleShotReadFailed
      // (stays at 5 activations across 10s, never climbs to 8, and settles on recovery scan).
      {
        const th = createInMemoryTeamHubRuntimeState();
        putLocalAgent(th, "agent-ag", "antigravity", "ag-pro");
        const ref = metaRef("agent-ag", "room-r8-p22a");
        const key = encodeExecutionContextRef(ref);
        await th.client.ensureContext({
          ref: { kind: "meta", agent_id: "agent-ag", room_id: "room-r8-p22a" },
          target_residency: "suspended",
        });
        let serverWaitingIds: string[] = ["msg-a"];
        let workState503 = false;
        let failNextGetContext503Once = false;
        let activateCalls = 0;
        const settledAllowlists: Array<readonly string[] | undefined> = [];
        const client = new Proxy(th.client, {
          get(target, prop) {
            if (prop === "getWorkState") {
              return async () => {
                if (workState503) {
                  throw new TeamHubRuntimeStateError(
                    503,
                    "Service Unavailable",
                    "SERVICE_UNAVAILABLE",
                    true,
                  );
                }
                return {
                  has_pending_work: serverWaitingIds.length > 0,
                  has_queued_runs: serverWaitingIds.length > 0,
                  message_steers: [],
                  max_input_sequence: "1",
                  waiting_input_ids: [...serverWaitingIds],
                };
              };
            }
            if (prop === "failUnavailableWaiting") {
              return async (body: {
                readonly allowed_input_ids?: readonly string[];
              }) => {
                settledAllowlists.push(body.allowed_input_ids);
                const allowed = new Set(body.allowed_input_ids ?? []);
                serverWaitingIds = serverWaitingIds.filter(
                  (id) => !allowed.has(id),
                );
                return {
                  skipped_running: false,
                  failed_run_ids: ["run-a"],
                  settled_steer_count: 0,
                  remaining_waiting_count: serverWaitingIds.length,
                  suspended: false,
                };
              };
            }
            return Reflect.get(target, prop, target);
          },
        });
        const wakes = new RunWakeDispatcher({
          claimContext: async () => undefined,
          listWaitingContexts: async () =>
            serverWaitingIds.length > 0 ? [key] : [],
        });
        const ghost = createInMemoryGhostStore<LocalRuntimeSettings>();
        await ghost.insert({
          agentId: "agent-ag",
          tenantId: "tenant-acme",
          revision: "1",
          agent: { name: "AG Agent", instructions: "Help" },
          runtime: c2Ag,
        });
        await ghost.setActorId("agent-ag", "actor-ag");
        const baseStore = createInMemoryExecutionContextStore();
        await baseStore.ensure(ref, "suspended");
        const ctxStore: ExecutionContextStore = new Proxy(baseStore, {
          get(target, prop) {
            if (prop === "get") {
              return async (targetRef: ExecutionContextRef) => {
                if (failNextGetContext503Once) {
                  failNextGetContext503Once = false;
                  throw new TeamHubRuntimeStateError(
                    503,
                    "Service Unavailable",
                    "SERVICE_UNAVAILABLE",
                    true,
                  );
                }
                return target.get(targetRef);
              };
            }
            const value = Reflect.get(target, prop, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
        const reg = new ExecutorRegistry<LocalRuntimeSettings>({
          identityResolver: {
            resolveIdentity: async () => ({
              actorId: "actor-ag",
              agentType: "general",
              sponsor: { actorId: "actor-alice", displayName: "Alice" },
            }),
          },
          ghostStore: ghost,
          contextStore: ctxStore,
          executorServices: {
            activator: {
              activate: vi.fn(async () => {
                activateCalls += 1;
                throw new LocalRuntimeAuthenticationRequiredError(
                  "antigravity",
                );
              }),
            },
            stateFactory: async ({ ref: stateRef }) =>
              createTeamHubContextRuntimeState({
                client,
                ref: stateRef,
                configurationRevision: "1",
                providerKind: "antigravity",
                nativeProviderType: "antigravity",
              }),
          },
          features: createBuiltinAgentFeatures({
            services: { runWakes: wakes, logger: silentLogger },
          }),
          restoreRecovery: {
            isRecoverable: ({ error }) =>
              isRecoverableContextRestoreFailure({ error }),
            classifyRetryCategory: ({ error }) =>
              classifyContextRestoreRetryCategory({ error }),
            retryDelayMs: () => 500,
            readyScopeKey: (rt) =>
              `${rt.placement.computerId}\0${rt.placement.runtimeType}`,
          },
        });
        try {
          await reg.restore();
          // Exhaust 503 retries across 4 activations (1 + 1s + 2s + 4s).
          workState503 = true;
          wakes.wake(key, "queued");
          await vi.advanceTimersByTimeAsync(50);
          await vi.advanceTimersByTimeAsync(1_050);
          await vi.advanceTimersByTimeAsync(2_050);
          await vi.advanceTimersByTimeAsync(4_050);
          expect(activateCalls).toBe(4);

          // Post-exhaustion ready hits retryable getContext 503 first, then recovers 500ms later!
          failNextGetContext503Once = true;
          expect(
            reg.wakeDeferredContextRestores(
              ({ runtime: rt }) =>
                rt.placement.computerId === "c2" &&
                rt.placement.runtimeType === "antigravity",
              ["c2\0antigravity"],
            ),
          ).toBe(1);
          await vi.advanceTimersByTimeAsync(100);
          expect(activateCalls).toBe(4);
          // 500ms retry runs single-shot Activation #5 -> immediately re-parks -> stays 5 across 10s!
          await vi.advanceTimersByTimeAsync(10_000);
          expect(activateCalls).toBe(5);

          // Once work-state recovers, next scan settles ["msg-a"]!
          workState503 = false;
          await wakes.scanNow();
          await vi.advanceTimersByTimeAsync(100);
          await waitUntil(() => serverWaitingIds.length === 0);
          expect(activateCalls).toBe(6);
          expect(settledAllowlists).toEqual([["msg-a"]]);
        } finally {
          wakes.close();
          await reg.close().catch(() => undefined);
        }
      }

      // P2-2b: Alternating pre-activation getContext retryable 503s during ordinary 503
      // retries MUST NOT reset #authSettlementRetries budget (still exhausts cleanly at 4
      // activations instead of looping 9+ times across 17s!).
      {
        const th = createInMemoryTeamHubRuntimeState();
        putLocalAgent(th, "agent-ag", "antigravity", "ag-pro");
        const ref = metaRef("agent-ag", "room-r8-p22b");
        const key = encodeExecutionContextRef(ref);
        await th.client.ensureContext({
          ref: { kind: "meta", agent_id: "agent-ag", room_id: "room-r8-p22b" },
          target_residency: "suspended",
        });
        let serverWaitingIds: string[] = ["msg-a"];
        let workState503 = false;
        let getContextCalls = 0;
        let failAlternatingGetContext = false;
        let activateCalls = 0;
        const settledAllowlists: Array<readonly string[] | undefined> = [];
        const client = new Proxy(th.client, {
          get(target, prop) {
            if (prop === "getWorkState") {
              return async () => {
                if (workState503) {
                  throw new TeamHubRuntimeStateError(
                    503,
                    "Service Unavailable",
                    "SERVICE_UNAVAILABLE",
                    true,
                  );
                }
                return {
                  has_pending_work: serverWaitingIds.length > 0,
                  has_queued_runs: serverWaitingIds.length > 0,
                  message_steers: [],
                  max_input_sequence: "1",
                  waiting_input_ids: [...serverWaitingIds],
                };
              };
            }
            if (prop === "failUnavailableWaiting") {
              return async (body: {
                readonly allowed_input_ids?: readonly string[];
              }) => {
                settledAllowlists.push(body.allowed_input_ids);
                const allowed = new Set(body.allowed_input_ids ?? []);
                serverWaitingIds = serverWaitingIds.filter(
                  (id) => !allowed.has(id),
                );
                return {
                  skipped_running: false,
                  failed_run_ids: ["run-a"],
                  settled_steer_count: 0,
                  remaining_waiting_count: serverWaitingIds.length,
                  suspended: false,
                };
              };
            }
            return Reflect.get(target, prop, target);
          },
        });
        const wakes = new RunWakeDispatcher({
          claimContext: async () => undefined,
          listWaitingContexts: async () =>
            serverWaitingIds.length > 0 ? [key] : [],
        });
        const ghost = createInMemoryGhostStore<LocalRuntimeSettings>();
        await ghost.insert({
          agentId: "agent-ag",
          tenantId: "tenant-acme",
          revision: "1",
          agent: { name: "AG Agent", instructions: "Help" },
          runtime: c2Ag,
        });
        await ghost.setActorId("agent-ag", "actor-ag");
        const baseStore = createInMemoryExecutionContextStore();
        await baseStore.ensure(ref, "suspended");
        const ctxStore: ExecutionContextStore = new Proxy(baseStore, {
          get(target, prop) {
            if (prop === "get") {
              return async (targetRef: ExecutionContextRef) => {
                getContextCalls += 1;
                // Fail every odd retry getContext after the initial wake's resolveCurrentPersistedRecord.
                if (failAlternatingGetContext && getContextCalls % 2 === 0) {
                  throw new TeamHubRuntimeStateError(
                    503,
                    "Service Unavailable",
                    "SERVICE_UNAVAILABLE",
                    true,
                  );
                }
                return target.get(targetRef);
              };
            }
            const value = Reflect.get(target, prop, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
        const reg = new ExecutorRegistry<LocalRuntimeSettings>({
          identityResolver: {
            resolveIdentity: async () => ({
              actorId: "actor-ag",
              agentType: "general",
              sponsor: { actorId: "actor-alice", displayName: "Alice" },
            }),
          },
          ghostStore: ghost,
          contextStore: ctxStore,
          executorServices: {
            activator: {
              activate: vi.fn(async () => {
                activateCalls += 1;
                throw new LocalRuntimeAuthenticationRequiredError(
                  "antigravity",
                );
              }),
            },
            stateFactory: async ({ ref: stateRef }) =>
              createTeamHubContextRuntimeState({
                client,
                ref: stateRef,
                configurationRevision: "1",
                providerKind: "antigravity",
                nativeProviderType: "antigravity",
              }),
          },
          features: createBuiltinAgentFeatures({
            services: { runWakes: wakes, logger: silentLogger },
          }),
          restoreRecovery: {
            isRecoverable: ({ error }) =>
              isRecoverableContextRestoreFailure({ error }),
            classifyRetryCategory: ({ error }) =>
              classifyContextRestoreRetryCategory({ error }),
            retryDelayMs: () => 500,
            readyScopeKey: (rt) =>
              `${rt.placement.computerId}\0${rt.placement.runtimeType}`,
          },
        });
        try {
          await reg.restore();
          workState503 = true;
          wakes.wake(key, "queued");
          await vi.advanceTimersByTimeAsync(50);
          expect(activateCalls).toBe(1);

          // Enable alternating pre-activation getContext 503s across retries and advance 25s.
          failAlternatingGetContext = true;
          await vi.advanceTimersByTimeAsync(25_000);
          // Ordinary 503 budget MUST still exhaust strictly at 4 activations (never 9+)!
          expect(activateCalls).toBe(4);
          expect(getContextCalls).toBeGreaterThanOrEqual(6);

          // Once services recover, next scan settles ["msg-a"]!
          failAlternatingGetContext = false;
          workState503 = false;
          await wakes.scanNow();
          await vi.advanceTimersByTimeAsync(100);
          await waitUntil(() => serverWaitingIds.length === 0);
          expect(activateCalls).toBe(5);
          expect(settledAllowlists).toEqual([["msg-a"]]);
        } finally {
          wakes.close();
          await reg.close().catch(() => undefined);
        }
      }
    } finally {
      vi.useRealTimers();
      await rm(root, { recursive: true, force: true });
    }
  });
});
