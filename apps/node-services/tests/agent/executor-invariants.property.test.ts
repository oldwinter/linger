import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createBuiltinAgentFeatures } from "../../src/agent/agent-features/builtin.js";
import { composeContextFeatures } from "../../src/agent/agent-features/compose.js";
import { createTeamHubContextRuntimeState } from "../../src/agent/executor/context-runtime-state.js";
import {
  encodeExecutionContextRef,
  type ContextTargetResidency,
  type EnsureExecutionContextResult,
  type ExecutionContextRecord,
  type ExecutionContextRef,
  type ExecutionContextStore,
} from "../../src/agent/executor/context-ref.js";
import { TeamHubExecutionContextStore } from "../../src/agent/executor/context-store.js";
import { createTeamHubGhostStore } from "../../src/agent/executor/ghost-store.js";
import {
  createAgentIdentityHttpResolver,
  type AgentIdentityHttpError,
} from "../../src/agent/executor/http/agent-identity-http-resolver.js";
import { createLocalContextRuntimeBackend } from "../../src/agent/executor/local-backend.js";
import type {
  AgentInput,
  AgentProvider,
  AgentRun,
  ExecutionSpec,
  ProviderSessionOptions,
  ProviderSteerOptions,
  RunResult,
  RuntimeSession,
} from "../../src/agent/executor/provider.js";
import { ExecutorRegistry } from "../../src/agent/executor/registry.js";
import {
  restoreRecentlyUsedContexts,
  type RestartRestoreAdmission,
  type RestartRestoreDeps,
} from "../../src/agent/executor/restart-restore.js";
import { RunLoop } from "../../src/agent/executor/run-loop.js";
import type {
  RuntimeStatusPublisher,
  RuntimeStatusSession,
  RuntimeStatusUpdate,
} from "../../src/agent/executor/runtime-status.js";
import {
  createTeamHubRuntimeStateClient,
  TeamHubRuntimeStateError,
  type RuntimeConfigSnapshot,
  type RuntimeContext,
  type TeamHubRuntimeStateClient,
} from "../../src/agent/executor/teamhub-runtime-state-client.js";
import type { Message } from "../../src/agent/executor/types.js";
import {
  createAgentLogger,
  type AgentLogger,
} from "../../src/agent/observability/agent-log.js";
import { mergePromptInputContribution } from "../../src/agent/prompt/input-contribution-merger.js";
import type { ContextViewContent } from "../../src/agent/runner-gateway/context-view-content.js";
import type { LocalRuntimeSettings } from "../../src/agent/runtime-settings.js";
import { TestContextRuntimeState } from "./test-support/context-runtime-state.js";
import { createTestFeatureAssembly } from "./test-support/executor-features.js";
import {
  Deferred,
  FakeRuntime,
  fakeActivator,
} from "./test-support/fake-activator.js";
import { createInMemoryExecutionContextStore } from "./test-support/in-memory-execution-context-store.js";
import { createInMemoryGhostStore } from "./test-support/in-memory-ghost-store.js";
import { createStandaloneExecutor } from "./test-support/standalone-executor.js";
import { createTeamHubRuntimeStateClientFake } from "./test-support/teamhub-runtime-state-client.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn().catch(() => undefined);
  }
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const silentLogger: AgentLogger = {
  log: () => undefined,
  child: () => silentLogger,
};

const safeIdArb = fc.stringMatching(/^[a-z0-9][a-z0-9_-]{0,14}$/);

interface SimpleLocalRuntime {
  readonly type: "local";
  readonly placement: {
    readonly runtimeType: "codex";
    readonly computerId: string;
  };
}

class MinimalProvider implements AgentProvider {
  readonly runs: MinimalRun[] = [];
  readonly starts: Array<{
    readonly session: RuntimeSession;
    readonly input: AgentInput;
    readonly spec: ExecutionSpec;
  }> = [];

  async createSession(
    _options: ProviderSessionOptions,
  ): Promise<RuntimeSession> {
    return {};
  }

  async resumeSession(
    session: RuntimeSession,
    _options: ProviderSessionOptions,
  ): Promise<RuntimeSession> {
    return session;
  }

  async startRun(
    session: RuntimeSession,
    input: AgentInput,
    spec: ExecutionSpec,
  ): Promise<AgentRun> {
    this.starts.push({ session, input, spec });
    const run = this.runs.shift();
    if (!run) throw new Error("No queued MinimalRun");
    return run;
  }

  async steer(
    _run: AgentRun,
    _options: ProviderSteerOptions,
  ): Promise<{ turnId: string }> {
    return { turnId: "turn-1" };
  }

  async close(): Promise<void> {}
}

class MinimalRun implements AgentRun {
  readonly #resultDeferred = new Deferred<RunResult>();
  readonly events: AsyncIterable<never> = {
    [Symbol.asyncIterator]: () => ({
      next: async () => ({ done: true, value: undefined }),
    }),
  };

  complete(finalResponse: string): void {
    this.#resultDeferred.resolve({
      finalResponse,
    });
  }

  async wait(): Promise<RunResult> {
    return this.#resultDeferred.promise;
  }

  cancel(): void {
    this.#resultDeferred.reject(new Error("cancelled"));
  }
}

