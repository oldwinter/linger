import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createBuiltinAgentFeatures } from "../../../src/agent/agent-features/builtin.js";
import {
  ContextRuntimeCleanupError,
  createContextRuntimeActivator,
  createContextViewSessions,
  type ContextRuntimeActivationRequest,
  type ContextRuntimeActivator,
  type ContextRuntimeBackendActivation,
} from "../../../src/agent/executor/activation.js";
import { createTeamHubContextRuntimeState } from "../../../src/agent/executor/context-runtime-state.js";
import { encodeExecutionContextRef } from "../../../src/agent/executor/context-ref.js";
import type {
  AgentProvider,
  AgentRun,
  RuntimeSession,
} from "../../../src/agent/executor/provider.js";
import type { TeamHubRuntimeStateClient } from "../../../src/agent/executor/teamhub-runtime-state-client.js";
import type { AgentLogger } from "../../../src/agent/observability/agent-log.js";
import { AgentRunnerDesiredStateError } from "../../../src/agent/runner-gateway/agent-runner-desired-state.js";
import { LocalRuntimeAdmissionUnavailableError } from "../../../src/agent/runner-gateway/local-computer-management.js";
import { createTestFeatureAssembly } from "../test-support/executor-features.js";
import { Deferred } from "../test-support/fake-activator.js";
import { createStandaloneExecutor } from "../test-support/standalone-executor.js";
import { createTeamHubRuntimeStateClientFake } from "../test-support/teamhub-runtime-state-client.js";

const metaRef = () =>
  ({
    kind: "meta",
    agentId: "agent-test",
    roomId: "room-test",
  }) as const;

const silentLogger = (): AgentLogger => {
  const logger: AgentLogger = {
    log: vi.fn(),
    child: () => logger,
  };
  return logger;
};

const fakeProvider = (
  overrides: Partial<AgentProvider> = {},
): AgentProvider => ({
  async createSession(): Promise<RuntimeSession> {
    return { threadId: "thread-1" };
  },
  async resumeSession(session: RuntimeSession): Promise<RuntimeSession> {
    return session;
  },
  async startRun(): Promise<AgentRun> {
    return {
      events: (async function* () {})(),
      cancel() {},
      async wait() {
        return {
          finalResponse: "ok",
          session: { threadId: "thread-1" },
          usage: undefined,
        };
      },
    };
  },
  async steer() {
    return { turnId: "turn-1" };
  },
  async close() {},
  ...overrides,
});

const fakeBackendActivation = (
  provider: AgentProvider,
  overrides: Partial<ContextRuntimeBackendActivation> = {},
): ContextRuntimeBackendActivation => ({
  provider,
  runtimeName: "fake-runtime",
  sessionSpec: {
    workingDirectory: "/runtime/workspace",
    threadName: "Test Agent",
    sandboxMode: "workspace-write",
    resources: { mcpServers: [] },
  },
  setActiveRunContext() {},
  async synchronize() {},
  async deactivate() {},
  ...overrides,
});

