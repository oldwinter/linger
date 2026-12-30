import type {
  ModelCall,
  LocalRuntimeType,
} from "../../../runtime-model-call.js";
import type { AgentLogger } from "../../observability/agent-log.js";
import type { TeamHubRuntimeStateClient } from "../../executor/teamhub-runtime-state-client.js";
import type { MemoryClient } from "./client.js";
import {
  AgentMemoryCoordinator,
  type AgentMemoryDreamConfig,
  type AgentMemoryHost,
  type MemoryTidyResult,
} from "./coordinator.js";
import type {
  AgentMemoryFeatureDeps,
  AgentMemoryFileStore,
} from "./feature.js";
import { MemoryTurnGuard } from "./guardrail.js";
import { createMemoryProjection } from "./projection.js";

/** Stateless model calls that extract and consolidate memory. */
export interface AgentMemoryMaintenance {
  readonly modelCall: ModelCall;
}

/**
 * Assembly inputs for the shared Agent Memory services. Everything here is
 * available before the AgentManager exists; the host itself is bound by
 * start().
 */
export interface AgentMemoryServicesOptions {
  readonly memory: MemoryClient;
  readonly runtimeState: TeamHubRuntimeStateClient;
  readonly logger: Pick<AgentLogger, "log">;
  /**
   * Maintenance is off when absent: published memory is still projected, but
   * nothing new is extracted.
   */
  readonly maintenance?: AgentMemoryMaintenance;
  /**
   * Whether a Local Computer is online and can serve this Runtime's history
   * now. Maintenance never wakes or waits for a Computer.
   */
  readonly canReadHistory?: (
    computerId: string,
    runtimeType: LocalRuntimeType,
  ) => boolean;
  readonly now?: () => number;
  /** Optional pre-configured turn-level memory guardrail; created automatically when omitted. */
  readonly memoryTurnGuard?: MemoryTurnGuard;
  /** Optional mutable workspace MEMORY.md store reconciled on each run terminal. */
  readonly memoryFileStore?: AgentMemoryFileStore;
  /** Optional Dream pruning schedule configuration (defaults to nightly at 03:00 local). */
  readonly dream?: AgentMemoryDreamConfig;
}

/**
 * Explicit assembly surface for the shared Agent Memory services: the
 * maintenance Coordinator plus the activation-scoped projection.
 * `featureDeps` stays stable before `start()` so the feature can be declared
 * while the host (AgentManager) is still being assembled; `start(host)` binds
 * that late host and begins shared maintenance exactly once. Lifecycle is
 * `idle → started → closed` or `idle → closed`: a wake before `start()` fails
 * loudly so a missed assembly call is never hidden, and `start()` after
 * `close()` is rejected so no unmanaged timer can be left behind.
 */
export interface AgentMemoryServices {
  /** Narrow deps for createAgentMemoryFeature; safe to bind immediately. */
  readonly featureDeps: AgentMemoryFeatureDeps;
  /** Shared turn-level memory guardrail wired into the feature and coordinator. */
  readonly memoryTurnGuard: MemoryTurnGuard;
  /** Bind the host and begin shared maintenance; throws on a second call. */
  start(host: AgentMemoryHost): void;
  /** Manually trigger one Ops-Diff memory consolidation pass for an Agent. */
  tidy(agentId: string): MemoryTidyResult;
  /** Wake passes deferred while initial Runtime diagnostics were pending. */
  notifyRuntimeReady(
    computerId: string,
    readyRuntimeTypes?: readonly LocalRuntimeType[],
  ): void;
  /** Stop shared maintenance and drain in-flight work; concurrent calls share one completion. */
  close(): Promise<void>;
}

export const createAgentMemoryServices = (
  options: AgentMemoryServicesOptions,
): AgentMemoryServices => {
  const memoryTurnGuard =
    options.memoryTurnGuard ?? new MemoryTurnGuard({ logger: options.logger });
  const pendingBackground = new Set<Promise<unknown>>();
  const trackBackground = (task: Promise<unknown>): void => {
    pendingBackground.add(task);
    void task.finally(() => {
      pendingBackground.delete(task);
    });
  };
  let coordinator: AgentMemoryCoordinator | undefined;
  const projection = createMemoryProjection(
    options.memory,
    (id) => coordinator?.onActivation(id),
    (id, memory) => coordinator?.observeMemory(id, memory),
  );
  let started = false;
  let closed = false;
  let closePromise: Promise<void> | null = null;
  const withCoordinator = (
    action: (maintenance: AgentMemoryCoordinator) => Promise<void>,
  ): Promise<void> => {
    if (!started) {
      // After close the bound Context can still observe a terminal;
      // keep the coordinator's stopped wake semantics (quiet resolve).
      if (closed) return Promise.resolve();
      throw new Error("agent memory services not started");
    }
    return coordinator ? action(coordinator) : Promise.resolve();
  };
  return {
    memoryTurnGuard,
    featureDeps: {
      agentMemory: {
        recordRun: (agentId) =>
          withCoordinator((maintenance) => maintenance.recordRun(agentId)),
        wake: (agentId) =>
          withCoordinator((maintenance) => maintenance.wake(agentId)),
      },
      agentMemoryProjection: projection,
      memoryTurnGuard,
      logger: options.logger,
      trackBackground,
      ...(options.memoryFileStore
        ? { memoryFileStore: options.memoryFileStore }
        : {}),
    },
    start(host) {
      if (closed) throw new Error("agent memory services are closed");
      if (started) throw new Error("agent memory services already started");
      started = true;
      if (!options.maintenance) return;
      coordinator = new AgentMemoryCoordinator({
        host,
        runtimeState: options.runtimeState,
        memory: options.memory,
        modelCall: options.maintenance.modelCall,
        logger: options.logger,
        memoryTurnGuard,
        ...(options.canReadHistory
          ? { canReadHistory: options.canReadHistory }
          : {}),
        ...(options.dream ? { dream: options.dream } : {}),
        ...(options.now ? { now: options.now } : {}),
      });
    },
    tidy(agentId) {
      if (closed || !started) {
        return {
          status: "noop",
          message: "Agent memory maintenance is not active",
        };
      }
      if (!coordinator) {
        return {
          status: "noop",
          message: "Agent memory maintenance is not configured",
        };
      }
      return coordinator.tidy(agentId);
    },
    notifyRuntimeReady(computerId, readyRuntimeTypes) {
      if (closed || !started) return;
      coordinator?.notifyRuntimeReady(computerId, readyRuntimeTypes);
    },
    close: () =>
      (closePromise ??= (async () => {
        closed = true;
        await coordinator?.close();
        if (pendingBackground.size > 0) {
          await Promise.allSettled([...pendingBackground]);
        }
        memoryTurnGuard.clear();
      })()),
  };
};