class PushContextStore implements ExecutionContextStore {
  readonly delegate = createInMemoryExecutionContextStore();
  readonly listeners = new Set<
    (record: Readonly<ExecutionContextRecord>) => void
  >();
  readonly leaseLossListeners = new Set<
    (ref: Readonly<ExecutionContextRef>) => void
  >();

  ensure(
    ref: ExecutionContextRef,
    initialTargetResidency?: ContextTargetResidency,
  ): Promise<EnsureExecutionContextResult> {
    return this.delegate.ensure(ref, initialTargetResidency);
  }

  get(ref: ExecutionContextRef): Promise<ExecutionContextRecord | null> {
    return this.delegate.get(ref);
  }

  list(): Promise<readonly ExecutionContextRecord[]> {
    return this.delegate.list();
  }

  listByAgent(agentId: string): Promise<readonly ExecutionContextRecord[]> {
    return this.delegate.listByAgent(agentId);
  }

  setTargetResidency(
    ref: ExecutionContextRef,
    targetResidency: ContextTargetResidency,
  ): Promise<"updated" | "not_found"> {
    return this.delegate.setTargetResidency(ref, targetResidency);
  }

  remove(ref: ExecutionContextRef): Promise<"removed" | "not_found"> {
    return this.delegate.remove(ref);
  }

  removeByAgent(agentId: string): Promise<number> {
    return this.delegate.removeByAgent(agentId);
  }

  async close(): Promise<void> {
    await this.delegate.close();
  }

  subscribe(
    listener: (record: Readonly<ExecutionContextRecord>) => void,
  ): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  subscribeUnbind(
    listener: (ref: Readonly<ExecutionContextRef>) => void,
  ): () => void {
    this.leaseLossListeners.add(listener);
    return () => this.leaseLossListeners.delete(listener);
  }

  publishLeaseLoss(ref: ExecutionContextRef): void {
    for (const listener of this.leaseLossListeners) listener(ref);
  }
}

const wirePlacement: RuntimeConfigSnapshot["runtime"]["placement"] = {
  tenant_id: "tenant-acme",
  owner_actor_id: "owner-1",
  computer_id: "comp-1",
  runtime_type: "codex",
  workspace_grant_id: "grant-1",
  assignment_revision: "1",
};

const makeConfigSnapshot = (
  agentId: string,
  revision: string,
  name: string,
): RuntimeConfigSnapshot => ({
  agent_id: agentId,
  actor_id: `actor-${agentId}`,
  tenant_id: "tenant-acme",
  configuration_revision: revision,
  runtime_configuration_revision: revision,
  content_hash: revision.padStart(64, "a").slice(0, 64),
  permission_review: false,
  agent: { name, instructions: "Follow instructions." },
  runtime: {
    type: "local",
    model: "gpt-5",
    placement: wirePlacement,
  },
  resources: { skills: [], mcp_servers: [] },
});

