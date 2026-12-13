import {
  encodeExecutionContextRef,
  type ExecutionContextRecord,
  type ExecutionContextRef,
  type ExecutionContextStore,
} from "./context-ref.js";
import type { AgentDeletionOptions } from "./agent-manager-api.js";
import type { GhostStore } from "./ghost.js";
import type { AgentId } from "./types.js";

export interface TeardownManagedContext {
  readonly ref: ExecutionContextRef;
  releaseFeatures(): Promise<void>;
  requestPermanentStop(): Promise<void>;
  stopForwardingTurnTerminals(): void;
}

export interface AgentTeardownRuntime<TRuntimeSettings> {
  readonly deletingAgents: Set<AgentId>;
  readonly ghostStore: GhostStore<TRuntimeSettings>;
  readonly contextStore: ExecutionContextStore;
  readonly contextPromises: Map<
    string,
    { readonly agentId: AgentId; readonly promise: Promise<unknown> }
  >;
  readonly contexts: Map<string, TeardownManagedContext>;
  readonly unboundStopAttempts: Map<string, unknown>;
  readonly bootstrapHints: Map<string, unknown>;
  readonly lazyRestoreReasons: Map<string, unknown>;
  readonly preparationContextKeys: Set<string>;
  readonly terminalContextKeys: Set<string>;
  readonly terminalContextStops: Map<string, Promise<void>>;
  readonly identityPromises: Map<AgentId, Promise<unknown>>;
  readonly resolvedIdentities: Map<AgentId, unknown>;
  readonly identityRetryAttempts: Map<AgentId, unknown>;
  readonly identityResolutionStartedAt: Map<AgentId, unknown>;
  readonly identityTerminalFailures: Map<AgentId, unknown>;
  readonly clearIdentityRetryTimer: (agentId: AgentId) => void;
  readonly clearDetachedMaintenanceTimers: (agentId: AgentId) => void;
  readonly clearRestoreRetry: (ref: ExecutionContextRef) => void;
}

async function stopAndClearAgentContexts<TRuntimeSettings>(
  runtime: AgentTeardownRuntime<TRuntimeSettings>,
  agentId: AgentId,
  actionLabel: "deletion" | "archive",
  contexts: readonly TeardownManagedContext[],
  extraContextKeys: readonly string[],
  beforeIdentityRemoval: (() => Promise<void>) | undefined,
  clearContextStore: () => Promise<number>,
): Promise<number> {
  await beforeIdentityRemoval?.();

  const behaviorStops = await Promise.allSettled(
    contexts.map((context) => context.releaseFeatures()),
  );
  const shellStops = await Promise.allSettled(
    contexts.map((context) => context.requestPermanentStop()),
  );
  const failures = [...behaviorStops, ...shellStops].flatMap((result) =>
    result.status === "rejected" ? [result.reason] : [],
  );
  if (failures.length > 0) {
    throw new AggregateError(
      failures,
      `Agent "${agentId}" ${actionLabel} failed to stop all Execution Contexts`,
    );
  }
  for (const context of contexts) {
    context.stopForwardingTurnTerminals();
  }

  const clearedCount = await clearContextStore();
  const keysToClear = new Set<string>(extraContextKeys);
  for (const context of contexts) {
    keysToClear.add(encodeExecutionContextRef(context.ref));
  }
  for (const key of keysToClear) {
    runtime.contexts.delete(key);
    runtime.unboundStopAttempts.delete(key);
    runtime.bootstrapHints.delete(key);
    runtime.lazyRestoreReasons.delete(key);
    runtime.preparationContextKeys.delete(key);
    runtime.terminalContextKeys.delete(key);
    runtime.terminalContextStops.delete(key);
  }

  const pendingIdentity = runtime.identityPromises.get(agentId);
  if (pendingIdentity) {
    await Promise.allSettled([pendingIdentity]);
  }
  runtime.identityPromises.delete(agentId);
  runtime.resolvedIdentities.delete(agentId);
  runtime.identityRetryAttempts.delete(agentId);
  runtime.identityResolutionStartedAt.delete(agentId);
  runtime.identityTerminalFailures.delete(agentId);
  return clearedCount;
}

