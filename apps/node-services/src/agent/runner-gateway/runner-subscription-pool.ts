import type {
  AgentToDaemonEnvelope,
  CapabilitySubscriptionPoolSyncFailed,
  CapabilitySubscriptionPoolSyncSucceeded,
  DaemonToAgentEnvelope,
  RunnerSubscriptionPool as RunnerSubscriptionPoolFrame,
  SubscriptionProfileConfig,
  SubscriptionProfileRuntimeState,
} from "@linger/wire-contracts/runner-gateway/types";
import {
  RUNNER_GATEWAY_PROTOCOL_VERSION,
  parseAgentToDaemonEnvelope,
} from "@linger/wire-contracts/runner-gateway/validator";
import { logAgentEvent } from "../observability/agent-log.js";
import { RunnerGatewayProtocolError } from "./runner-operation.js";
import { RunnerSnapshotRelay } from "./runner-snapshot-relay.js";
import type {
  TeamHubSubscriptionPoolClient,
  TeamHubSubscriptionPoolTelemetryReport,
} from "./teamhub-subscription-pool-client.js";

export interface LocalSubscriptionPoolSyncCommand {
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly computerId: string;
  readonly profiles: readonly SubscriptionProfileConfig[];
  readonly resetProfileIds?: readonly string[];
  readonly expiresAt?: string;
  readonly signal?: AbortSignal;
}

export interface LocalSubscriptionPoolSyncResult {
  readonly profiles: readonly SubscriptionProfileRuntimeState[];
}

/** The Computer rejected a subscription_pool_sync command or did not answer. */
export class LocalSubscriptionPoolSyncError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "LocalSubscriptionPoolSyncError";
  }
}

export type SubscriptionPoolSyncOutcome =
  | CapabilitySubscriptionPoolSyncSucceeded
  | CapabilitySubscriptionPoolSyncFailed;

export interface SubscriptionPoolConnectionView {
  readonly runnerId: string;
  readonly connectionEpoch: number;
  readonly connected: boolean;
  readonly operationReconciled: boolean;
  readonly tenantOwners: ReadonlyMap<string, string>;
  readonly hello: { readonly daemon_version: string };
  subscriptionPoolRevision: number;
  subscriptionPoolSnapshot?: readonly SubscriptionProfileRuntimeState[];
}

export interface RunnerSubscriptionPoolDependencies {
  readonly createId: () => string;
  readonly client: TeamHubSubscriptionPoolClient | undefined;
  readonly getConnection: (
    computerId: string,
  ) => SubscriptionPoolConnectionView | undefined;
  readonly sendToCurrentRunner: (
    envelope: AgentToDaemonEnvelope,
  ) => Promise<void>;
  readonly supportsSync: (daemonVersion: string) => boolean;
  readonly createOfflineError: () => Error;
  readonly createNotFoundError: () => Error;
  readonly createCapabilityError: (message: string) => Error;
}

interface SyncWaiter {
  readonly connection: SubscriptionPoolConnectionView;
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly resolve: (outcome: SubscriptionPoolSyncOutcome) => void;
  readonly reject: (error: unknown) => void;
}

const SUBSCRIPTION_POOL_SYNC_TIMEOUT_MS = 15_000;

const sanitizeProfileConfig = (
  profile: SubscriptionProfileConfig,
): SubscriptionProfileConfig => ({
  id: profile.id,
  runtime: profile.runtime,
  label: profile.label,
  ...(profile.home_dir ? { home_dir: profile.home_dir } : {}),
  ...(profile.config_ref ? { config_ref: profile.config_ref } : {}),
  priority: profile.priority,
  enabled: profile.enabled,
});

/**
 * Coordinates bidirectional subscription account pool synchronization between
 * TeamHub and connected Local Computer Daemons over the Runner Gateway.
 *
 * TeamHub -> Daemon: pushes authoritative profile configuration snapshots
 * (and manual cooldown resets) via `execute:subscription_pool_sync`.
 * Daemon -> TeamHub: receives `runner.subscription_pool` telemetry snapshots
 * and relays them to TeamHub using the connection's authenticated owner scope.
 */
export class RunnerSubscriptionPool {
  readonly #waiters = new Map<string, SyncWaiter>();
  readonly #snapshotRelay: RunnerSnapshotRelay<TeamHubSubscriptionPoolTelemetryReport>;

