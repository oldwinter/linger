import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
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
import { createContextViewSessions } from "../../../src/agent/executor/activation.js";
import { ContextExecutor } from "../../../src/agent/executor/context-executor.js";
import {
  encodeExecutionContextRef,
  type ExecutionContextRef,
} from "../../../src/agent/executor/context-ref.js";
import { ExecutorRegistry } from "../../../src/agent/executor/registry.js";
import { createAgentContextHost } from "../../../src/agent/executor/workspace.js";
import type { LocalRuntimeSettings } from "../../../src/agent/runtime-settings.js";
import {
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

  const syncWorkState = (ref: ExecutionContextRef): void => {
    const key = encodeExecutionContextRef(ref);
    const items = waitingByKey.get(key) ?? [];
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
      list.push({ id, kind, createdAtMs });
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

      // Rolling-upgrade 405 from older TeamHub degrades quietly without throwing.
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
      expect(
        stub.failUnavailableCalls.some((call) => call.contextKey === agKey),
      ).toBe(true);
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
    // with monotonic minWaitMs (protecting post-reauth fresh input).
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
      { failUnavailableWaiting: authFailWaiting },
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
          suspendIfEmpty: false,
          failure: expect.objectContaining({
            code: "authentication_required",
            runtime_type: "antigravity",
          }),
        }),
      );
    } finally {
      await authExecutor.stop().catch(() => undefined);
      vi.useRealTimers();
      await rm(root, { recursive: true, force: true });
    }
  });
});