export async function runAgentDeleteTeardown<TRuntimeSettings>(
  runtime: AgentTeardownRuntime<TRuntimeSettings>,
  agentId: AgentId,
  options: AgentDeletionOptions,
): Promise<"deleted" | "not_found"> {
  const ghost = await runtime.ghostStore.get(agentId);
  const deletionIdentity = ghost
    ? null
    : await runtime.ghostStore.getDeletionIdentity?.(agentId);
  const cleanupIdentity = ghost ?? deletionIdentity;

  runtime.deletingAgents.add(agentId);
  try {
    runtime.clearIdentityRetryTimer(agentId);
    runtime.clearDetachedMaintenanceTimers(agentId);
    const storedRecords: readonly ExecutionContextRecord[] =
      await runtime.contextStore.listByAgent(agentId);
    if (deletionIdentity) {
      const expectedKeys = new Set(
        deletionIdentity.contextRefs.map(encodeExecutionContextRef),
      );
      if (
        deletionIdentity.agentId !== agentId ||
        expectedKeys.size !== storedRecords.length ||
        storedRecords.some(
          ({ ref }) => !expectedKeys.has(encodeExecutionContextRef(ref)),
        )
      ) {
        throw new Error("Agent deletion identity has changed Contexts");
      }
    }
    for (const record of storedRecords) {
      runtime.clearRestoreRetry(record.ref);
    }
    await Promise.allSettled(
      [...runtime.contextPromises.values()]
        .filter((pending) => pending.agentId === agentId)
        .map(({ promise }) => promise),
    );
    await Promise.allSettled(
      storedRecords.flatMap((record) => {
        const operation = runtime.terminalContextStops.get(
          encodeExecutionContextRef(record.ref),
        );
        return operation ? [operation] : [];
      }),
    );
    const contexts = [...runtime.contexts.values()].filter(
      (context) => context.ref.agentId === agentId,
    );
    await stopAndClearAgentContexts(
      runtime,
      agentId,
      "deletion",
      contexts,
      storedRecords.map((record) => encodeExecutionContextRef(record.ref)),
      cleanupIdentity ? options.beforeIdentityRemoval : undefined,
      async () => {
        await runtime.contextStore.removeByAgent(agentId);
        return storedRecords.length;
      },
    );
    if (!cleanupIdentity) return "not_found";
    return (await runtime.ghostStore.remove(agentId)) === "removed" ||
      deletionIdentity
      ? "deleted"
      : "not_found";
  } finally {
    runtime.deletingAgents.delete(agentId);
  }
}

export async function runAgentSuspendTeardown<TRuntimeSettings>(
  runtime: AgentTeardownRuntime<TRuntimeSettings>,
  agentId: AgentId,
  options: AgentDeletionOptions,
): Promise<"suspended" | "not_found"> {
  runtime.deletingAgents.add(agentId);
  try {
    runtime.clearIdentityRetryTimer(agentId);
    runtime.clearDetachedMaintenanceTimers(agentId);
    await Promise.allSettled(
      [...runtime.contextPromises.values()]
        .filter((pending) => pending.agentId === agentId)
        .map(({ promise }) => promise),
    );
    const contexts = [...runtime.contexts.values()].filter(
      (context) => context.ref.agentId === agentId,
    );
    const evictedCount = await stopAndClearAgentContexts(
      runtime,
      agentId,
      "archive",
      contexts,
      [],
      options.beforeIdentityRemoval,
      async () => (await runtime.contextStore.evictByAgent?.(agentId)) ?? 0,
    );
    const removedGhost = await runtime.ghostStore.remove(agentId);
    if (
      contexts.length === 0 &&
      evictedCount === 0 &&
      removedGhost !== "removed"
    ) {
      return "not_found";
    }
    return "suspended";
  } finally {
    runtime.deletingAgents.delete(agentId);
  }
}
