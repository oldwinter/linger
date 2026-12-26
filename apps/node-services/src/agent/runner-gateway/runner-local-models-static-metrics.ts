import type {
  AgentToDaemonEnvelope,
  RunnerHello,
  LocalModelsSnapshot,
  CapabilityLocalModelsStaticMetricsFailed,
  CapabilityLocalModelsStaticMetricsSucceeded,
  DaemonToAgentEnvelope,
  LocalModelStaticMetricsRaw,
  LocalModelsStaticMetricsSnapshot,
} from "@linger/wire-contracts/runner-gateway/types";
import {
  RUNNER_GATEWAY_PROTOCOL_VERSION,
  parseAgentToDaemonEnvelope,
} from "@linger/wire-contracts/runner-gateway/validator";
import { logAgentEvent } from "../observability/agent-log.js";
import {
  readAllAgentModelRequests,
  sanitizeAllowedAgentIds,
} from "./local-models-agent-log-reader.js";
import {
  buildEngineRowIndex,
  buildModelsStaticMetricsResponse,
  buildRequestMatchCandidate,
  collectConfirmedKeysByModel,
  isLocalLibraryModelRef,
  matchMessageToRequest,
  type KnownLocalModelRef,
  type LocalModelRequestMetricsResponse,
  type LocalModelsStaticMetricsResponse,
} from "./local-models-metrics-projection.js";
import { RunnerGatewayProtocolError } from "./runner-operation.js";

export type {
  LocalModelMetricPoint,
  LocalModelRequestMetrics,
  LocalModelRequestMetricsResponse,
  LocalModelStaticMetrics,
  LocalModelsStaticMetricsResponse,
} from "./local-models-metrics-projection.js";

/** The Computer did not answer or failed the static-metrics read. */
export class LocalModelsStaticMetricsError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "LocalModelsStaticMetricsError";
  }
}

export type LocalModelsStaticMetricsOutcome =
  | CapabilityLocalModelsStaticMetricsSucceeded
  | CapabilityLocalModelsStaticMetricsFailed;

export interface LocalModelsStaticMetricsCommand {
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly computerId: string;
  readonly allowedAgentIds?: readonly string[];
  readonly signal?: AbortSignal;
}

export interface LocalModelRequestMetricsCommand {
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly computerId: string;
  readonly roomId: string;
  readonly messageCreatedAtMs: number;
  readonly agentId?: string;
  readonly agentName?: string;
  readonly modelLabel?: string;
  readonly allowedAgentIds?: readonly string[];
  readonly signal?: AbortSignal;
}

interface MetricsConnection {
  readonly tenantOwners: ReadonlyMap<string, string>;
  readonly runnerId: string;
  readonly hello: RunnerHello;
  readonly connectionEpoch: number;
  readonly localModelsSnapshot?: LocalModelsSnapshot;
}

interface MetricsDependencies<Connection extends MetricsConnection> {
  readonly logDirectory?: string;
  createId(): string;
  getConnection(computerId: string): Connection | undefined;
  isServingConnection(
    connection: Connection | undefined,
  ): connection is Connection;
  supportsMetrics(daemonVersion: string): boolean;
  sendToCurrentRunner(envelope: AgentToDaemonEnvelope): Promise<void>;
  createOfflineError(): Error;
  createNotFoundError(): Error;
}

interface StaticMetricsWaiter {
  readonly connection: MetricsConnection;
  readonly resolve: (outcome: LocalModelsStaticMetricsOutcome) => void;
  readonly reject: (error: unknown) => void;
}

const STATIC_METRICS_COMMAND_TIMEOUT_MS = 15_000;

function knownModelsFromConnection(
  connection: MetricsConnection | undefined,
): KnownLocalModelRef[] {
  if (!connection?.localModelsSnapshot?.available) return [];
  return connection.localModelsSnapshot.models.map((model) => ({
    id: model.id,
    catalog_id: model.id,
    ...(model.pi_model ? { pi_model: model.pi_model } : {}),
    display_name: model.display_name ?? model.name,
  }));
}

/**
 * Purely on-demand (0 Hz) coordinator for reading static local model engine
 * log metrics from a connected Computer Daemon (>= 0.87.0) and attributing
 * requests against Agent Service's `events.ndjson` logs.
 */
