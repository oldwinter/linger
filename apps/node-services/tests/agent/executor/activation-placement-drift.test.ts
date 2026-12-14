import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createBuiltinAgentFeatures } from "../../../src/agent/agent-features/builtin.js";
import {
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
      checkpointSession: async ({ checkpoint }) => save(checkpoint),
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
        const runtimeSession = (request.previousSession ?? {
          threadId: "",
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
            deactivations.push(activationNumber);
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
        await shell.stop();
        await rm(root, { recursive: true, force: true });
      },
    };
  }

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
                code: "computer_unavailable",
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