describe("ContextRuntimeActivator placement drift handling", () => {
  it("prepareNextRun returns false after resolveInstructionTier when placement drifted", async () => {
    const callOrder: string[] = [];
    let placementCurrent = true;
    const provider = fakeProvider();
    const ref = metaRef();
    const activator = createContextRuntimeActivator({
      features: createBuiltinAgentFeatures({
        services: { logger: silentLogger() },
      }),
      contextHost: {
        prepareRuntimeView: async () => ({
          ref,
          contextKey: encodeExecutionContextRef(ref),
          mappings: [],
        }),
        async releaseRuntimeView() {},
      },
      viewSessions: createContextViewSessions(),
      resolveBackend: () => ({
        async preflight() {
          return { instructionTier: "compact" };
        },
        async activate() {
          return fakeBackendActivation(provider, {
            resolveInstructionTier: async () => {
              callOrder.push("resolveInstructionTier");
              return "compact";
            },
            isPlacementCurrent: () => {
              callOrder.push("isPlacementCurrent");
              return placementCurrent;
            },
          });
        },
      }),
      logger: silentLogger(),
    });
    const active = await activator.activate({
      ref,
      tenantId: "tenant-test",
      actorId: "actor-test",
      mode: "start",
      agent: { name: "Test Agent", instructions: "base" },
      runtime: { type: "local" },
      resources: { skills: [], mcpServers: [] },
      checkpointRuntimeSession: vi.fn(),
    });
    try {
      expect(await active.prepareNextRun?.(new AbortController().signal)).toBe(
        true,
      );
      expect(callOrder).toEqual([
        "resolveInstructionTier",
        "isPlacementCurrent",
      ]);

      placementCurrent = false;
      expect(await active.prepareNextRun?.(new AbortController().signal)).toBe(
        false,
      );
    } finally {
      await active.deactivate();
    }
  });

  it("converts AgentRunnerDesiredStateError and LocalRuntimeAdmissionUnavailableError from provider.startRun", async () => {
    let startError: Error = new AgentRunnerDesiredStateError(
      "Agent Runner placement does not match Operation",
    );
    const provider = fakeProvider({
      async startRun() {
        throw startError;
      },
    });
    const ref = metaRef();
    const activator = createContextRuntimeActivator({
      features: createBuiltinAgentFeatures({
        services: { logger: silentLogger() },
      }),
      contextHost: {
        prepareRuntimeView: async () => ({
          ref,
          contextKey: encodeExecutionContextRef(ref),
          mappings: [],
        }),
        async releaseRuntimeView() {},
      },
      viewSessions: createContextViewSessions(),
      resolveBackend: () => ({
        async activate() {
          return fakeBackendActivation(provider);
        },
      }),
      logger: silentLogger(),
    });
    const active = await activator.activate({
      ref,
      tenantId: "tenant-test",
      actorId: "actor-test",
      mode: "start",
      agent: { name: "Test Agent", instructions: "base" },
      runtime: { type: "local" },
      resources: { skills: [], mcpServers: [] },
      checkpointRuntimeSession: vi.fn(),
    });
    try {
      await expect(
        active.provider.startRun(
          active.runtimeSession,
          { type: "text", text: "turn 2" },
          {},
        ),
      ).rejects.toMatchObject({
        name: "ProviderRunStartError",
        effect: "definitely_not_started",
        message: "Agent Runner placement does not match Operation",
      });

      startError = new LocalRuntimeAdmissionUnavailableError(
        'Local Computer runtime "pi" is unavailable (status: error)',
      );
      await expect(
        active.provider.startRun(
          active.runtimeSession,
          { type: "text", text: "turn 2" },
          {},
        ),
      ).rejects.toMatchObject({
        name: "ProviderRunAdmissionUnavailableError",
        effect: "definitely_not_started",
        message: 'Local Computer runtime "pi" is unavailable (status: error)',
      });
    } finally {
      await active.deactivate();
    }
  });
});

