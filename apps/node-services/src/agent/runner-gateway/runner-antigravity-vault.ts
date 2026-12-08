import type {
  AgentToDaemonEnvelope,
  AntigravityVaultAction,
  AntigravityVaultSnapshot,
  CapabilityAntigravityVaultFailed,
  CapabilityAntigravityVaultSucceeded,
  DaemonToAgentEnvelope,
} from "@linger/wire-contracts/runner-gateway/types";
import {
  RUNNER_GATEWAY_PROTOCOL_VERSION,
  parseAgentToDaemonEnvelope,
} from "@linger/wire-contracts/runner-gateway/validator";
import { logAgentEvent } from "../observability/agent-log.js";
import { RunnerGatewayProtocolError } from "./runner-operation.js";

export type LocalAntigravityVaultAction = AntigravityVaultAction;

export interface LocalAntigravityVaultCommand {
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly computerId: string;
  readonly action: LocalAntigravityVaultAction;
  readonly accountId?: string;
  readonly displayName?: string;
  readonly priority?: number;
  readonly enabled?: boolean;
  readonly accountIds?: readonly string[];
  readonly expectedRevision?: string;
  readonly expiresAt?: string;
  readonly signal?: AbortSignal;
}

export interface LocalAntigravityVaultResult {
  readonly action: LocalAntigravityVaultAction;
  readonly snapshot: AntigravityVaultSnapshot;
}

/** The Computer rejected an antigravity_vault command or did not answer. */
export class LocalAntigravityVaultError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "LocalAntigravityVaultError";
  }
}

export type AntigravityVaultOutcome =
  | CapabilityAntigravityVaultSucceeded
  | CapabilityAntigravityVaultFailed;

export interface AntigravityVaultConnectionView {
  readonly runnerId: string;
  readonly connectionEpoch: number;
  readonly connected: boolean;
  readonly operationReconciled: boolean;
  readonly tenantOwners: ReadonlyMap<string, string>;
  readonly hello: { readonly daemon_version: string };
}

export interface RunnerAntigravityVaultDependencies {
  readonly createId: () => string;
  readonly getConnection: (
    computerId: string,
  ) => AntigravityVaultConnectionView | undefined;
  readonly sendToCurrentRunner: (
    envelope: AgentToDaemonEnvelope,
  ) => Promise<void>;
  readonly supportsAntigravityVault: (daemonVersion: string) => boolean;
  readonly createOfflineError: () => Error;
  readonly createNotFoundError: () => Error;
  readonly createCapabilityError: (message: string) => Error;
}

interface AntigravityVaultWaiter {
  readonly connection: AntigravityVaultConnectionView;
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly action: LocalAntigravityVaultAction;
  readonly resolve: (outcome: AntigravityVaultOutcome) => void;
  readonly reject: (error: unknown) => void;
}

const ANTIGRAVITY_VAULT_TIMEOUT_MS = 20_000;

/**
 * Coordinates Computer-Owner-gated native Antigravity Account Vault RPCs
 * between TeamHub and connected Local Computer Daemons over the Runner Gateway.
 *
 * Raw OAuth credentials remain strictly on the host Computer; only schema-validated
 * redacted metadata crosses the wire. Older Daemons below the rolling-upgrade
 * floor are refused before sending so unknown frames never close live sockets.
 */
export class RunnerAntigravityVault {
  readonly #waiters = new Map<string, AntigravityVaultWaiter>();

  constructor(private readonly deps: RunnerAntigravityVaultDependencies) {}

  /** Executes one owner-authorized native Antigravity Vault action on a connected Computer. */
  async execute(
    command: LocalAntigravityVaultCommand,
  ): Promise<LocalAntigravityVaultResult> {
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
    if (!this.deps.supportsAntigravityVault(connection.hello.daemon_version)) {
      throw this.deps.createCapabilityError(
        "Local Computer must be updated before managing native Antigravity accounts",
      );
    }

    const commandId = this.deps.createId();
    const expiresAt =
      command.expiresAt ??
      new Date(Date.now() + ANTIGRAVITY_VAULT_TIMEOUT_MS).toISOString();
    const envelope = parseAgentToDaemonEnvelope({
      type: "execute",
      kind: "antigravity_vault",
      protocol_version: RUNNER_GATEWAY_PROTOCOL_VERSION,
      command_id: commandId,
      runner_id: command.computerId,
      tenant_id: command.tenantId,
      owner_actor_id: command.ownerActorId,
      connection_epoch: connection.connectionEpoch,
      expires_at: expiresAt,
      action: command.action,
      ...(command.accountId ? { account_id: command.accountId } : {}),
      ...(command.displayName ? { display_name: command.displayName } : {}),
      ...(command.priority !== undefined ? { priority: command.priority } : {}),
      ...(command.enabled !== undefined ? { enabled: command.enabled } : {}),
      ...(command.accountIds && command.accountIds.length > 0
        ? { account_ids: [...command.accountIds] }
        : {}),
      ...(command.expectedRevision
        ? { expected_revision: command.expectedRevision }
        : {}),
    });

    const signal = command.signal;
    let onAbort: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = new Promise<AntigravityVaultOutcome>((resolve, reject) => {
      const waitMs = Math.min(
        ANTIGRAVITY_VAULT_TIMEOUT_MS,
        Math.max(1_000, Date.parse(expiresAt) - Date.now()),
      );
      timer = setTimeout(() => {
        reject(
          new LocalAntigravityVaultError(
            "ANTIGRAVITY_VAULT_TIMEOUT",
            "Local Computer did not answer the Antigravity account command",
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
        action: command.action,
        resolve,
        reject,
      });
    });

    let result: AntigravityVaultOutcome;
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
      throw new LocalAntigravityVaultError(
        result.error.code,
        result.error.message,
        result.error.retryable,
      );
    }
    return {
      action: result.action,
      snapshot: result.snapshot,
    };
  }

  /** Receives the Daemon's response to one `execute:antigravity_vault` command. */
  receiveOutcome(
    connection: AntigravityVaultConnectionView,
    envelope: AntigravityVaultOutcome,
  ): void {
    if (
      envelope.runner_id !== connection.runnerId ||
      envelope.connection_epoch !== connection.connectionEpoch ||
      connection.tenantOwners.get(envelope.tenant_id) !==
        envelope.owner_actor_id
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner Antigravity Vault outcome identity mismatch",
      );
    }
    const waiter = this.#waiters.get(envelope.command_id);
    if (!waiter) {
      logAgentEvent("info", "runner.antigravity_vault.late_outcome", {
        runnerId: connection.runnerId,
        commandId: envelope.command_id,
        action: envelope.action,
        outcome: envelope.outcome,
      });
      return;
    }
    if (
      waiter.connection !== connection ||
      waiter.tenantId !== envelope.tenant_id ||
      waiter.ownerActorId !== envelope.owner_actor_id ||
      waiter.action !== envelope.action
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner Antigravity Vault waiter identity mismatch",
      );
    }
    this.#waiters.delete(envelope.command_id);
    waiter.resolve(envelope);
  }

  /** Fails every pending Antigravity Vault command waiting on a disconnected Computer. */
  disconnected(connection: AntigravityVaultConnectionView): void {
    for (const [commandId, waiter] of this.#waiters) {
      if (waiter.connection !== connection) continue;
      this.#waiters.delete(commandId);
      waiter.reject(this.deps.createOfflineError());
    }
  }
}

export function isAntigravityVaultOutcome(
  envelope: DaemonToAgentEnvelope,
): envelope is AntigravityVaultOutcome {
  return envelope.type === "executed" && envelope.kind === "antigravity_vault";
}