describe("Agent Executor reliability & concurrency invariants (bb6c94fc8)", () => {
  it("ContextExecutor stop() coalescing onto idle suspend never skips deactivation even when queued work arrives (executor-context-stop-and-idle-suspend-coalescing)", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pbt-ctx-exec-"));
    tempDirs.push(root);
    const localRuntime: SimpleLocalRuntime = {
      type: "local",
      placement: { runtimeType: "codex", computerId: "computer-1" },
    };

    await fc.assert(
      fc.asyncProperty(
        safeIdArb,
        fc.boolean(),
        fc.boolean(),
        async (roomId, workArrivesBeforeStop, extraStopCall) => {
          const ref: ExecutionContextRef = {
            kind: "meta",
            agentId: "agent-1",
            roomId,
          };
          const deactivateSpy = vi.fn(async () => undefined);
          let queuedWork = false;
          const { ports } = createTestFeatureAssembly({ ref });
          const executor = await createStandaloneExecutor<SimpleLocalRuntime>({
            activator: {
              async preflight() {
                return undefined;
              },
              async activate() {
                return {
                  ref,
                  provider: new MinimalProvider(),
                  runtimeName: "codex",
                  runtimeSession: { threadId: `thread-${roomId}` },
                  sessionSpec: {
                    workingDirectory: root,
                    threadName: `t-${roomId}`,
                    sandboxMode: "workspace-write",
                    resources: { mcpServers: [] },
                  },
                  setActiveRunContext: () => undefined,
                  deactivate: deactivateSpy,
                };
              },
            },
            stateFactory: async (input) => {
              const state = new TestContextRuntimeState({
                databasePath: ":memory:",
                ref: input.ref,
              });
              const origHasPending = state.hasPendingWork.bind(state);
              state.hasPendingWork = () => queuedWork || origHasPending();
              const origHasQueued = state.hasQueuedRuns.bind(state);
              state.hasQueuedRuns = () => queuedWork || origHasQueued();
              return state;
            },
            options: {
              ref,
              actorId: "actor-1",
              tenantId: "tenant-1",
              agent: { name: "Bot", instructions: "Test." },
              runtime: localRuntime,
              resources: { skills: [], mcpServers: [] },
              features: ports,
            },
          });

          await executor.start();
          expect(executor.isRuntimeReady()).toBe(true);
          const suspending = executor.trySuspendAfterIdle(0);
          if (workArrivesBeforeStop) {
            queuedWork = true;
          }
          const stopping = executor.stop();
          if (extraStopCall) {
            await executor.stop();
          }
          await Promise.all([suspending, stopping]);

          // Invariant: runtime is strictly stopped and deactivated exactly once.
          expect(deactivateSpy).toHaveBeenCalledTimes(1);
          expect(executor.isRuntimeReady()).toBe(false);
        },
      ),
      { numRuns: 14 },
    );
  });

  it("createTeamHubContextRuntimeState ignores out-of-order refreshWorkState() responses across arbitrary resolution permutations (executor-work-state-monotonic-refresh-ordering)", async () => {
    const stepArb = fc.record({
      hasPending: fc.boolean(),
      hasQueued: fc.boolean(),
      withStaleSteer: fc.boolean(),
    });

    await fc.assert(
      fc.asyncProperty(
        fc.array(stepArb, { minLength: 2, maxLength: 5 }),
        fc.integer({ min: 0, max: 100 }),
        async (steps, seedOffset) => {
          type WorkStateResult = Awaited<
            ReturnType<TeamHubRuntimeStateClient["getWorkState"]>
          >;
          const resolvers: Array<(value: WorkStateResult) => void> = [];
          let initialDone = false;
          const ref: ExecutionContextRef = {
            kind: "meta",
            agentId: "agent-1",
            roomId: "room-1",
          };
          const client = createTeamHubRuntimeStateClientFake({
            getContext: async () => ({
              context_key: encodeExecutionContextRef(ref),
              ref: { kind: "meta", agent_id: "agent-1", room_id: "room-1" },
              tenant_id: "tenant-1",
              agent_actor_id: "actor-1",
              room_kind: "collaboration",
              target_residency: "active",
              state_revision: "1",
              next_input_sequence: "0",
            }),
            getWorkState: async () => {
              if (!initialDone) {
                initialDone = true;
                return { has_pending_work: false, has_queued_runs: false };
              }
              return new Promise<WorkStateResult>((resolve) => {
                resolvers.push(resolve);
              });
            },
            getSession: async () => ({ available: false }),
          });

          const state = await createTeamHubContextRuntimeState({
            client,
            ref,
            configurationRevision: "1",
            providerKind: "codex",
          });
          try {
            // Fire N concurrent refreshes in sequence 0..N-1.
            const promises = steps.map(() => state.refreshWorkState!());
            await vi.waitFor(() =>
              expect(resolvers).toHaveLength(steps.length),
            );

            // Construct a deterministic permutation of resolution indices that guarantees
            // the newest refresh (N-1) resolves BEFORE at least one older refresh.
            const order = steps.map((_, i) => i);
            order.reverse();
            if (order.length > 2) {
              const swapIdx = 1 + (seedOffset % (order.length - 1));
              const tmp = order[1]!;
              order[1] = order[swapIdx]!;
              order[swapIdx] = tmp;
            }

            let highestResolvedIdx = -1;
            let expectedQueued = false;
            let expectedPending = false;

            for (const idx of order) {
              const step = steps[idx]!;
              const isNewer = idx > highestResolvedIdx;
              resolvers[idx]!({
                has_pending_work: step.hasPending,
                has_queued_runs: step.hasQueued,
                ...(step.withStaleSteer && !isNewer
                  ? {
                      message_steers: [
                        {
                          input_id: `stale-${idx}`,
                          sequence: String(idx + 1),
                          source_kind: "inbox" as const,
                          source_inbox_id: "room:r1",
                          status: "steering" as const,
                          steer_group_id: `sg-${idx}`,
                          payload: {
                            messageId: `msg-${idx}`,
                            rawMessage: "stale",
                            segments: [{ type: "text", content: "stale" }],
                          },
                        },
                      ],
                    }
                  : {}),
              });
              await promises[idx];

              if (isNewer) {
                highestResolvedIdx = idx;
                expectedQueued = step.hasQueued;
                expectedPending = step.hasPending;
              }
              // Invariant: older refresh NEVER overwrites newer queued/pending flags or injects stale steers.
              expect(state.hasQueuedRuns()).toBe(expectedQueued);
              expect(state.hasPendingWork()).toBe(expectedPending);
              if (!isNewer) {
                expect(state.takeMessageSteers!()).toEqual([]);
              }
            }
          } finally {
            await state.close();
          }
        },
      ),
      { numRuns: 24 },
    );
  });

  it("TeamHubExecutionContextStore chains refreshing claimByKey() past older pending binds and never repopulates after close() (executor-context-store-refresh-chaining)", async () => {
    const emptyReconcile = async () => ({
      examined_count: 0,
      existing_count: 0,
      created_count: 0,
      created_context_keys: [],
    });

    await fc.assert(
      fc.asyncProperty(
        fc.bigInt({ min: 1n, max: 1_000_000n }),
        fc.bigInt({ min: 1n, max: 1_000n }),
        async (rev1, delta) => {
          const rev2 = rev1 + delta;
          const ref: ExecutionContextRef = {
            kind: "meta",
            agentId: "agent-1",
            roomId: "room-chain",
          };
          const key = encodeExecutionContextRef(ref);
          const makeWire = (
            residency: "active" | "suspended",
            rev: bigint,
          ): RuntimeContext => ({
            context_key: key,
            ref: { kind: "meta", agent_id: "agent-1", room_id: "room-chain" },
            tenant_id: "t1",
            agent_actor_id: "actor-1",
            room_kind: "collaboration",
            target_residency: residency,
            state_revision: rev.toString(),
            next_input_sequence: "0",
          });

          let releaseFirst!: (ctx: RuntimeContext) => void;
          let calls = 0;
          const store = new TeamHubExecutionContextStore({
            client: createTeamHubRuntimeStateClientFake({
              reconcileContexts: emptyReconcile,
              getContext: async () => {
                calls += 1;
                if (calls === 1) {
                  return new Promise<RuntimeContext>((resolve) => {
                    releaseFirst = resolve;
                  });
                }
                return makeWire("active", rev2);
              },
            }),
          });
          await store.start();
          try {
            const nonRefreshing = store.claimByKey(key);
            await vi.waitFor(() => expect(releaseFirst).toBeDefined());
            // Collide a refreshing claim expecting rev2 with the in-flight older bind.
            const refreshing = store.claimByKey(
              key,
              true,
              "work",
              rev2.toString(),
            );
            releaseFirst(makeWire("suspended", rev1));
            await nonRefreshing;
            const latest = await refreshing;
            expect(calls).toBe(2);
            expect(latest?.targetResidency).toBe("active");
          } finally {
            await store.close();
          }

          // Second invariant: setTargetResidency settling after close() never repopulates cache.
          let releaseSet!: (ctx: RuntimeContext) => void;
          const store2 = new TeamHubExecutionContextStore({
            client: createTeamHubRuntimeStateClientFake({
              reconcileContexts: emptyReconcile,
              getContext: async () => makeWire("suspended", rev1),
              setContextResidency: async () =>
                new Promise<RuntimeContext>((resolve) => {
                  releaseSet = resolve;
                }),
            }),
          });
          await store2.start();
          const updating = store2.setTargetResidency(ref, "active");
          await vi.waitFor(() => expect(releaseSet).toBeDefined());
          await store2.close();
          releaseSet(makeWire("active", rev2));
          await updating;
          expect(store2.cached(ref)).toBeNull();
        },
      ),
      { numRuns: 18 },
    );
  });

  it("createTeamHubGhostStore invalidates racing cold-cache reads on refresh/remove and caps negative not-found cache at 2048 (executor-ghost-store-read-mutation-invalidation-and-not-found-cap)", async () => {
    await fc.assert(
      fc.asyncProperty(
        safeIdArb,
        fc.constantFrom<"refresh" | "remove">("refresh", "remove"),
        fc.integer({ min: 1, max: 50 }),
        async (agentId, mutation, baseRev) => {
          const staleGate = new Deferred<void>();
          let call = 0;
          const getConfig = vi.fn(async (id: string) => {
            call += 1;
            if (call === 1) {
              await staleGate.promise;
              return makeConfigSnapshot(id, String(baseRev), "Stale");
            }
            if (mutation === "remove") {
              throw new TeamHubRuntimeStateError(404, "not found");
            }
            return makeConfigSnapshot(id, String(baseRev + 1), "Fresh");
          });
          const store = createTeamHubGhostStore({
            client: createTeamHubRuntimeStateClientFake({ getConfig }),
            listAgentIds: async () => [],
            parseRuntime: (v) => v as LocalRuntimeSettings,
          });
          try {
            const coldRead = store.get(agentId);
            await vi.waitFor(() => expect(getConfig).toHaveBeenCalledTimes(1));

            if (mutation === "refresh") {
              await expect(store.refresh!(agentId)).resolves.toMatchObject({
                revision: String(baseRev + 1),
              });
            } else {
              await store.remove(agentId);
            }

            staleGate.resolve();
            await coldRead;

            if (mutation === "refresh") {
              // Stale revision must NEVER overwrite newer refresh in cache.
              await expect(store.get(agentId)).resolves.toMatchObject({
                revision: String(baseRev + 1),
                agent: { name: "Fresh" },
              });
              expect(getConfig).toHaveBeenCalledTimes(2);
            } else {
              // Stale read must NEVER resurrect a removed agent in cache.
              await expect(store.get(agentId)).resolves.toBeNull();
            }
          } finally {
            await store.close();
          }
        },
      ),
      { numRuns: 18 },
    );

    // Negative not-found cache stays strictly bounded at 2,048 entries.
    const getConfig404 = vi.fn(async () => {
      throw new TeamHubRuntimeStateError(404, "not found");
    });
    const boundedStore = createTeamHubGhostStore({
      client: createTeamHubRuntimeStateClientFake({ getConfig: getConfig404 }),
      listAgentIds: async () => [],
      parseRuntime: (v) => v as LocalRuntimeSettings,
      now: () => 1_000,
    });
    try {
      const totalMissing = 2_060;
      for (let i = 0; i < totalMissing; i += 1) {
        await expect(boundedStore.get(`missing-${i}`)).resolves.toBeNull();
      }
      expect(getConfig404).toHaveBeenCalledTimes(totalMissing);

      // Recent missing ID is still served from negative cache (no new getConfig call).
      await expect(
        boundedStore.get(`missing-${totalMissing - 1}`),
      ).resolves.toBeNull();
      expect(getConfig404).toHaveBeenCalledTimes(totalMissing);

      // Oldest missing ID was evicted past the 2,048 cap, so querying it hits getConfig again.
      await expect(boundedStore.get("missing-0")).resolves.toBeNull();
      expect(getConfig404).toHaveBeenCalledTimes(totalMissing + 1);
    } finally {
      await boundedStore.close();
    }
  });

  it("RunLoop clears active run intents on pre-exec throws and suppresses unhandled rejections when status open fails (executor-run-loop-auxiliary-map-cleanup-and-pre-exec-fencing)", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    cleanups.push(async () => {
      process.off("unhandledRejection", onUnhandled);
    });

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<
          "pre_exec_throw" | "status_open_reject" | "cancel_queued"
        >("pre_exec_throw", "status_open_reject", "cancel_queued"),
        safeIdArb,
        async (scenario, msgId) => {
          const ref: ExecutionContextRef = {
            kind: "meta",
            agentId: "agent-1",
            roomId: "room-1",
          };
          const state = new TestContextRuntimeState({
            databasePath: ":memory:",
            ref,
          });
          Object.assign(state, { executionEpoch: () => "epoch-1" });
          const provider = new MinimalProvider();
          const { ports } = createTestFeatureAssembly({ ref });
          const statusPublisher: RuntimeStatusPublisher = {
            open: async (): Promise<RuntimeStatusSession> => {
              if (scenario === "status_open_reject") {
                throw new Error("status open failed");
              }
              return {
                publish: (_updates: readonly RuntimeStatusUpdate[]) =>
                  undefined,
                markReady: () => undefined,
              };
            },
            close: async () => undefined,
          };

          const loop = new RunLoop({
            executionContextRef: ref,
            logger: {
              ...createAgentLogger({ component: "pbt-run-loop" }),
              log: () => undefined,
            },
            provider,
            runtimeName: "pi",
            runtimeSession: { threadId: "t-1" },
            runtimeStatusPublisher: statusPublisher,
            state,
            prepareInput: ports.prepareInput,
            onRunEvent: ports.onRunEvent,
          });

          const msg: Message = {
            messageId: msgId,
            rawMessage: msgId,
            segments: [{ type: "text", content: msgId }],
          };
          const runId = state.enqueueTrustedTurn([msg]);

          if (scenario === "pre_exec_throw") {
            const spy = vi
              .spyOn(state, "getLocalRun")
              .mockImplementationOnce(() => {
                throw new Error("corrupt pre-exec state read");
              });
            loop.start();
            await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
            // Pre-execution throw must fence active run intent so drain() settles cleanly
            // with the failure instead of deadlocking forever.
            await expect(loop.drain({ cancelActive: true })).rejects.toThrow(
              "corrupt pre-exec state read",
            );
          } else if (scenario === "status_open_reject") {
            const run = new MinimalRun();
            provider.runs.push(run);
            loop.start();
            await vi.waitFor(() => expect(provider.starts).toHaveLength(1));
            run.complete("done");
            await vi.waitFor(() =>
              expect(state.getLocalRun(runId)?.status).toBe("succeeded"),
            );
            await expect(
              loop.drain({ cancelActive: false }),
            ).resolves.toBeUndefined();
          } else {
            // Enqueue a second queued run and cancel it while first run executes.
            const run = new MinimalRun();
            provider.runs.push(run);
            const secondId = state.enqueueTrustedTurn([
              { ...msg, messageId: `${msgId}-2` },
            ]);
            loop.start();
            await vi.waitFor(() => expect(provider.starts).toHaveLength(1));
            await loop.requestCancellation(secondId);
            run.complete("done");
            await expect(
              loop.drain({ cancelActive: false }),
            ).resolves.toBeUndefined();
          }

          state.close();
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(unhandled).toEqual([]);
        },
      ),
      { numRuns: 15 },
    );
  });

  it("ExecutorRegistry awaits in-flight restart restores during close() and retries failed unbound suspended cleanups (executor-registry-close-and-terminal-cleanup-guards)", async () => {
    interface RegistryRuntime {
      readonly model: string;
    }

    const createRegistryHarness = (
      ghostStore: ReturnType<typeof createInMemoryGhostStore<RegistryRuntime>>,
      contextStore: ExecutionContextStore,
    ) => {
      const fakes = new Map<string, FakeRuntime>();
      const builtin = createBuiltinAgentFeatures({
        services: { logger: silentLogger },
      });
      const manager = new ExecutorRegistry<RegistryRuntime>({
        identityResolver: {
          resolveIdentity: async (agentId) => ({
            actorId: `actor:${agentId}`,
            agentType: "general",
            sponsor: { actorId: "actor:sponsor", displayName: "Sponsor" },
          }),
        },
        executorServices: fakeActivator((ref) => {
          const fake = new FakeRuntime();
          fakes.set(encodeExecutionContextRef(ref), fake);
          return fake;
        }),
        ghostStore,
        contextStore,
        features: {
          composeContext: (input) =>
            composeContextFeatures({
              context: input.context,
              features: [...builtin.contextDeclarations(input.host)],
              mergeInputContribution: mergePromptInputContribution,
              ...(input.logger ? { logger: input.logger } : {}),
            }),
        },
      });
      return { manager, fakes };
    };

    // 1. Concurrent restoreContextAfterRestart() racing close() never leaks contexts.
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 4 }), async (roomCount) => {
        const ghostStore = createInMemoryGhostStore<RegistryRuntime>();
        const contextStore = createInMemoryExecutionContextStore();
        await ghostStore.insert({
          agentId: "agent-1",
          tenantId: "t1",
          revision: "1",
          agent: { name: "Bot", instructions: "Test." },
          runtime: { model: "m1" },
          resources: { skills: [], mcpServers: [] },
        });
        const refs: ExecutionContextRef[] = Array.from(
          { length: roomCount },
          (_, i) => ({ kind: "meta", agentId: "agent-1", roomId: `r-${i}` }),
        );
        for (const r of refs) await contextStore.ensure(r, "active");

        const { manager, fakes } = createRegistryHarness(
          ghostStore,
          contextStore,
        );
        const gate = new Deferred<void>();
        const restores = refs.map((r) =>
          manager.restoreContextAfterRestart(
            r,
            async () => {
              await gate.promise;
              return contextStore.get(r);
            },
            () => true,
          ),
        );
        await Promise.resolve();
        let closeDone = false;
        const closing = manager.close().then(() => {
          closeDone = true;
        });
        await Promise.resolve();
        expect(closeDone).toBe(false);
        gate.resolve();
        await Promise.allSettled([...restores, closing]);
        expect(closeDone).toBe(true);
        // Invariant: zero newly materialized contexts leak past close().
        expect(fakes.size).toBe(0);
      }),
      { numRuns: 10 },
    );

    // 2. Transient stop failures on an unbound suspended context schedule retries until cleanup succeeds.
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 3 }), async (failureCount) => {
        vi.useFakeTimers();
        const ghostStore = createInMemoryGhostStore<RegistryRuntime>();
        const contextStore = new PushContextStore();
        const ref: ExecutionContextRef = {
          kind: "meta",
          agentId: "agent-1",
          roomId: `room-retry-${failureCount}`,
        };
        await ghostStore.insert({
          agentId: "agent-1",
          actorId: "actor:agent-1",
          tenantId: "t1",
          revision: "1",
          agent: { name: "Bot", instructions: "Test." },
          runtime: { model: "m1" },
          resources: { skills: [], mcpServers: [] },
        });
        await contextStore.ensure(ref, "active");
        const { manager, fakes } = createRegistryHarness(
          ghostStore,
          contextStore,
        );
        try {
          await manager.restore();
          const fake = fakes.get(encodeExecutionContextRef(ref))!;
          let remainingFailures = failureCount;
          fake.onStop = () => {
            if (remainingFailures > 0) {
              remainingFailures -= 1;
              throw new Error("transient cleanup error");
            }
          };
          await contextStore.setTargetResidency(ref, "suspended");
          contextStore.publishLeaseLoss(ref);
          // Step fake time forward in bounded increments until all retries execute and clean up.
          for (let step = 0; step < 8; step += 1) {
            await vi.advanceTimersByTimeAsync(step === 0 ? 0 : 10_000);
            if ((await manager.getContextStatus(ref)) === null) break;
          }
          expect(remainingFailures).toBe(0);
          expect(fake.calls.filter((c) => c === "stop").length).toBe(
            failureCount + 1,
          );
          expect(await manager.getContextStatus(ref)).toBeNull();
        } finally {
          await manager.close();
          vi.useRealTimers();
        }
      }),
      { numRuns: 8 },
    );
  });

  it("restoreRecentlyUsedContexts cleans up both ready subscriptions and AbortSignal listeners on drain or abort (executor-restart-restore-listener-cleanup)", async () => {
    const keyStateArb = fc.constantFrom<
      "restored" | "offline" | "ineligible" | "runtime_unavailable" | "conflict"
    >("restored", "offline", "ineligible", "runtime_unavailable", "conflict");

    await fc.assert(
      fc.asyncProperty(
        fc.array(keyStateArb, { minLength: 1, maxLength: 6 }),
        fc.boolean(),
        async (states, abortInsteadOfReady) => {
          const keys = states.map((_, idx) =>
            encodeExecutionContextRef({
              kind: "meta",
              agentId: "agent-1",
              roomId: `room-${idx}`,
            }),
          );
          const readyListeners = new Set<(computerId: string) => void>();
          const controller = new AbortController();
          const addSpy = vi.spyOn(controller.signal, "addEventListener");
          const removeSpy = vi.spyOn(controller.signal, "removeEventListener");

          let computerOnline = false;
          let runtimeReady = false;
          const stateByKey = new Map(keys.map((k, i) => [k, states[i]!]));
          const runtimeUnavailableErr = new Error("runtime_unavailable");
          const conflictErr = new TeamHubRuntimeStateError(
            409,
            "conflict",
            "AGENT_RUNTIME_CONFLICT",
          );

          const deps: RestartRestoreDeps = {
            listRecentlyUsed: async () => keys,
            admit: async (target): Promise<RestartRestoreAdmission> => {
              const kind = stateByKey.get(encodeExecutionContextRef(target));
              if (kind === "ineligible") return { status: "ineligible" };
              if (kind === "offline" && !computerOnline) {
                return { status: "offline", computerId: "comp-1" };
              }
              return { status: "eligible", computerId: "comp-1" };
            },
            restore: async (target) => {
              const kind = stateByKey.get(encodeExecutionContextRef(target));
              if (kind === "conflict") {
                return { status: "failed", error: conflictErr };
              }
              if (kind === "runtime_unavailable" && !runtimeReady) {
                return { status: "failed", error: runtimeUnavailableErr };
              }
              return { status: "restored" };
            },
            isRecoverableFailure: () => false,
            isRuntimeUnavailableFailure: (err) => err === runtimeUnavailableErr,
            isIneligibleFailure: (err) => err === conflictErr,
            subscribeLocalComputerReady: (listener) => {
              readyListeners.add(listener);
              return () => readyListeners.delete(listener);
            },
            logger: silentLogger,
            signal: controller.signal,
            retryDelayMs: 0,
            runtimeUnavailableInitialDelayMs: 60_000,
          };

          const running = restoreRecentlyUsedContexts(deps);
          const hasOffline = states.includes("offline");
          const hasRuntimeUnavailable = states.includes("runtime_unavailable");

          if (hasRuntimeUnavailable) {
            await vi.waitFor(() => expect(readyListeners.size).toBe(1));
            if (abortInsteadOfReady) {
              controller.abort();
            } else {
              computerOnline = true;
              runtimeReady = true;
              for (const fn of [...readyListeners]) fn("comp-1");
            }
          }

          await running;

          if (hasOffline && !computerOnline && !controller.signal.aborted) {
            if (abortInsteadOfReady) {
              controller.abort();
            } else {
              computerOnline = true;
              runtimeReady = true;
              for (const fn of [...readyListeners]) fn("comp-1");
            }
          }

          await vi.waitFor(() => {
            expect(readyListeners.size).toBe(0);
            const adds = addSpy.mock.calls.filter(
              ([t]) => t === "abort",
            ).length;
            const removes = removeSpy.mock.calls.filter(
              ([t]) => t === "abort",
            ).length;
            expect(removes).toBe(adds);
          });
          addSpy.mockRestore();
          removeSpy.mockRestore();
        },
      ),
      { numRuns: 24 },
    );
  });

  it("createTeamHubRuntimeStateClient removes all abort listeners across succeeding, failing, and aborted request waves (executor-runtime-state-client-abort-listener-cleanup)", async () => {
    const outcomeArb = fc.constantFrom<"ok" | "http_404" | "network_error">(
      "ok",
      "http_404",
      "network_error",
    );

    await fc.assert(
      fc.asyncProperty(
        fc.array(outcomeArb, { minLength: 1, maxLength: 6 }),
        async (outcomes) => {
          let currentOutcome: "ok" | "http_404" | "network_error" = "ok";
          const client = createTeamHubRuntimeStateClient({
            baseUrl: "https://teamhub.example.test",
            serviceToken: "service-token",
            fetch: async () => {
              if (currentOutcome === "network_error") {
                throw new TypeError("connection reset");
              }
              if (currentOutcome === "http_404") {
                return new Response(
                  JSON.stringify({
                    error: { code: "NOT_FOUND", message: "missing" },
                  }),
                  {
                    status: 404,
                    headers: { "content-type": "application/json" },
                  },
                );
              }
              return new Response(
                JSON.stringify({
                  context_key: "ctx-1",
                  ref: { kind: "meta", agent_id: "a1", room_id: "r1" },
                  tenant_id: "t1",
                  agent_actor_id: "actor-1",
                  target_residency: "active",
                  state_revision: "1",
                  next_input_sequence: "0",
                }),
                {
                  status: 200,
                  headers: { "content-type": "application/json" },
                },
              );
            },
            sleep: async () => undefined,
          });

          const caller = new AbortController();
          const addSpy = vi.spyOn(AbortSignal.prototype, "addEventListener");
          const removeSpy = vi.spyOn(
            AbortSignal.prototype,
            "removeEventListener",
          );
          try {
            for (const kind of outcomes) {
              currentOutcome = kind;
              const req = client.getContext("ctx-1", caller.signal);
              if (kind === "ok") {
                await expect(req).resolves.toMatchObject({
                  context_key: "ctx-1",
                });
              } else {
                await expect(req).rejects.toThrow();
              }
            }
            const adds = addSpy.mock.calls.filter(
              ([t]) => t === "abort",
            ).length;
            const removes = removeSpy.mock.calls.filter(
              ([t]) => t === "abort",
            ).length;
            expect(adds).toBeGreaterThanOrEqual(outcomes.length);
            expect(removes).toBe(adds);
          } finally {
            addSpy.mockRestore();
            removeSpy.mockRestore();
          }
        },
      ),
      { numRuns: 20 },
    );
  });

  it("createAgentIdentityHttpResolver classifies mid-body TimeoutError/AbortError/TypeError as transient (bb6c94fc8)", async () => {
    const errorKindArb = fc.constantFrom<
      "TimeoutError" | "AbortError" | "TypeError"
    >("TimeoutError", "AbortError", "TypeError");

    await fc.assert(
      fc.asyncProperty(
        safeIdArb,
        errorKindArb,
        fc.string({ minLength: 1, maxLength: 32 }),
        async (agentId, errorKind, detail) => {
          const bodyErr =
            errorKind === "TypeError"
              ? new TypeError(detail)
              : new DOMException(detail, errorKind);
          const resolver = createAgentIdentityHttpResolver({
            baseUrl: "https://teamhub.example.test",
            serviceToken: "service-token",
            fetch: async () =>
              ({
                ok: true,
                status: 200,
                text: async () => {
                  throw bodyErr;
                },
              }) as unknown as Response,
          });
          await expect(resolver.resolveIdentity(agentId)).rejects.toMatchObject(
            {
              name: "AgentIdentityHttpError",
              kind: "transient",
              status: 200,
            } satisfies Partial<AgentIdentityHttpError>,
          );
        },
      ),
      { numRuns: 24 },
    );
  });

  it("createLocalContextRuntimeBackend aborts in-flight external MCP relay resolution on deactivate() without registering leaked relays (bb6c94fc8)", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 3 }),
        safeIdArb,
        async (serverCount, runId) => {
          let abortedCount = 0;
          const firstFetchStarted = new Deferred<void>();
          const fetchSpy = vi
            .spyOn(globalThis, "fetch")
            .mockImplementation(async (_input, init) => {
              firstFetchStarted.resolve();
              return new Promise<Response>((_resolve, reject) => {
                init?.signal?.addEventListener(
                  "abort",
                  () => {
                    abortedCount += 1;
                    reject(
                      init.signal?.reason ??
                        new DOMException("aborted", "AbortError"),
                    );
                  },
                  { once: true },
                );
              });
            });

          try {
            const relay = {
              register: vi.fn(),
              rebind: vi.fn(),
              revoke: vi.fn(),
            };
            const viewContent: ContextViewContent = {
              async snapshot() {
                return {
                  viewDigest: "a".repeat(64),
                  release: () => undefined,
                };
              },
              publishMedia: () => ({
                sha256: "0".repeat(64),
                release: () => undefined,
              }),
              contentUrl: () =>
                "https://agent.example/v1/context-content/token",
              handle: async () => new Response(null, { status: 404 }),
            };
            const backend = createLocalContextRuntimeBackend({
              gateway: {
                requireLocalPlacement: () => ({
                  id: "codex-default",
                  label: "Codex default",
                }),
                ensureReadyLocalAgentRunner: async () => 1,
                readReadyLocalAgentRunnerRevision: () => 1,
                async startOperation() {
                  throw new Error("should not reach startOperation");
                },
              },
              teamhubFiles: {
                baseUrl: "http://teamhub.test",
                serviceToken: "service-token",
              },
              contextViewContent: viewContent,
              mcpRelay: relay,
            });

            const ref: ExecutionContextRef = {
              kind: "meta",
              agentId: "agent-1",
              roomId: "room-1",
            };
            const contextKey = encodeExecutionContextRef(ref);
            const activation = await backend.activate({
              ref,
              tenantId: "tenant-1",
              actorId: "actor-1",
              runtimeInstanceKey: contextKey,
              viewPlan: {
                ref,
                contextKey,
                mappings: [],
              },
              agent: { name: "Bot", instructions: "Test." },
              runtime: {
                type: "local",
                model: "codex-default",
                placement: {
                  type: "local",
                  tenantId: "tenant-1",
                  ownerActorId: "owner-1",
                  computerId: "comp-1",
                  runtimeType: "codex",
                  workspaceGrantId: "grant-1",
                  assignmentRevision: 1,
                },
              },
              resources: {
                skills: [],
                mcpServers: Array.from({ length: serverCount }, (_, idx) => ({
                  mcpId: `mcp-${idx}`,
                  name: `ext-${idx}`,
                  transport: "streamable_http" as const,
                  url: `https://mcp-${idx}.example/v1`,
                  allowedTools: [],
                  manifestVersion: "1",
                  hasCredentials: true,
                })),
              },
              signal: new AbortController().signal,
              logger: silentLogger,
            });

            const session = await activation.provider.createSession(
              activation.sessionSpec,
            );
            activation.setActiveRunContext({ runId, sourceInboxIds: [] });
            const running = activation.provider
              .startRun(
                session,
                { type: "text", text: "hi" },
                { runContext: { executionRunRef: runId, sourceInboxIds: [] } },
              )
              .catch(() => undefined);

            await firstFetchStarted.promise;
            await activation.deactivate();
            await running;

            expect(abortedCount).toBeGreaterThanOrEqual(1);
            expect(relay.register).not.toHaveBeenCalled();
          } finally {
            fetchSpy.mockRestore();
          }
        },
      ),
      { numRuns: 8 },
    );
  });
});
