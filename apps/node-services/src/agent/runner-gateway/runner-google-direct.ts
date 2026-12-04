import type {
  AgentToDaemonEnvelope,
  CapabilityGoogleDirectFailed,
  CapabilityGoogleDirectSucceeded,
  DaemonToAgentEnvelope,
  GoogleDirectAction,
  GoogleDirectTokenHealth,
} from "@linger/wire-contracts/runner-gateway/types";
import {
  RUNNER_GATEWAY_PROTOCOL_VERSION,
  parseAgentToDaemonEnvelope,
} from "@linger/wire-contracts/runner-gateway/validator";
import { logAgentEvent } from "../observability/agent-log.js";
import { RunnerGatewayProtocolError } from "./runner-operation.js";

export type LocalGoogleDirectAction = GoogleDirectAction;

export interface LocalGoogleDirectCommand {
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly computerId: string;
  readonly action: LocalGoogleDirectAction;
  readonly arguments?: Record<string, unknown>;
  readonly expiresAt?: string;
  readonly signal?: AbortSignal;
}

export interface LocalGoogleDirectResult {
  readonly action: LocalGoogleDirectAction;
  readonly result: Record<string, unknown>;
  readonly tokenHealth: GoogleDirectTokenHealth;
}

/** The Computer rejected a Direct Google OAuth command or did not answer. */
export class LocalGoogleDirectError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable: boolean,
    readonly tokenHealth?: GoogleDirectTokenHealth,
  ) {
    super(message);
    this.name = "LocalGoogleDirectError";
  }
}

export type GoogleDirectOutcome =
  | CapabilityGoogleDirectSucceeded
  | CapabilityGoogleDirectFailed;

export interface GoogleDirectConnectionView {
  readonly runnerId: string;
  readonly connectionEpoch: number;
  readonly connected: boolean;
  readonly operationReconciled: boolean;
  readonly tenantOwners: ReadonlyMap<string, string>;
  readonly hello: { readonly daemon_version: string };
}

export interface RunnerGoogleDirectDependencies {
  readonly createId: () => string;
  readonly getConnection: (
    computerId: string,
  ) => GoogleDirectConnectionView | undefined;
  readonly sendToCurrentRunner: (
    envelope: AgentToDaemonEnvelope,
  ) => Promise<void>;
  readonly supportsGoogleDirect: (daemonVersion: string) => boolean;
  readonly createOfflineError: () => Error;
  readonly createNotFoundError: () => Error;
  readonly createCapabilityError: (message: string) => Error;
}

interface GoogleDirectWaiter {
  readonly connection: GoogleDirectConnectionView;
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly action: LocalGoogleDirectAction;
  readonly resolve: (outcome: GoogleDirectOutcome) => void;
  readonly reject: (error: unknown) => void;
}

const GOOGLE_DIRECT_TIMEOUT_MS = 30_000;

/**
 * Coordinates capability-gated Direct Google OAuth RPC execution between
 * TeamHub and connected Local Computer Daemons over the Runner Gateway.
 *
 * Older Daemons below the rolling-upgrade floor are refused before sending so
 * unknown wire frames never close live connections. Responses carry only
 * secret-free API results and token health telemetry.
 */
export class RunnerGoogleDirect {
  readonly #waiters = new Map<string, GoogleDirectWaiter>();

  constructor(private readonly deps: RunnerGoogleDirectDependencies) {}

  /** Executes one authorized Direct Google OAuth action on a connected Computer. */
  async execute(
    command: LocalGoogleDirectCommand,
  ): Promise<LocalGoogleDirectResult> {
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
    if (!this.deps.supportsGoogleDirect(connection.hello.daemon_version)) {
      throw this.deps.createCapabilityError(
        "Local Computer must be updated before running Direct Google OAuth RPCs",
      );
    }

    const commandId = this.deps.createId();
    const expiresAt =
      command.expiresAt ??
      new Date(Date.now() + GOOGLE_DIRECT_TIMEOUT_MS).toISOString();
    const envelope = parseAgentToDaemonEnvelope({
      type: "execute",
      kind: "google_direct",
      protocol_version: RUNNER_GATEWAY_PROTOCOL_VERSION,
      command_id: commandId,
      runner_id: command.computerId,
      tenant_id: command.tenantId,
      owner_actor_id: command.ownerActorId,
      connection_epoch: connection.connectionEpoch,
      expires_at: expiresAt,
      action: command.action,
      ...(command.arguments ? { arguments: command.arguments } : {}),
    });

    const signal = command.signal;
    let onAbort: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = new Promise<GoogleDirectOutcome>((resolve, reject) => {
      const waitMs = Math.min(
        GOOGLE_DIRECT_TIMEOUT_MS,
        Math.max(1_000, Date.parse(expiresAt) - Date.now()),
      );
      timer = setTimeout(() => {
        reject(
          new LocalGoogleDirectError(
            "GOOGLE_DIRECT_TIMEOUT",
            "Local Computer did not answer the Direct Google OAuth command",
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

    let result: GoogleDirectOutcome;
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
      throw new LocalGoogleDirectError(
        result.error.code,
        result.error.message,
        result.error.retryable,
        result.token_health,
      );
    }
    return {
      action: result.action,
      result: result.result,
      tokenHealth: result.token_health,
    };
  }

  /** Receives the Daemon's response to one `execute:google_direct` command. */
  receiveOutcome(
    connection: GoogleDirectConnectionView,
    envelope: GoogleDirectOutcome,
  ): void {
    if (
      envelope.runner_id !== connection.runnerId ||
      envelope.connection_epoch !== connection.connectionEpoch ||
      connection.tenantOwners.get(envelope.tenant_id) !==
        envelope.owner_actor_id
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner Direct Google OAuth outcome identity mismatch",
      );
    }
    const waiter = this.#waiters.get(envelope.command_id);
    if (!waiter) {
      logAgentEvent("info", "runner.google_direct.late_outcome", {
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
        "Runner Direct Google OAuth waiter identity mismatch",
      );
    }
    this.#waiters.delete(envelope.command_id);
    waiter.resolve(envelope);
  }

  /** Fails every pending Direct Google OAuth command waiting on a disconnected Computer. */
  disconnected(connection: GoogleDirectConnectionView): void {
    for (const [commandId, waiter] of this.#waiters) {
      if (waiter.connection !== connection) continue;
      this.#waiters.delete(commandId);
      waiter.reject(this.deps.createOfflineError());
    }
  }
}

export function isGoogleDirectOutcome(
  envelope: DaemonToAgentEnvelope,
): envelope is GoogleDirectOutcome {
  return envelope.type === "executed" && envelope.kind === "google_direct";
}
