import {
  decodeExecutionContextKey,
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
  readonly unboundContextKeys?: Set<string>;
  readonly unboundStopAttempts: Map<string, unknown>;
  readonly heldWakes?: Map<string, unknown>;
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
  readonly clearRestoreRetriesForAgent?: (agentId: AgentId) => number;
  readonly abortUnusedPresenceWorkForAgent?: (
    agentId: AgentId,
    reason: Error,
  ) => void;
}

function tryDecodeAgentContextRef(
  key: string,
  agentId: AgentId,
): ExecutionContextRef | null {
  try {
    const ref = decodeExecutionContextKey(key);
    return ref.agentId === agentId ? ref : null;
  } catch {
    return null;
  }
}

function collectAgentContextRefs<TRuntimeSettings>(
  runtime: AgentTeardownRuntime<TRuntimeSettings>,
  agentId: AgentId,
  storedRecords: readonly ExecutionContextRecord[],
): Map<string, ExecutionContextRef> {
  const refs = new Map<string, ExecutionContextRef>();
  for (const record of storedRecords) {
    refs.set(encodeExecutionContextRef(record.ref), record.ref);
  }
  for (const context of runtime.contexts.values()) {
    if (context.ref.agentId === agentId) {
      refs.set(encodeExecutionContextRef(context.ref), context.ref);
    }
  }
  const keySources: readonly Iterable<string>[] = [
    runtime.bootstrapHints.keys(),
    runtime.lazyRestoreReasons.keys(),
    runtime.preparationContextKeys,
    runtime.terminalContextKeys,
    runtime.unboundStopAttempts.keys(),
    runtime.terminalContextStops.keys(),
    ...(runtime.unboundContextKeys ? [runtime.unboundContextKeys] : []),
    ...(runtime.heldWakes ? [runtime.heldWakes.keys()] : []),
  ];
  for (const source of keySources) {
    for (const key of source) {
      if (refs.has(key)) continue;
      const decoded = tryDecodeAgentContextRef(key, agentId);
      if (decoded) {
        refs.set(key, decoded);
      }
    }
  }
  return refs;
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
    runtime.unboundContextKeys?.delete(key);
    runtime.unboundStopAttempts.delete(key);
    runtime.heldWakes?.delete(key);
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
    runtime.abortUnusedPresenceWorkForAgent?.(
      agentId,
      new Error("Agent is being deleted"),
    );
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
    const initialRefs = collectAgentContextRefs(
      runtime,
      agentId,
      storedRecords,
    );
    for (const ref of initialRefs.values()) {
      runtime.clearRestoreRetry(ref);
    }
    runtime.clearRestoreRetriesForAgent?.(agentId);
    await Promise.allSettled(
      [...runtime.contextPromises.values()]
        .filter((pending) => pending.agentId === agentId)
        .map(({ promise }) => promise),
    );
    const settledRefs = collectAgentContextRefs(
      runtime,
      agentId,
      storedRecords,
    );
    for (const [key, ref] of settledRefs) {
      if (!initialRefs.has(key)) {
        runtime.clearRestoreRetry(ref);
      }
    }
    runtime.clearRestoreRetriesForAgent?.(agentId);
    await Promise.allSettled(
      [...settledRefs.keys()].flatMap((key) => {
        const operation = runtime.terminalContextStops.get(key);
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
      [...settledRefs.keys()],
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

function hasAnyLocalContextState<TRuntimeSettings>(
  runtime: AgentTeardownRuntime<TRuntimeSettings>,
  keys: readonly string[],
): boolean {
  for (const key of keys) {
    if (
      runtime.contexts.has(key) ||
      runtime.unboundContextKeys?.has(key) ||
      runtime.unboundStopAttempts.has(key) ||
      runtime.heldWakes?.has(key) ||
      runtime.bootstrapHints.has(key) ||
      runtime.lazyRestoreReasons.has(key) ||
      runtime.preparationContextKeys.has(key) ||
      runtime.terminalContextKeys.has(key) ||
      runtime.terminalContextStops.has(key)
    ) {
      return true;
    }
  }
  return false;
}

export async function runAgentSuspendTeardown<TRuntimeSettings>(
  runtime: AgentTeardownRuntime<TRuntimeSettings>,
  agentId: AgentId,
  options: AgentDeletionOptions,
): Promise<"suspended" | "not_found"> {
  runtime.deletingAgents.add(agentId);
  try {
    runtime.abortUnusedPresenceWorkForAgent?.(
      agentId,
      new Error("Agent is being deleted"),
    );
    runtime.clearIdentityRetryTimer(agentId);
    runtime.clearDetachedMaintenanceTimers(agentId);
    const storedRecords: readonly ExecutionContextRecord[] =
      await runtime.contextStore.listByAgent(agentId);
    const initialRefs = collectAgentContextRefs(
      runtime,
      agentId,
      storedRecords,
    );
    for (const ref of initialRefs.values()) {
      runtime.clearRestoreRetry(ref);
    }
    let clearedRetryCount = runtime.clearRestoreRetriesForAgent?.(agentId) ?? 0;
    await Promise.allSettled(
      [...runtime.contextPromises.values()]
        .filter((pending) => pending.agentId === agentId)
        .map(({ promise }) => promise),
    );
    const settledRefs = collectAgentContextRefs(
      runtime,
      agentId,
      storedRecords,
    );
    for (const [key, ref] of settledRefs) {
      if (!initialRefs.has(key)) {
        runtime.clearRestoreRetry(ref);
      }
    }
    clearedRetryCount += runtime.clearRestoreRetriesForAgent?.(agentId) ?? 0;
    await Promise.allSettled(
      [...settledRefs.keys()].flatMap((key) => {
        const operation = runtime.terminalContextStops.get(key);
        return operation ? [operation] : [];
      }),
    );
    const contexts = [...runtime.contexts.values()].filter(
      (context) => context.ref.agentId === agentId,
    );
    const extraContextKeys = [...settledRefs.keys()];
    const hadLocalMetadata = hasAnyLocalContextState(runtime, extraContextKeys);
    const evictedCount = await stopAndClearAgentContexts(
      runtime,
      agentId,
      "archive",
      contexts,
      extraContextKeys,
      options.beforeIdentityRemoval,
      async () => (await runtime.contextStore.evictByAgent?.(agentId)) ?? 0,
    );
    const removedGhost = await runtime.ghostStore.remove(agentId);
    if (
      contexts.length === 0 &&
      !hadLocalMetadata &&
      clearedRetryCount === 0 &&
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

export class AgentTeardownCoordinator {
  readonly #deletionPromises = new Map<
    AgentId,
    Promise<"deleted" | "not_found">
  >();
  readonly #deactivationPromises = new Map<
    AgentId,
    Promise<"deleted" | "suspended" | "not_found">
  >();
  readonly #suspendPromises = new Map<
    AgentId,
    Promise<"suspended" | "not_found">
  >();

  async deleteAgent(
    agentId: AgentId,
    runDelete: () => Promise<"deleted" | "not_found">,
  ): Promise<"deleted" | "not_found"> {
    const current = this.#deletionPromises.get(agentId);
    if (current) return current;
    const deletion = (async (): Promise<"deleted" | "not_found"> => {
      const activeSuspend = this.#suspendPromises.get(agentId);
      if (activeSuspend) {
        await Promise.allSettled([activeSuspend]);
      }
      return runDelete();
    })();
    this.#deletionPromises.set(agentId, deletion);
    try {
      return await deletion;
    } finally {
      if (this.#deletionPromises.get(agentId) === deletion) {
        this.#deletionPromises.delete(agentId);
      }
    }
  }

  async deactivateInactiveAgent(
    agentId: AgentId,
    checkDeletionIdentity: () => Promise<unknown>,
    runDelete: () => Promise<"deleted" | "not_found">,
    runSuspend: () => Promise<"suspended" | "not_found">,
  ): Promise<"deleted" | "suspended" | "not_found"> {
    const activeDeletion = this.#deletionPromises.get(agentId);
    if (activeDeletion) return activeDeletion;
    const current = this.#deactivationPromises.get(agentId);
    if (current) return current;
    const deactivation = (async (): Promise<
      "deleted" | "suspended" | "not_found"
    > => {
      const deletionIdentity = await checkDeletionIdentity();
      const concurrentDeletion = this.#deletionPromises.get(agentId);
      if (concurrentDeletion) return concurrentDeletion;
      if (deletionIdentity) {
        return this.deleteAgent(agentId, runDelete);
      }
      const suspend = runSuspend();
      this.#suspendPromises.set(agentId, suspend);
      try {
        return await suspend;
      } finally {
        if (this.#suspendPromises.get(agentId) === suspend) {
          this.#suspendPromises.delete(agentId);
        }
      }
    })();
    this.#deactivationPromises.set(agentId, deactivation);
    try {
      return await deactivation;
    } finally {
      if (this.#deactivationPromises.get(agentId) === deactivation) {
        this.#deactivationPromises.delete(agentId);
      }
    }
  }
}
