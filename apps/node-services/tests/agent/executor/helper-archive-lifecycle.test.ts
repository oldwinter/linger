import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTeamHubGhostStore } from "../../../src/agent/executor/ghost-store.js";
import { TeamHubRuntimeStateError } from "../../../src/agent/executor/teamhub-runtime-state-client.js";
import type {
  RuntimeConfigSnapshot,
  TeamHubRuntimeStateClient,
} from "../../../src/agent/executor/teamhub-runtime-state-client.js";
import { assembleExecutionContextDeveloperInstructions } from "../../../src/agent/agent-features/context-instructions/context-instructions.js";
import { createAgentManagerHttpServer } from "../../../src/agent/executor/http/agent-manager-http-server.js";
import type {
  AgentDeletionOptions,
  AgentManagerApi,
} from "../../../src/agent/executor/agent-manager-api.js";
import type { Ghost } from "../../../src/agent/executor/ghost.js";
import type { LocalRuntimeSettings } from "../../../src/agent/runtime-settings.js";
import type { LocalAgentRunnerManagement } from "../../../src/agent/runner-gateway/local-computer-management.js";
import {
  runAgentSuspendTeardown,
  type AgentTeardownRuntime,
} from "../../../src/agent/executor/agent-lifecycle-teardown.js";
import {
  encodeExecutionContextRef,
  type ExecutionContextRecord,
  type ExecutionContextRef,
} from "../../../src/agent/executor/context-ref.js";
import { TeamHubExecutionContextStore } from "../../../src/agent/executor/context-store.js";
import { createTeamHubContextRuntimeState } from "../../../src/agent/executor/context-runtime-state.js";
import { ExecutorRegistry } from "../../../src/agent/executor/registry.js";
import { createBuiltinAgentFeatures } from "../../../src/agent/agent-features/builtin.js";
import {
  isRecoverableContextRestoreFailure,
  resolveContextRestoreMaxRetryAttempts,
  resolveContextRestoreRetryDelayMs,
  shouldSuspendContextRestoreFailure,
} from "../../../src/agent/executor/application.js";
import type { ContextRuntimeActivator } from "../../../src/agent/executor/activation.js";
import type { AgentProvider } from "../../../src/agent/executor/provider.js";
import type { AgentLogger } from "../../../src/agent/observability/agent-log.js";
import { LocalComputerOfflineError } from "../../../src/agent/runner-gateway/local-computer-management.js";
import { createInMemoryTeamHubRuntimeState } from "../test-support/teamhub-runtime-state-client.js";

const sampleSnapshot = (agentId: string): RuntimeConfigSnapshot => ({
  agent_id: agentId,
  actor_id: "actor_helper_1",
  tenant_id: "tenant_1",
  agent: {
    name: "Release Helper",
    instructions: "Help coordinate releases cleanly.",
  },
  configuration_revision: "3",
  runtime_configuration_revision: "2",
  permission_review: false,
  content_hash: "a".repeat(64),
  runtime: {
    type: "local",
    model: "gpt-5",
    placement: {
      tenant_id: "tenant_1",
      owner_actor_id: "actor_alice",
      computer_id: "comp_1",
      runtime_type: "codex",
      workspace_grant_id: "wg_1",
      assignment_revision: "1",
    },
  },
  resources: {
    skills: [],
    mcp_servers: [],
  },
});

const parseRuntime = (): LocalRuntimeSettings => ({
  type: "local",
  model: "gpt-5",
  placement: {
    type: "local",
    tenantId: "tenant_1",
    ownerActorId: "actor_alice",
    computerId: "comp_1",
    runtimeType: "codex",
    workspaceGrantId: "wg_1",
    assignmentRevision: 1,
  },
});