  constructor(private readonly deps: RunnerSubscriptionPoolDependencies) {
    this.#snapshotRelay = new RunnerSnapshotRelay(
      "runner.subscription_pool.record_failed",
      async (_computerId, report) => {
        await this.deps.client?.reportTelemetry(report);
      },
    );
  }

  /** Pushes TeamHub's authoritative profile config snapshot to a connected Computer. */
  async syncConfig(
    command: LocalSubscriptionPoolSyncCommand,
  ): Promise<LocalSubscriptionPoolSyncResult> {
    command.signal?.throwIfAborted();
    const connection = this.deps.getConnection(command.computerId);
    if (!connection?.connected || !connection.operationReconciled) {
      throw this.deps.createOfflineError();
    }
    if (
      connection.tenantOwners.get(command.tenantId) !== command.ownerActorId
    ) {
      throw this.deps.createNotFoundError();
    }
    if (!this.deps.supportsSync(connection.hello.daemon_version)) {
      throw this.deps.createCapabilityError(
        "Local Computer must be updated before syncing subscription accounts",
      );
    }

    const commandId = this.deps.createId();
    const expiresAt =
      command.expiresAt ??
      new Date(Date.now() + SUBSCRIPTION_POOL_SYNC_TIMEOUT_MS).toISOString();
    const envelope = parseAgentToDaemonEnvelope({
      type: "execute",
      kind: "subscription_pool_sync",
      protocol_version: RUNNER_GATEWAY_PROTOCOL_VERSION,
      command_id: commandId,
      runner_id: command.computerId,
      tenant_id: command.tenantId,
      owner_actor_id: command.ownerActorId,
      connection_epoch: connection.connectionEpoch,
      expires_at: expiresAt,
      profiles: command.profiles.map(sanitizeProfileConfig),
      ...(command.resetProfileIds && command.resetProfileIds.length > 0
        ? { reset_profile_ids: [...command.resetProfileIds] }
        : {}),
    });

    const signal = command.signal;
    let onAbort: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = new Promise<SubscriptionPoolSyncOutcome>(
      (resolve, reject) => {
        const waitMs = Math.min(
          SUBSCRIPTION_POOL_SYNC_TIMEOUT_MS,
          Math.max(1_000, Date.parse(expiresAt) - Date.now()),
        );
        timer = setTimeout(() => {
          reject(
            new LocalSubscriptionPoolSyncError(
              "SUBSCRIPTION_POOL_SYNC_TIMEOUT",
              "Local Computer did not answer the subscription pool sync command",
              true,
            ),
          );
        }, waitMs);
        timer.unref();
        onAbort = () => reject(signal?.reason);
        signal?.addEventListener("abort", onAbort, { once: true });
        this.#waiters.set(commandId, {
          connection,
          tenantId: command.tenantId,
          ownerActorId: command.ownerActorId,
          resolve,
          reject,
        });
      },
    );

    let result: SubscriptionPoolSyncOutcome;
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
      throw new LocalSubscriptionPoolSyncError(
        result.error.code,
        result.error.message,
        result.error.retryable,
      );
    }
    connection.subscriptionPoolSnapshot = result.profiles;
    return { profiles: result.profiles };
  }

  /** Receives the Daemon's response to one `execute:subscription_pool_sync` command. */
  receiveOutcome(
    connection: SubscriptionPoolConnectionView,
    envelope: SubscriptionPoolSyncOutcome,
  ): void {
    if (
      envelope.runner_id !== connection.runnerId ||
      envelope.connection_epoch !== connection.connectionEpoch ||
      connection.tenantOwners.get(envelope.tenant_id) !==
        envelope.owner_actor_id
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner subscription-pool sync outcome identity mismatch",
      );
    }
    const waiter = this.#waiters.get(envelope.command_id);
    if (!waiter) {
      logAgentEvent("info", "runner.subscription_pool.late_outcome", {
        runnerId: connection.runnerId,
        commandId: envelope.command_id,
        outcome: envelope.outcome,
      });
      return;
    }
    if (
      waiter.connection !== connection ||
      waiter.tenantId !== envelope.tenant_id ||
      waiter.ownerActorId !== envelope.owner_actor_id
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner subscription-pool sync waiter identity mismatch",
      );
    }
    this.#waiters.delete(envelope.command_id);
    waiter.resolve(envelope);
  }

  /** Receives a real-time runtime telemetry snapshot from a connected Daemon. */
  receiveSnapshot(
    connection: SubscriptionPoolConnectionView,
    frame: RunnerSubscriptionPoolFrame,
  ): void {
    if (frame.runner_id !== connection.runnerId) {
      throw new RunnerGatewayProtocolError(
        "Runner subscription-pool snapshot identity mismatch",
      );
    }
    if (frame.revision <= connection.subscriptionPoolRevision) {
      logAgentEvent("warn", "runner.subscription_pool.stale", {
        runnerId: connection.runnerId,
        revision: frame.revision,
        currentRevision: connection.subscriptionPoolRevision,
      });
      return;
    }
    connection.subscriptionPoolRevision = frame.revision;
    connection.subscriptionPoolSnapshot = frame.profiles;
    this.#enqueueTelemetryReport(
      connection,
      frame.revision,
      frame.sent_at,
      frame.profiles,
    );
  }

  /**
   * Performs a non-blocking full reconciliation once a supported Computer
   * completes connection handshake/reconciliation: fetches TeamHub's
   * authoritative config, pushes it to the Daemon, and reports back any
   * offline-observed runtime telemetry.
   */
  async reconcileOnConnect(
    connection: SubscriptionPoolConnectionView,
  ): Promise<void> {
    const client = this.deps.client;
    if (!client) return;
    if (
      !connection.connected ||
      !connection.operationReconciled ||
      !this.deps.supportsSync(connection.hello.daemon_version)
    ) {
      return;
    }
    const [ownerEntry] = connection.tenantOwners;
    if (!ownerEntry) return;
    const [tenantId, ownerActorId] = ownerEntry;
    try {
      const snapshot = await client.fetchAuthoritativeConfig(
        connection.runnerId,
      );
      if (
        snapshot.computerId !== connection.runnerId ||
        snapshot.tenantId !== tenantId ||
        snapshot.ownerActorId !== ownerActorId
      ) {
        logAgentEvent("warn", "runner.subscription_pool.owner_mismatch", {
          runnerId: connection.runnerId,
          expectedTenantId: tenantId,
          actualTenantId: snapshot.tenantId,
        });
        return;
      }
      if (
        !connection.connected ||
        !connection.operationReconciled ||
        this.deps.getConnection(connection.runnerId) !== connection
      ) {
        return;
      }
      const synced = await this.syncConfig({
        tenantId,
        ownerActorId,
        computerId: connection.runnerId,
        profiles: snapshot.profiles,
      });
      if (synced.profiles.length > 0) {
        this.#enqueueTelemetryReport(
          connection,
          connection.subscriptionPoolRevision,
          new Date().toISOString(),
          synced.profiles,
        );
      }
    } catch (error) {
      logAgentEvent("warn", "runner.subscription_pool.reconcile_failed", {
        runnerId: connection.runnerId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Fails every pending sync command waiting on a disconnected Computer. */
  disconnected(connection: SubscriptionPoolConnectionView): void {
    for (const [commandId, waiter] of this.#waiters) {
      if (waiter.connection !== connection) continue;
      this.#waiters.delete(commandId);
      waiter.reject(this.deps.createOfflineError());
    }
  }

  #enqueueTelemetryReport(
    connection: SubscriptionPoolConnectionView,
    revision: number,
    observedAt: string,
    profiles: readonly SubscriptionProfileRuntimeState[],
  ): void {
    if (!this.deps.client) return;
    const [ownerEntry] = connection.tenantOwners;
    if (!ownerEntry) return;
    const [tenantId, ownerActorId] = ownerEntry;
    this.#snapshotRelay.enqueue(connection.runnerId, {
      tenantId,
      ownerActorId,
      computerId: connection.runnerId,
      revision,
      observedAt,
      profiles,
    });
  }
}

export function isSubscriptionPoolSyncOutcome(
  envelope: DaemonToAgentEnvelope,
): envelope is SubscriptionPoolSyncOutcome {
  return (
    envelope.type === "executed" && envelope.kind === "subscription_pool_sync"
  );
}