export class RunnerLocalModelsStaticMetrics<
  Connection extends MetricsConnection,
> {
  readonly #waiters = new Map<string, StaticMetricsWaiter>();

  constructor(private readonly deps: MetricsDependencies<Connection>) {}

  async readStaticMetrics(
    command: LocalModelsStaticMetricsCommand,
  ): Promise<LocalModelsStaticMetricsResponse> {
    command.signal?.throwIfAborted();
    const connection = this.deps.getConnection(command.computerId);
    if (!this.deps.isServingConnection(connection)) {
      throw this.deps.createOfflineError();
    }
    if (
      connection.tenantOwners.get(command.tenantId) !== command.ownerActorId
    ) {
      throw this.deps.createNotFoundError();
    }
    if (!this.deps.supportsMetrics(connection.hello.daemon_version)) {
      return {
        available: false,
        captured_at: new Date().toISOString(),
        models: [],
      };
    }

    const allAgentReqs = await readAllAgentModelRequests(
      this.deps.logDirectory,
      command.allowedAgentIds,
      { signal: command.signal },
    );
    command.signal?.throwIfAborted();
    const confirmedKeysByModel = collectConfirmedKeysByModel(
      allAgentReqs,
      knownModelsFromConnection(connection),
    );
    const snapshot = await this.#queryDaemonSnapshot(
      connection,
      command.tenantId,
      command.ownerActorId,
      confirmedKeysByModel,
      command.signal,
    );
    return buildModelsStaticMetricsResponse(snapshot, allAgentReqs);
  }

  async readRequestMetrics(
    command: LocalModelRequestMetricsCommand,
  ): Promise<LocalModelRequestMetricsResponse> {
    command.signal?.throwIfAborted();
    const connection = this.deps.getConnection(command.computerId);
    if (
      connection &&
      connection.tenantOwners.get(command.tenantId) !== command.ownerActorId
    ) {
      throw this.deps.createNotFoundError();
    }

    const allowedAgentIds = sanitizeAllowedAgentIds(command.allowedAgentIds);
    const requestedAgentId = command.agentId?.trim() || undefined;
    // Fail closed when no authorized Agents exist for this Computer or when
    // the requested Agent is outside the authorized set.
    if (
      allowedAgentIds.length === 0 ||
      (requestedAgentId && !allowedAgentIds.includes(requestedAgentId))
    ) {
      return {
        available: true,
        captured_at: new Date().toISOString(),
      };
    }

    const allAgentReqs = await readAllAgentModelRequests(
      this.deps.logDirectory,
      allowedAgentIds,
      { signal: command.signal },
    );
    command.signal?.throwIfAborted();

    let rawModels: readonly LocalModelStaticMetricsRaw[] = [];
    if (
      this.deps.isServingConnection(connection) &&
      this.deps.supportsMetrics(connection.hello.daemon_version)
    ) {
      const confirmedKeysByModel = collectConfirmedKeysByModel(
        allAgentReqs,
        knownModelsFromConnection(connection),
      );
      try {
        const snapshot = await this.#queryDaemonSnapshot(
          connection,
          command.tenantId,
          command.ownerActorId,
          confirmedKeysByModel,
          command.signal,
        );
        rawModels = snapshot.models;
      } catch (error) {
        if (command.signal?.aborted) throw error;
        logAgentEvent("warn", "runner.local_models_static_metrics.fallback", {
          runnerId: command.computerId,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    } else if (connection?.localModelsSnapshot?.available) {
      rawModels = connection.localModelsSnapshot.models.map((model) => ({
        id: model.id,
        catalog_id: model.id,
        ...(model.pi_model ? { pi_model: model.pi_model } : {}),
        display_name: model.display_name ?? model.name,
        ...(model.context_tokens !== undefined
          ? { context_window: model.context_tokens }
          : {}),
        log_source: "none",
        recent_rows: [],
      }));
    }

    const engineIndex = buildEngineRowIndex(rawModels);
    // The Daemon retains only a recent suffix. Pair its newest rows first
    // across all allowed Agents before narrowing to the requested message.
    const candidates = allAgentReqs
      .filter((row) => isLocalLibraryModelRef(row.modelRaw, rawModels))
      .sort(
        (a, b) =>
          b.timestampMs - a.timestampMs ||
          (b.sequence ?? 0) - (a.sequence ?? 0),
      )
      .map((row) => buildRequestMatchCandidate(row, rawModels, engineIndex));

    const matched = matchMessageToRequest(candidates, {
      roomId: command.roomId,
      messageCreatedAtMs: command.messageCreatedAtMs,
      agentId: requestedAgentId,
      agentName: command.agentName,
      modelLabel: command.modelLabel,
    });

    return {
      available: true,
      captured_at: new Date().toISOString(),
      ...(matched ? { matched: matched.metrics } : {}),
    };
  }

  async #queryDaemonSnapshot(
    connection: MetricsConnection,
    tenantId: string,
    ownerActorId: string,
    confirmedKeysByModel: Readonly<Record<string, readonly string[]>>,
    signal?: AbortSignal,
  ): Promise<LocalModelsStaticMetricsSnapshot> {
    signal?.throwIfAborted();
    const commandId = this.deps.createId();
    const expiresAt = new Date(
      Date.now() + STATIC_METRICS_COMMAND_TIMEOUT_MS,
    ).toISOString();
    const hasConfirmedByModel = Object.keys(confirmedKeysByModel).length > 0;
    const envelope = parseAgentToDaemonEnvelope({
      type: "execute",
      kind: "local_models_static_metrics",
      protocol_version: RUNNER_GATEWAY_PROTOCOL_VERSION,
      command_id: commandId,
      runner_id: connection.runnerId,
      tenant_id: tenantId,
      owner_actor_id: ownerActorId,
      connection_epoch: connection.connectionEpoch,
      expires_at: expiresAt,
      ...(hasConfirmedByModel
        ? {
            confirmed_keys_by_model: Object.fromEntries(
              Object.entries(confirmedKeysByModel).map(([key, values]) => [
                key,
                [...values],
              ]),
            ),
          }
        : {}),
    });

    let onAbort: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = new Promise<LocalModelsStaticMetricsOutcome>(
      (resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new LocalModelsStaticMetricsError(
                "LOCAL_MODELS_STATIC_METRICS_TIMEOUT",
                "Local Computer did not answer the static metrics request",
                true,
              ),
            ),
          STATIC_METRICS_COMMAND_TIMEOUT_MS,
        );
        timer.unref();
        onAbort = () => reject(signal?.reason);
        signal?.addEventListener("abort", onAbort, { once: true });
        this.#waiters.set(commandId, { connection, resolve, reject });
      },
    );

    let result: LocalModelsStaticMetricsOutcome;
    try {
      [, result] = await Promise.all([
        this.deps.sendToCurrentRunner(envelope),
        outcome,
      ]);
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      this.#waiters.delete(commandId);
    }

    if (result.outcome === "failed") {
      throw new LocalModelsStaticMetricsError(
        result.error.code,
        result.error.message,
        result.error.retryable,
      );
    }
    return result.metrics;
  }

  receiveOutcome(
    connection: MetricsConnection,
    envelope: LocalModelsStaticMetricsOutcome,
  ): void {
    if (
      envelope.connection_epoch !== connection.connectionEpoch ||
      connection.tenantOwners.get(envelope.tenant_id) !==
        envelope.owner_actor_id
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner local-models static-metrics outcome identity mismatch",
      );
    }
    const waiter = this.#waiters.get(envelope.command_id);
    if (!waiter) {
      logAgentEvent("info", "runner.local_models_static_metrics.late_outcome", {
        runnerId: connection.runnerId,
        commandId: envelope.command_id,
        outcome: envelope.outcome,
      });
      return;
    }
    if (waiter.connection !== connection) {
      throw new RunnerGatewayProtocolError(
        "Runner local-models static-metrics command identity mismatch",
      );
    }
    this.#waiters.delete(envelope.command_id);
    waiter.resolve(envelope);
  }

  disconnected(connection: MetricsConnection): void {
    for (const [commandId, waiter] of this.#waiters) {
      if (waiter.connection !== connection) continue;
      this.#waiters.delete(commandId);
      waiter.reject(this.deps.createOfflineError());
    }
  }
}

export function isLocalModelsStaticMetricsOutcome(
  envelope: DaemonToAgentEnvelope,
): envelope is LocalModelsStaticMetricsOutcome {
  return (
    envelope.type === "executed" &&
    envelope.kind === "local_models_static_metrics"
  );
}