describe("Helper archive lifecycle and prompt context", () => {
  it("evicts cached Ghost on archive 404 and restores it cleanly when TeamHub returns 200 again", async () => {
    let archived = false;
    const getConfig = vi.fn(async (agentId: string) => {
      if (archived) {
        throw new TeamHubRuntimeStateError(404, "not_found", "archived", false);
      }
      return sampleSnapshot(agentId);
    });
    const getDeletionSnapshot = vi.fn(async () => {
      throw new TeamHubRuntimeStateError(
        404,
        "not_found",
        "not revoked",
        false,
      );
    });
    const client = {
      getConfig,
      getDeletionSnapshot,
    } as unknown as TeamHubRuntimeStateClient;

    const store = createTeamHubGhostStore({
      client,
      listAgentIds: async () => ["agent_helper_1"],
      parseRuntime,
    });

    const initial = await store.get("agent_helper_1");
    expect(initial?.agent.name).toBe("Release Helper");

    archived = true;
    await expect(store.refresh?.("agent_helper_1")).rejects.toThrow();
    expect(await store.get("agent_helper_1")).toBeNull();
    expect(await store.getDeletionIdentity?.("agent_helper_1")).toBeNull();

    archived = false;
    await store.refresh?.("agent_helper_1");
    const restored = await store.get("agent_helper_1");
    expect(restored?.agent.name).toBe("Release Helper");
  });

  it("routes inactive registration notifications to deactivateInactiveAgent without calling deleteAgent", async () => {
    const deactivated: string[] = [];
    const deleted: string[] = [];
    const finalizedRunners: string[] = [];

    const api: AgentManagerApi<LocalRuntimeSettings> = {
      cancelLocalRun: async () => "not_found",
      getGhost: async () => null,
      refreshAgent: async () => null,
      deleteAgent: async (agentId: string) => {
        deleted.push(agentId);
        return "deleted";
      },
      deactivateInactiveAgent: async (
        agentId: string,
        options?: AgentDeletionOptions,
      ) => {
        deactivated.push(agentId);
        await options?.beforeIdentityRemoval?.();
        return "suspended";
      },
    };

    const runnerManagement = {
      noteAgentPlacement: vi.fn(async () => undefined),
      finalizeDeletedLocalAgentRunner: vi.fn(async (agentId: string) => {
        finalizedRunners.push(agentId);
      }),
    } as unknown as LocalAgentRunnerManagement;

    const handle = createAgentManagerHttpServer({
      api,
      host: "127.0.0.1",
      port: 0,
      serviceToken: "secret-token",
      localComputerManagement: runnerManagement,
    });
    const address = await handle.start();
    try {
      const response = await fetch(
        `http://${address.host}:${address.port}/v1/agents/agent_archived_1/registration-changes`,
        {
          method: "POST",
          headers: { authorization: "Bearer secret-token" },
        },
      );
      expect(response.status).toBe(204);
      expect(deactivated).toEqual(["agent_archived_1"]);
      expect(deleted).toEqual([]);
      expect(finalizedRunners).toContain("agent_archived_1");
    } finally {
      await handle.close();
    }
  });

  it("keeps legacy Agent instructions unchanged and renders structured <helper-context> when configured", () => {
    const legacy = assembleExecutionContextDeveloperInstructions({
      contextKind: "meta",
      roomId: "room_1",
      roomKind: "direct",
      agentName: "Legacy Helper",
      agentActorId: "actor_legacy",
      agentType: "general",
      sponsor: { actorId: "actor_alice", displayName: "Alice" },
      connectedApps: false,
      connectedAppKeys: [],
      connectableAppKeys: [],
      instructionTier: "compact",
    });
    expect(legacy.dynamic ?? "").not.toContain("<helper-context>");

    const configured = assembleExecutionContextDeveloperInstructions({
      contextKind: "meta",
      roomId: "room_1",
      roomKind: "direct",
      agentName: "Handbook QA",
      agentActorId: "actor_qa",
      agentType: "general",
      sponsor: { actorId: "actor_alice", displayName: "Alice" },
      helperPurpose: "on_demand_qa",
      helperRule: "Answer using attached references only.",
      knowledgeSources: [
        {
          id: "aks_1",
          sourceKind: "note",
          title: "Release policy",
          provenanceLabel: "From Launch Helper",
          excerpt: "Tag releases only after smoke tests pass.",
        },
      ],
      connectedApps: false,
      connectedAppKeys: [],
      connectableAppKeys: [],
      instructionTier: "compact",
    });
    expect(configured.static).toBe(legacy.static);
    expect(configured.dynamic).toContain("<helper-context>");
    expect(configured.dynamic).toContain('"purpose":"on_demand_qa"');
    expect(configured.dynamic).toContain(
      '"guideline":"Answer using attached references only."',
    );
    expect(configured.dynamic).toContain('"title":"Release policy"');
  });

  it("exposes Ghost type compatibility on refresh when Helper returns active", async () => {
    const noted: Array<{ agentId: string; computerId: string }> = [];
    const activeGhost: Ghost<LocalRuntimeSettings> = {
      agentId: "agent_restored_1",
      actorId: "actor_restored_1",
      tenantId: "tenant_1",
      revision: "4",
      agent: { name: "Restored Helper", instructions: "Help." },
      runtime: parseRuntime(),
      resources: { skills: [], mcpServers: [] },
    };
    const api: AgentManagerApi<LocalRuntimeSettings> = {
      cancelLocalRun: async () => "not_found",
      getGhost: async () => activeGhost,
      refreshAgent: async () => activeGhost,
      deleteAgent: async () => "not_found",
      deactivateInactiveAgent: async () => "not_found",
    };
    const runnerManagement = {
      noteAgentPlacement: vi.fn(async (agentId: string, computerId: string) => {
        noted.push({ agentId, computerId });
      }),
      finalizeDeletedLocalAgentRunner: vi.fn(async () => undefined),
    } as unknown as LocalAgentRunnerManagement;

    const handle = createAgentManagerHttpServer({
      api,
      host: "127.0.0.1",
      port: 0,
      serviceToken: "secret-token",
      localComputerManagement: runnerManagement,
    });
    const address = await handle.start();
    try {
      const response = await fetch(
        `http://${address.host}:${address.port}/v1/agents/agent_restored_1/registration-changes`,
        {
          method: "POST",
          headers: { authorization: "Bearer secret-token" },
        },
      );
      expect(response.status).toBe(204);
      expect(noted).toEqual([
        { agentId: "agent_restored_1", computerId: "comp_1" },
      ]);
    } finally {
      await handle.close();
    }
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("enumerates unmaterialized contexts, clears restore retry timers and all four context metadata maps on suspend, and stays idempotent on duplicate archive", async () => {
    const archivedAgentId = "agent_helper_suspend";
    const siblingAgentId = "agent_helper_sibling";
    const storedRef: ExecutionContextRef = {
      kind: "meta",
      agentId: archivedAgentId,
      roomId: "room_direct_1",
    };
    const metaOnlyRef: ExecutionContextRef = {
      kind: "meta",
      agentId: archivedAgentId,
      roomId: "room_pending_hint",
    };
    const siblingRef: ExecutionContextRef = {
      kind: "meta",
      agentId: siblingAgentId,
      roomId: "room_shared_1",
    };
    const storedKey = encodeExecutionContextRef(storedRef);
    const metaOnlyKey = encodeExecutionContextRef(metaOnlyRef);
    const siblingKey = encodeExecutionContextRef(siblingRef);

    let storedRecords: ExecutionContextRecord[] = [
      {
        ref: storedRef,
        roomKind: "direct",
        targetResidency: "active",
      },
    ];
    let ghostPresent = true;

    const listByAgent = vi.fn(async (id: string) =>
      storedRecords.filter((record) => record.ref.agentId === id),
    );
    const evictByAgent = vi.fn(async (id: string) => {
      const before = storedRecords.length;
      storedRecords = storedRecords.filter(
        (record) => record.ref.agentId !== id,
      );
      return before - storedRecords.length;
    });
    const removeByAgent = vi.fn(async () => 0);
    const clearRestoreRetry = vi.fn();
    const clearIdentityRetryTimer = vi.fn();
    const clearDetachedMaintenanceTimers = vi.fn();

    const runtime: AgentTeardownRuntime<LocalRuntimeSettings> = {
      deletingAgents: new Set(),
      ghostStore: {
        get: async () => null,
        list: async () => [],
        insert: async () => {
          throw new Error("unused");
        },
        setActorId: async () => "not_found",
        remove: async () => {
          if (!ghostPresent) return "not_found";
          ghostPresent = false;
          return "removed";
        },
        close: async () => undefined,
      },
      contextStore: {
        ensure: async () => {
          throw new Error("unused");
        },
        get: async () => null,
        list: async () => storedRecords,
        listByAgent,
        setTargetResidency: async () => "not_found",
        remove: async () => "not_found",
        removeByAgent,
        evictByAgent,
        close: async () => undefined,
      },
      contextPromises: new Map(),
      contexts: new Map(), // Unmaterialized: not present in runtime.contexts
      unboundStopAttempts: new Map([
        [storedKey, 2],
        [siblingKey, 1],
      ]),
      heldWakes: new Map([
        [storedKey, new Set(["message"])],
        [metaOnlyKey, new Set(["message"])],
        [siblingKey, new Set(["message"])],
      ]),
      bootstrapHints: new Map([
        [storedKey, { hint: "archived" }],
        [metaOnlyKey, { hint: "meta-only" }],
        [siblingKey, { hint: "sibling" }],
      ]),
      lazyRestoreReasons: new Map([
        [storedKey, "restart"],
        [metaOnlyKey, "unused_preparation"],
        [siblingKey, "restart"],
      ]),
      preparationContextKeys: new Set([storedKey, metaOnlyKey, siblingKey]),
      terminalContextKeys: new Set([storedKey, metaOnlyKey, siblingKey]),
      terminalContextStops: new Map(),
      identityPromises: new Map(),
      resolvedIdentities: new Map(),
      identityRetryAttempts: new Map(),
      identityResolutionStartedAt: new Map(),
      identityTerminalFailures: new Map(),
      clearIdentityRetryTimer,
      clearDetachedMaintenanceTimers,
      clearRestoreRetry,
    };

    const first = await runAgentSuspendTeardown(runtime, archivedAgentId, {});
    expect(first).toBe("suspended");
    expect(listByAgent).toHaveBeenCalledWith(archivedAgentId);
    expect(evictByAgent).toHaveBeenCalledWith(archivedAgentId);
    expect(removeByAgent).not.toHaveBeenCalled();
    expect(clearRestoreRetry).toHaveBeenCalledWith(storedRef);
    expect(clearRestoreRetry).toHaveBeenCalledWith(metaOnlyRef);
    expect(clearRestoreRetry).not.toHaveBeenCalledWith(siblingRef);

    for (const key of [storedKey, metaOnlyKey]) {
      expect(runtime.bootstrapHints.has(key)).toBe(false);
      expect(runtime.lazyRestoreReasons.has(key)).toBe(false);
      expect(runtime.preparationContextKeys.has(key)).toBe(false);
      expect(runtime.terminalContextKeys.has(key)).toBe(false);
      expect(runtime.unboundStopAttempts.has(key)).toBe(false);
      expect(runtime.heldWakes?.has(key)).toBe(false);
    }
    expect(runtime.bootstrapHints.has(siblingKey)).toBe(true);
    expect(runtime.lazyRestoreReasons.has(siblingKey)).toBe(true);
    expect(runtime.preparationContextKeys.has(siblingKey)).toBe(true);
    expect(runtime.terminalContextKeys.has(siblingKey)).toBe(true);
    expect(runtime.unboundStopAttempts.has(siblingKey)).toBe(true);
    expect(runtime.heldWakes?.has(siblingKey)).toBe(true);

    // Duplicate archive is safe and reports not_found once already evicted.
    const second = await runAgentSuspendTeardown(runtime, archivedAgentId, {});
    expect(second).toBe("not_found");
  });

  it("coalesces concurrent archive deactivations, cancels deferred restore retries for unmaterialized contexts, and preserves readable history after restore", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.stubEnv("AGENT_LOG_LEVEL", "off");

    const agentId = "agent_helper_concurrent";
    const ref: ExecutionContextRef = {
      kind: "meta",
      agentId,
      roomId: "room_helper_history",
    };
    const wireRef = {
      kind: "meta" as const,
      agent_id: ref.agentId,
      room_id: ref.roomId,
    };
    const contextKey = encodeExecutionContextRef(ref);

    const memory = createInMemoryTeamHubRuntimeState();
    const snapshot = sampleSnapshot(agentId);
    memory.putConfig(snapshot);
    await memory.client.ensureContext({
      ref: wireRef,
      target_residency: "active",
    });
    const seedState = await createTeamHubContextRuntimeState({
      client: memory.client,
      ref,
      configurationRevision: "3",
      providerKind: "codex",
    });
    await seedState.setRuntimeSession({
      threadId: "thread_preserved_before_archive",
    });
    await seedState.close();
    memory.putWorkState(wireRef, {
      has_pending_work: true,
      has_queued_runs: true,
    });
    memory.client.claimRun = vi.fn(async () => ({ claimed: false as const }));
    const deleteContextSpy = vi.fn(async () => ({ deleted: true }));
    memory.client.deleteContext = deleteContextSpy;

    let archived = false;
    const baseGetConfig = memory.client.getConfig.bind(memory.client);
    memory.client.getConfig = vi.fn(async (id: string, rev?: string) => {
      if (archived && id === agentId) {
        throw new TeamHubRuntimeStateError(404, "not_found", "archived", false);
      }
      return baseGetConfig(id, rev);
    });
    memory.client.getDeletionSnapshot = vi.fn(async () => {
      throw new TeamHubRuntimeStateError(
        404,
        "not_found",
        "not revoked",
        false,
      );
    });

    const contextStore = new TeamHubExecutionContextStore({
      client: memory.client,
    });
    const startup = await contextStore.start();
    for (const key of startup.waitingContextKeys) {
      await contextStore.claimByKey(key);
    }

    const ghostStore = createTeamHubGhostStore({
      client: memory.client,
      listAgentIds: async () => (archived ? [] : [agentId]),
      parseRuntime,
    });
    expect(await ghostStore.get(agentId)).not.toBeNull();

    let failActivation = true;
    const provider: AgentProvider = {
      async createSession() {
        throw new Error("unexpected createSession");
      },
      async resumeSession() {
        throw new Error("unexpected resumeSession");
      },
      async startRun() {
        throw new Error("unexpected startRun");
      },
      async steer() {
        throw new Error("unexpected steer");
      },
      async inspectHistory(session) {
        const threadId =
          typeof session === "object" &&
          session !== null &&
          "threadId" in session
            ? String((session as { readonly threadId: unknown }).threadId)
            : "";
        return {
          status: "available",
          providerKind: "codex",
          source: "codex_rollout",
          snapshot: {
            id: "snap_preserved_1",
            threadId,
            capturedAt: "2026-12-13T00:00:00Z",
            recordCount: 1,
            tailState: "clean",
          },
          instructions: {
            status: "unavailable",
            source: "codex_rollout",
            reason: "not inspected in test",
            blocks: [],
          },
          records: [
            {
              ordinal: 1,
              category: "message",
              nativeType: "message",
              role: "user",
              nativeRecord: { text: "Preserved pre-archive discussion" },
              redactedFields: [],
            },
          ],
        };
      },
      async close() {},
    };
    const activateSpy = vi.fn(async () => {
      if (failActivation) {
        throw new LocalComputerOfflineError("comp_1");
      }
      return {
        ref,
        provider,
        runtimeName: "test",
        runtimeSession: { threadId: "thread_preserved_before_archive" },
        sessionSpec: {
          workingDirectory: "/workspace",
          threadName: "Restored",
          sandboxMode: "workspace-write" as const,
          resources: { mcpServers: [] },
        },
        setActiveRunContext() {},
        async deactivate() {
          await provider.close();
        },
      };
    });
    const activator: ContextRuntimeActivator<LocalRuntimeSettings> = {
      activate: activateSpy,
    };
    const logger: AgentLogger = {
      log: () => undefined,
      child: () => logger,
    };

    const manager = new ExecutorRegistry<LocalRuntimeSettings>({
      ghostStore,
      contextStore,
      identityResolver: {
        async resolveIdentity() {
          return {
            actorId: "actor_helper_1",
            agentType: "general",
            sponsor: { actorId: "actor_alice", displayName: "Alice" },
          };
        },
      },
      executorServices: {
        activator,
        stateFactory: (input) =>
          createTeamHubContextRuntimeState({
            client: memory.client,
            ref: input.ref,
            configurationRevision: input.configurationRevision,
            providerKind: "codex",
          }),
      },
      features: createBuiltinAgentFeatures({
        services: { logger },
      }),
      restoreRecovery: {
        isRecoverable: isRecoverableContextRestoreFailure,
        shouldSuspend: shouldSuspendContextRestoreFailure,
        retryDelayMs: resolveContextRestoreRetryDelayMs,
        maxRetryAttempts: resolveContextRestoreMaxRetryAttempts,
      },
    });

    try {
      // Trigger restore while Computer is offline: activation fails transiently
      // and schedules a deferred restore retry timer for the unmaterialized context.
      await manager.restore();
      await nextTurn();
      expect(activateSpy).toHaveBeenCalledTimes(1);

      // Archive the Helper with two concurrent deactivateInactiveAgent calls.
      archived = true;
      let releaseBeforeRemoval!: () => void;
      const beforeRemovalGate = new Promise<void>((resolve) => {
        releaseBeforeRemoval = resolve;
      });
      const beforeIdentityRemoval = vi.fn(async () => {
        await beforeRemovalGate;
      });

      const firstDeactivation = manager.deactivateInactiveAgent(agentId, {
        beforeIdentityRemoval,
      });
      const secondDeactivation = manager.deactivateInactiveAgent(agentId, {
        beforeIdentityRemoval,
      });
      await nextTurn();
      releaseBeforeRemoval();

      const [r1, r2] = await Promise.all([
        firstDeactivation,
        secondDeactivation,
      ]);
      expect(r1).toBe("suspended");
      expect(r2).toBe("suspended");
      expect(beforeIdentityRemoval).toHaveBeenCalledTimes(1);
      expect(deleteContextSpy).not.toHaveBeenCalled();

      // Duplicate archive after suspend is a clean no-op ("not_found").
      const r3 = await manager.deactivateInactiveAgent(agentId, {});
      expect(r3).toBe("not_found");

      // Advance fake timers well beyond any restore retry delay: the deferred
      // retry timer must have been cancelled and must NOT attempt activation.
      failActivation = false;
      await vi.advanceTimersByTimeAsync(120_000);
      await nextTurn();
      expect(activateSpy).toHaveBeenCalledTimes(1);

      // Restore the Helper: TeamHub still holds the persisted context, session, and history.
      archived = false;
      await ghostStore.refresh?.(agentId);
      expect(await ghostStore.get(agentId)).not.toBeNull();
      const persistedContext = await memory.client.getContext(contextKey);
      expect(persistedContext.context_key).toBe(contextKey);
      const persistedSession = await memory.client.getSession(contextKey);
      expect(persistedSession.available).toBe(true);
      if (persistedSession.available && persistedSession.session) {
        expect(persistedSession.session.thread_id).toBe(
          "thread_preserved_before_archive",
        );
      }
      const rebound = await contextStore.bind(ref);
      expect(rebound?.ref).toEqual(ref);

      // Re-restoring after unarchive activates cleanly with no stale unbind block
      // and inspects preserved runtime history through the restored ContextExecutor.
      await manager.restore();
      await nextTurn();
      expect(activateSpy).toHaveBeenCalledTimes(2);
      const historyInspection = await manager.inspectDebugContextHistory(ref, {
        limit: 20,
      });
      expect(historyInspection.status).toBe("available");
      if (historyInspection.status === "available") {
        expect(historyInspection.snapshot.threadId).toBe(
          "thread_preserved_before_archive",
        );
        expect(historyInspection.records[0]?.nativeRecord).toEqual({
          text: "Preserved pre-archive discussion",
        });
      }
    } finally {
      await manager.close();
      await contextStore.close();
    }
  });

  it("clears deactivateInactiveAgent deduplication state on error and serializes concurrent deleteAgent against in-flight suspend", async () => {
    vi.stubEnv("AGENT_LOG_LEVEL", "off");

    const agentId = "agent_helper_dedup_race";
    let ghostPresent = true;
    let getDeletionGate: Promise<void> | null = null;
    const removeByAgent = vi.fn(async () => 0);
    const evictByAgent = vi.fn(async () => 0);

    const ghost: Ghost<LocalRuntimeSettings> = {
      agentId,
      actorId: "actor_helper_race",
      tenantId: "tenant_1",
      revision: "1",
      agent: { name: "Race Helper", instructions: "Help." },
      runtime: parseRuntime(),
      resources: { skills: [], mcpServers: [] },
    };

    const ghostStore = {
      get: vi.fn(async (id: string) =>
        id === agentId && ghostPresent ? ghost : null,
      ),
      getDeletionIdentity: vi.fn(async () => {
        if (getDeletionGate) {
          await getDeletionGate;
        }
        return null;
      }),
      list: vi.fn(async () => (ghostPresent ? [ghost] : [])),
      insert: vi.fn(async () => {
        throw new Error("unused");
      }),
      setActorId: vi.fn(async () => "not_found" as const),
      remove: vi.fn(async (id: string) => {
        if (id !== agentId || !ghostPresent) return "not_found" as const;
        ghostPresent = false;
        return "removed" as const;
      }),
      close: vi.fn(async () => undefined),
    };

    const contextStore = {
      ensure: vi.fn(async () => {
        throw new Error("unused");
      }),
      get: vi.fn(async () => null),
      list: vi.fn(async () => []),
      listByAgent: vi.fn(async () => []),
      setTargetResidency: vi.fn(async () => "not_found" as const),
      remove: vi.fn(async () => "not_found" as const),
      removeByAgent,
      evictByAgent,
      close: vi.fn(async () => undefined),
    };

    const logger: AgentLogger = {
      log: () => undefined,
      child: () => logger,
    };
    const manager = new ExecutorRegistry<LocalRuntimeSettings>({
      ghostStore,
      contextStore,
      identityResolver: {
        async resolveIdentity() {
          return {
            actorId: "actor_helper_race",
            agentType: "general",
            sponsor: { actorId: "actor_alice", displayName: "Alice" },
          };
        },
      },
      executorServices: {
        activator: {
          activate: vi.fn(async () => {
            throw new Error("unused");
          }),
        },
        stateFactory: () => {
          throw new Error("unused");
        },
      },
      features: createBuiltinAgentFeatures({
        services: { logger },
      }),
    });

    try {
      // 1) Concurrent deactivateInactiveAgent calls deduplicate and clean up on error.
      let releaseFailure!: () => void;
      const failureGate = new Promise<void>((resolve) => {
        releaseFailure = resolve;
      });
      const failingBeforeRemoval = vi.fn(async () => {
        await failureGate;
        throw new Error("transient runner finalize failure");
      });

      const fail1 = manager.deactivateInactiveAgent(agentId, {
        beforeIdentityRemoval: failingBeforeRemoval,
      });
      const fail2 = manager.deactivateInactiveAgent(agentId, {
        beforeIdentityRemoval: failingBeforeRemoval,
      });
      await nextTurn();
      releaseFailure();

      await expect(fail1).rejects.toThrow("transient runner finalize failure");
      await expect(fail2).rejects.toThrow("transient runner finalize failure");
      expect(failingBeforeRemoval).toHaveBeenCalledTimes(1);

      // A subsequent attempt must not replay the rejected promise.
      expect(await manager.deactivateInactiveAgent(agentId, {})).toBe(
        "suspended",
      );

      // 2) Concurrent deleteAgent waits for an in-flight suspend teardown rather than overlapping.
      ghostPresent = true;
      const timeline: string[] = [];
      let releaseSuspend!: () => void;
      const suspendGate = new Promise<void>((resolve) => {
        releaseSuspend = resolve;
      });

      const suspendPromise = manager.deactivateInactiveAgent(agentId, {
        beforeIdentityRemoval: async () => {
          timeline.push("suspend:start");
          await suspendGate;
          timeline.push("suspend:end");
        },
      });
      await nextTurn();
      expect(timeline).toEqual(["suspend:start"]);

      const deletePromise = manager.deleteAgent(agentId, {
        beforeIdentityRemoval: async () => {
          timeline.push("delete:start");
        },
      });
      await nextTurn();
      // deleteAgent must wait until the in-flight suspend teardown completes.
      expect(timeline).toEqual(["suspend:start"]);
      expect(removeByAgent).not.toHaveBeenCalled();

      releaseSuspend();
      const [suspendResult, deleteResult] = await Promise.all([
        suspendPromise,
        deletePromise,
      ]);
      expect(suspendResult).toBe("suspended");
      expect(deleteResult).toBe("not_found");
      expect(timeline).toEqual(["suspend:start", "suspend:end"]);
      expect(removeByAgent).toHaveBeenCalledWith(agentId);

      // 3) If deleteAgent starts while deactivateInactiveAgent is awaiting getDeletionIdentity,
      // deactivateInactiveAgent coalesces onto the concurrent deletion without running suspend.
      ghostPresent = true;
      evictByAgent.mockClear();
      let releaseDeletionLookup!: () => void;
      getDeletionGate = new Promise<void>((resolve) => {
        releaseDeletionLookup = resolve;
      });
      let releaseDelete!: () => void;
      const deleteGate = new Promise<void>((resolve) => {
        releaseDelete = resolve;
      });

      const pendingDeactivate = manager.deactivateInactiveAgent(agentId, {});
      await nextTurn();
      const concurrentDelete = manager.deleteAgent(agentId, {
        beforeIdentityRemoval: async () => {
          await deleteGate;
        },
      });
      await nextTurn();
      releaseDeletionLookup();
      await nextTurn();
      releaseDelete();

      const [deactivateOutcome, deleteOutcome] = await Promise.all([
        pendingDeactivate,
        concurrentDelete,
      ]);
      expect(deleteOutcome).toBe("deleted");
      expect(deactivateOutcome).toBe("deleted");
      expect(evictByAgent).not.toHaveBeenCalled();
    } finally {
      await manager.close();
    }
  });
});