describe("ContextExecutor pre-claim hot-activation placement drift recovery", () => {
  type StoredRun = Awaited<ReturnType<TeamHubRuntimeStateClient["getRun"]>>;
  type Checkpoint = Parameters<
    TeamHubRuntimeStateClient["checkpointSession"]
  >[0]["checkpoint"];
  interface TestRuntime {
    type: "test";
  }

  async function createDriftExecutorHarness(
    isPlacementCurrentForActivation: (activationNumber: number) => boolean,
    hooks?: {
      readonly initialThreadId?: string;
      readonly onCheckpoint?: () => void;
      readonly onActivate?: (activationNumber: number) => Promise<void> | void;
      readonly onDeactivate?: (
        activationNumber: number,
        attempt: number,
      ) => Promise<void> | void;
      readonly onFinishRun?: (runId: string) => Promise<void> | void;
    },
  ) {
    const ref = metaRef();
    const contextKey = encodeExecutionContextRef(ref);
    const root = await mkdtemp(path.join(os.tmpdir(), "placement-drift-"));
    let stored: Awaited<
      ReturnType<TeamHubRuntimeStateClient["checkpointSession"]>
    > | null = null;
    const runs = new Map<string, StoredRun>();
    const activations: ContextRuntimeActivationRequest<TestRuntime>[] = [];
    const deactivations: number[] = [];
    const deactivateAttempts = new Map<number, number>();
    const releasedHandles = new Set<number>();
    let startRunCalls = 0;

    const save = (checkpoint: Checkpoint) => {
      stored = {
        ...structuredClone(checkpoint),
        revision: String(Number(stored?.revision ?? 0) + 1),
        updated_at: "2026-12-14T00:00:00Z",
      };
      return structuredClone(stored);
    };

    const client = createTeamHubRuntimeStateClientFake({
      getContext: async () => ({
        context_key: contextKey,
        ref: { kind: "meta", agent_id: ref.agentId, room_id: ref.roomId },
        tenant_id: "tenant-test",
        agent_actor_id: "actor-agent",
        target_residency: "active",
        state_revision: "1",
        next_input_sequence: "1",
      }),
      getWorkState: async () => ({
        has_pending_work: [...runs.values()].some(
          (run) => run.status === "queued" || run.status === "running",
        ),
        has_queued_runs: [...runs.values()].some(
          (run) => run.status === "queued",
        ),
      }),
      getSession: async () =>
        stored
          ? { available: true, session: structuredClone(stored) }
          : { available: false },
      checkpointSession: async ({ checkpoint }) => {
        hooks?.onCheckpoint?.();
        return save(checkpoint);
      },
      getRun: async (_key, id) => structuredClone(runs.get(id)!),
      claimRun: async () => {
        const run = [...runs.values()].find(
          (entry) => entry.status === "queued",
        );
        if (!run) return { claimed: false };
        run.status = "running";
        run.attempt_count++;
        return {
          claimed: true,
          run: {
            ...structuredClone(run),
            continues_context: false,
            inputs: [
              {
                input_id: `input-${run.run_id}`,
                sequence: "1",
                source_kind: "inbox" as const,
                status: "handled" as const,
                payload: {
                  messageId: `input-${run.run_id}`,
                  rawMessage: "turn 2",
                  segments: [{ type: "text", content: "turn 2" }],
                },
              },
            ],
          },
        };
      },
      requeueRun: async ({ run_id }) => {
        runs.get(run_id)!.status = "queued";
        return { success: true };
      },
      finishRun: async ({ run_id, terminal, session }) => {
        await hooks?.onFinishRun?.(run_id);
        const run = runs.get(run_id)!;
        run.status = terminal.type;
        run.terminal = terminal;
        return {
          run: structuredClone(run),
          ...(session ? { session: save(session) } : {}),
        };
      },
    });

    const activator: ContextRuntimeActivator<TestRuntime> = {
      async activate(request) {
        const activationNumber = activations.length + 1;
        activations.push(request);
        await hooks?.onActivate?.(activationNumber);
        const runtimeSession = (request.previousSession ?? {
          threadId: hooks?.initialThreadId ?? "",
        }) as {
          threadId: string;
        };
        const provider: AgentProvider = {
          async createSession() {
            return runtimeSession;
          },
          async resumeSession() {
            return runtimeSession;
          },
          async startRun() {
            startRunCalls += 1;
            runtimeSession.threadId ||= "native-thread";
            return {
              events: (async function* () {})(),
              async wait() {
                return { finalResponse: "recovered" };
              },
              cancel() {},
            };
          },
          async steer() {
            return { turnId: "turn-1" };
          },
          async close() {},
        };
        return {
          ref,
          provider,
          runtimeName: "pi",
          runtimeSession,
          prepareNextRun: () =>
            Promise.resolve(isPlacementCurrentForActivation(activationNumber)),
          sessionSpec: {
            workingDirectory: root,
            threadName: "Placement Drift",
            sandboxMode: "workspace-write",
            resources: { mcpServers: [] },
          },
          setActiveRunContext() {},
          async deactivate() {
            const attempt = (deactivateAttempts.get(activationNumber) ?? 0) + 1;
            deactivateAttempts.set(activationNumber, attempt);
            await hooks?.onDeactivate?.(activationNumber, attempt);
            deactivations.push(activationNumber);
            releasedHandles.add(activationNumber);
            await provider.close();
          },
        };
      },
    };

    const shell = await createStandaloneExecutor<TestRuntime>({
      activator,
      stateFactory: async () =>
        createTeamHubContextRuntimeState({
          client,
          ref,
          configurationRevision: "1",
          providerKind: "pi",
        }),
      options: {
        ref,
        actorId: "actor-agent",
        tenantId: "tenant-test",
        agent: { name: "Placement Drift", instructions: "test" },
        runtime: { type: "test" },
        resources: { skills: [], mcpServers: [] },
        features: createTestFeatureAssembly({
          ref,
          actorId: "actor-agent",
        }).ports,
      },
    });

    return {
      shell,
      runs,
      activations,
      deactivations,
      releasedHandles,
      get startRunCalls() {
        return startRunCalls;
      },
      enqueue(runId: string) {
        runs.set(runId, {
          run_id: runId,
          context_key: contextKey,
          status: "queued",
          attempt_count: 0,
          initial_input_ids: [`input-${runId}`],
          steer_input_ids: [],
        });
      },
      async close() {
        try {
          await shell.stop();
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      },
    };
  }

  it.each(["cold start", "resume", "rollback"] as const)(
    "fails all queued Runs before rejecting unconfirmed cleanup during %s",
    async (phase) => {
      const cleanup = new Error("private teardown diagnostic");
      const checkpoint = new Error("private checkpoint diagnostic");
      const direct = new ContextRuntimeCleanupError([cleanup]);
      const activation = phase === "resume" ? 2 : 1;
      const onFinishRun = vi.fn();
      const harness = await createDriftExecutorHarness(() => true, {
        initialThreadId: "thread-1",
        onActivate(number) {
          if (phase !== "rollback" && number === activation) throw direct;
        },
        onCheckpoint() {
          if (phase === "rollback") throw checkpoint;
        },
        onDeactivate() {
          if (phase === "rollback") throw cleanup;
        },
        onFinishRun,
      });
      try {
        if (phase === "resume") {
          await harness.shell.start();
          await harness.shell.suspend();
        }
        harness.enqueue("first");
        harness.enqueue("second");
        const failure = await harness.shell
          .start()
          .catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(ContextRuntimeCleanupError);
        if (phase === "rollback") {
          expect(failure).toMatchObject({ errors: [checkpoint, cleanup] });
        } else {
          expect(failure).toBe(direct);
        }
        for (const run of harness.runs.values()) {
          expect(run).toMatchObject({
            status: "failed",
            attempt_count: 1,
            terminal: {
              type: "failed",
              failure: { code: "cleanup_unconfirmed" },
            },
          });
          expect(JSON.stringify(run.terminal)).not.toContain("private");
          expect(onFinishRun).toHaveBeenCalledWith(run.run_id);
        }
        harness.enqueue("late");
        await expect(harness.shell.start()).rejects.toBe(failure);
        expect(harness.runs.get("late")).toMatchObject({
          status: "failed",
          attempt_count: 1,
          terminal: { failure: { code: "cleanup_unconfirmed" } },
        });
        expect(harness.activations).toHaveLength(activation);
        expect(onFinishRun).toHaveBeenCalledTimes(3);
        expect(harness.startRunCalls).toBe(0);
      } finally {
        await expect(harness.close()).rejects.toBeInstanceOf(
          ContextRuntimeCleanupError,
        );
      }
    },
  );

  it.each(["during", "after"])(
    "settles Runs arriving %s failed suspension and retains the handle for stop",
    async (timing) => {
      const cleanup = new Error("private suspension diagnostic");
      const entered = new Deferred();
      const release = new Deferred();
      const harness = await createDriftExecutorHarness(() => true, {
        async onDeactivate(_, attempt) {
          if (attempt !== 1) return;
          entered.resolve();
          await release.promise;
          throw cleanup;
        },
      });
      try {
        await harness.shell.start();
        const suspended = expect(harness.shell.suspend()).rejects.toBe(cleanup);
        await entered.promise;
        if (timing === "after") {
          release.resolve();
          await suspended;
        }
        harness.enqueue("late");
        const start = expect(harness.shell.start()).rejects.toBeInstanceOf(
          ContextRuntimeCleanupError,
        );
        release.resolve();
        await Promise.all([suspended, start]);
        expect(harness.runs.get("late")).toMatchObject({
          status: "failed",
          attempt_count: 1,
          terminal: { failure: { code: "cleanup_unconfirmed" } },
        });
        expect(harness.activations).toHaveLength(1);
        expect(harness.startRunCalls).toBe(0);
        expect(harness.releasedHandles.size).toBe(0);
      } finally {
        release.resolve();
        await harness.close();
      }
      expect(harness.releasedHandles).toEqual(new Set([1]));
    },
  );

  it("caps cross-activation pre-claim placement drift reactivations and persists a structured failure", async () => {
    // Placement stays drifted across every reactivation.
    const harness = await createDriftExecutorHarness(() => false);
    try {
      await harness.shell.start();
      harness.enqueue("run-drift-loop");
      harness.shell.notifyWorkAvailable();

      await vi.waitFor(
        () =>
          expect(harness.runs.get("run-drift-loop")).toMatchObject({
            status: "failed",
            attempt_count: 1,
            terminal: {
              type: "failed",
              failure: {
                code: "execution_failed",
                runtime_type: "pi",
                detail:
                  "stage=runtime_replacement; code=runtime_replacement_budget_exhausted",
              },
            },
          }),
        { timeout: 3000 },
      );

      // 1 initial activation + 3 bounded replacement activations = 4 total; never unbounded.
      expect(harness.activations).toHaveLength(4);
      expect(harness.deactivations).toHaveLength(4);
      expect(harness.startRunCalls).toBe(0);
    } finally {
      await harness.close();
    }
  });

  it("blocks concurrent requestActive from bypassing the 3-replacement budget across drift-4 and terminal persistence", async () => {
    for (const racePoint of [
      "during_activate_4",
      "during_deactivate_4",
      "during_finish_run",
    ] as const) {
      let releaseGate: (() => void) | undefined;
      let gateEntered: (() => void) | undefined;
      const entered = new Promise<void>((resolve) => {
        gateEntered = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      const harness = await createDriftExecutorHarness(() => false, {
        onActivate: async (activationNumber) => {
          if (racePoint === "during_activate_4" && activationNumber === 4) {
            gateEntered?.();
            await gate;
          }
        },
        onDeactivate: async (activationNumber) => {
          if (racePoint === "during_deactivate_4" && activationNumber === 4) {
            gateEntered?.();
            await gate;
          }
        },
        onFinishRun: async () => {
          if (racePoint === "during_finish_run") {
            gateEntered?.();
            await gate;
          }
        },
      });
      try {
        await harness.shell.start();
        harness.enqueue(`run-race-${racePoint}`);
        harness.shell.notifyWorkAvailable();

        await entered;
        const concurrentRequest = harness.shell.requestActive("queued_input");
        const concurrentStart = harness.shell.start();
        // Let both concurrent callers enter and queue behind the recovery wait.
        await Promise.resolve();
        await Promise.resolve();
        releaseGate?.();

        const settled = await Promise.allSettled([
          concurrentRequest,
          concurrentStart,
        ]);
        if (racePoint === "during_activate_4") {
          for (const outcome of settled) {
            if (outcome.status === "rejected") {
              expect(outcome.reason).toMatchObject({
                name: "RuntimeExecutionError",
                failure: {
                  code: "execution_failed",
                  runtime_type: "pi",
                  detail:
                    "stage=runtime_replacement; code=runtime_replacement_budget_exhausted",
                },
              });
            }
          }
        } else {
          for (const outcome of settled) {
            expect(outcome.status).toBe("rejected");
            expect(
              outcome.status === "rejected" ? outcome.reason : undefined,
            ).toMatchObject({
              name: "RuntimeExecutionError",
              failure: {
                code: "execution_failed",
                runtime_type: "pi",
                detail:
                  "stage=runtime_replacement; code=runtime_replacement_budget_exhausted",
              },
            });
          }
        }

        await vi.waitFor(
          () =>
            expect(harness.runs.get(`run-race-${racePoint}`)).toMatchObject({
              status: "failed",
              attempt_count: 1,
              terminal: {
                type: "failed",
                failure: {
                  code: "execution_failed",
                  runtime_type: "pi",
                  detail:
                    "stage=runtime_replacement; code=runtime_replacement_budget_exhausted",
                },
              },
            }),
          { timeout: 3000 },
        );

        // Strictly 4 activations total: concurrent requestActive never races a 5th activation.
        expect(harness.activations).toHaveLength(4);
        expect(harness.deactivations).toHaveLength(4);
        expect(harness.releasedHandles.size).toBe(4);
        expect(harness.startRunCalls).toBe(0);
      } finally {
        releaseGate?.();
        await harness.close();
      }
    }
  });

  it("retains the old handle, blocks replacement, fails queued runs, and releases every handle on stop when replacement cleanup fails", async () => {
    let allowCleanupOnFourth = false;
    const harness = await createDriftExecutorHarness(() => false, {
      onDeactivate: (activationNumber) => {
        if (activationNumber === 4 && !allowCleanupOnFourth) {
          throw new Error("Simulated handle teardown failure on activation 4");
        }
      },
    });
    try {
      await harness.shell.start();
      harness.enqueue("run-cleanup-fail");
      harness.shell.notifyWorkAvailable();

      await vi.waitFor(
        () =>
          expect(harness.runs.get("run-cleanup-fail")).toMatchObject({
            status: "failed",
            attempt_count: 1,
            terminal: {
              type: "failed",
              failure: {
                code: "execution_failed",
                runtime_type: "pi",
                detail:
                  "stage=runtime_replacement; code=runtime_cleanup_failed",
              },
            },
          }),
        { timeout: 3000 },
      );

      // Activation 4 cleanup failed: its handle must stay retained and block any replacement.
      expect(harness.activations).toHaveLength(4);
      expect(harness.releasedHandles).toEqual(new Set([1, 2, 3]));
      await expect(harness.shell.start()).rejects.toBeInstanceOf(
        ContextRuntimeCleanupError,
      );
      await expect(
        harness.shell.requestActive("queued_input"),
      ).rejects.toBeInstanceOf(ContextRuntimeCleanupError);
      expect(harness.activations).toHaveLength(4);
      expect(harness.startRunCalls).toBe(0);

      // Once cleanup can succeed, stop() must release the retained 4th handle with zero leaks.
      allowCleanupOnFourth = true;
      await harness.shell.stop();
      expect(harness.releasedHandles).toEqual(new Set([1, 2, 3, 4]));
    } finally {
      allowCleanupOnFourth = true;
      await harness.close();
    }
  });

  it("consumes an immediate second drift emitted during an in-flight recovery instead of stalling in queued", async () => {
    // Activation 1 drifts, activation 2 immediately drifts synchronously/in microtask
    // while recovery 1 is still settling, activation 3 is current and succeeds.
    const harness = await createDriftExecutorHarness(
      (activationNumber) => activationNumber >= 3,
    );
    try {
      await harness.shell.start();
      harness.enqueue("run-double-drift");
      harness.shell.notifyWorkAvailable();

      await vi.waitFor(
        () =>
          expect(harness.runs.get("run-double-drift")).toMatchObject({
            status: "succeeded",
            attempt_count: 1,
          }),
        { timeout: 3000 },
      );

      expect(harness.activations).toHaveLength(3);
      expect(harness.startRunCalls).toBe(1);
    } finally {
      await harness.close();
    }
  });
});
