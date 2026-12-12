import type {
  AgentToDaemonEnvelope,
  CapabilityRoutinePrecheckFailed,
  CapabilityRoutinePrecheckSucceeded,
  DaemonToAgentEnvelope,
  RoutinePrecheckResult,
} from "@linger/wire-contracts/runner-gateway/types";
import {
  RUNNER_GATEWAY_PROTOCOL_VERSION,
  parseAgentToDaemonEnvelope,
} from "@linger/wire-contracts/runner-gateway/validator";
import { logAgentEvent } from "../observability/agent-log.js";
import { RunnerGatewayProtocolError } from "./runner-operation.js";

export const DEFAULT_ROUTINE_PRECHECK_TIMEOUT_MS = 15_000;
export const MIN_ROUTINE_PRECHECK_TIMEOUT_MS = 500;
export const MAX_ROUTINE_PRECHECK_TIMEOUT_MS = 30_000;
export const MAX_ROUTINE_PRECHECK_COMMAND_LENGTH = 2_048;

const ROUTINE_PRECHECK_RPC_GRACE_MS = 5_000;

export interface LocalRoutinePrecheckCommand {
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly computerId: string;
  readonly workspaceGrantId: string;
  readonly command: string;
  readonly timeoutMs?: number;
  readonly expiresAt?: string;
  readonly signal?: AbortSignal;
}

export type LocalRoutinePrecheckResult = RoutinePrecheckResult;

/** The Computer rejected a routine_precheck command or did not answer. */
export class LocalRoutinePrecheckError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "LocalRoutinePrecheckError";
  }
}

export type RoutinePrecheckOutcome =
  | CapabilityRoutinePrecheckSucceeded
  | CapabilityRoutinePrecheckFailed;

export interface RoutinePrecheckConnectionView {
  readonly runnerId: string;
  readonly connectionEpoch: number;
  readonly connected: boolean;
  readonly operationReconciled: boolean;
  readonly tenantOwners: ReadonlyMap<string, string>;
  readonly hello: {
    readonly daemon_version: string;
    readonly workspace_grants: ReadonlyArray<{
      readonly grant_id: string;
      readonly tenant_id: string;
      readonly scope?: string;
    }>;
  };
}

export interface RunnerRoutinePrecheckDependencies {
  readonly createId: () => string;
  readonly getConnection: (
    computerId: string,
  ) => RoutinePrecheckConnectionView | undefined;
  readonly sendToCurrentRunner: (
    envelope: AgentToDaemonEnvelope,
  ) => Promise<void>;
  readonly supportsRoutinePrecheck: (daemonVersion: string) => boolean;
  readonly createOfflineError: () => Error;
  readonly createNotFoundError: () => Error;
  readonly createCapabilityError: (message: string) => Error;
}

interface RoutinePrecheckWaiter {
  readonly connection: RoutinePrecheckConnectionView;
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly resolve: (outcome: RoutinePrecheckOutcome) => void;
  readonly reject: (error: unknown) => void;
}

function clampTimeoutMs(timeoutMs?: number): number {
  if (timeoutMs === undefined) return DEFAULT_ROUTINE_PRECHECK_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs)) return DEFAULT_ROUTINE_PRECHECK_TIMEOUT_MS;
  const rounded = Math.trunc(timeoutMs);
  if (rounded < MIN_ROUTINE_PRECHECK_TIMEOUT_MS) {
    return MIN_ROUTINE_PRECHECK_TIMEOUT_MS;
  }
  if (rounded > MAX_ROUTINE_PRECHECK_TIMEOUT_MS) {
    return MAX_ROUTINE_PRECHECK_TIMEOUT_MS;
  }
  return rounded;
}

/**
 * Coordinates read-only Routine precheck RPCs between TeamHub and connected
 * Local Computer Daemons over the Runner Gateway.
 *
 * Older Daemons below the rolling-upgrade floor are refused before sending so
 * unknown frames never close live sockets, letting TeamHub fall back gracefully.
 */
export class RunnerRoutinePrecheck {
  readonly #waiters = new Map<string, RoutinePrecheckWaiter>();

  constructor(private readonly deps: RunnerRoutinePrecheckDependencies) {}

  /** Executes one read-only Routine precheck inside an authorized WorkspaceGrant. */
  async execute(
    command: LocalRoutinePrecheckCommand,
  ): Promise<LocalRoutinePrecheckResult> {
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
    if (!this.deps.supportsRoutinePrecheck(connection.hello.daemon_version)) {
      throw this.deps.createCapabilityError(
        "Local Computer must be updated before running sandboxed Routine prechecks",
      );
    }
    const grant = connection.hello.workspace_grants.find(
      ({ grant_id }) => grant_id === command.workspaceGrantId,
    );
    if (
      !grant ||
      grant.tenant_id !== command.tenantId ||
      grant.scope !== "owner"
    ) {
      throw new LocalRoutinePrecheckError(
        "ROUTINE_PRECHECK_GRANT_UNAVAILABLE",
        "Workspace grant is not authorized on this Local Computer",
        false,
      );
    }
    const trimmedCommand = command.command.trim();
    if (
      trimmedCommand.length === 0 ||
      command.command.length > MAX_ROUTINE_PRECHECK_COMMAND_LENGTH
    ) {
      throw new LocalRoutinePrecheckError(
        "ROUTINE_PRECHECK_INVALID",
        "Routine precheck command is invalid",
        false,
      );
    }

    const timeoutMs = clampTimeoutMs(command.timeoutMs);
    const commandId = this.deps.createId();
    const expiresAt =
      command.expiresAt ??
      new Date(
        Date.now() + timeoutMs + ROUTINE_PRECHECK_RPC_GRACE_MS,
      ).toISOString();
    const envelope = parseAgentToDaemonEnvelope({
      type: "execute",
      kind: "routine_precheck",
      protocol_version: RUNNER_GATEWAY_PROTOCOL_VERSION,
      command_id: commandId,
      runner_id: command.computerId,
      tenant_id: command.tenantId,
      owner_actor_id: command.ownerActorId,
      connection_epoch: connection.connectionEpoch,
      expires_at: expiresAt,
      workspace_grant_id: command.workspaceGrantId,
      command: trimmedCommand,
      timeout_ms: timeoutMs,
    });

    const signal = command.signal;
    let onAbort: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = new Promise<RoutinePrecheckOutcome>((resolve, reject) => {
      const waitMs = Math.min(
        MAX_ROUTINE_PRECHECK_TIMEOUT_MS + ROUTINE_PRECHECK_RPC_GRACE_MS,
        Math.max(1_000, Date.parse(expiresAt) - Date.now()),
      );
      timer = setTimeout(() => {
        reject(
          new LocalRoutinePrecheckError(
            "ROUTINE_PRECHECK_TIMEOUT",
            "Local Computer did not answer the Routine precheck command",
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
    });

    let result: RoutinePrecheckOutcome;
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
      throw new LocalRoutinePrecheckError(
        result.error.code,
        result.error.message,
        result.error.retryable,
      );
    }
    return result.result;
  }

  /** Receives the Daemon's response to one `execute:routine_precheck` command. */
  receiveOutcome(
    connection: RoutinePrecheckConnectionView,
    envelope: RoutinePrecheckOutcome,
  ): void {
    if (
      envelope.runner_id !== connection.runnerId ||
      envelope.connection_epoch !== connection.connectionEpoch ||
      connection.tenantOwners.get(envelope.tenant_id) !==
        envelope.owner_actor_id
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner Routine precheck outcome identity mismatch",
      );
    }
    const waiter = this.#waiters.get(envelope.command_id);
    if (!waiter) {
      logAgentEvent("info", "runner.routine_precheck.late_outcome", {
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
        "Runner Routine precheck waiter identity mismatch",
      );
    }
    this.#waiters.delete(envelope.command_id);
    waiter.resolve(envelope);
  }

  /** Fails every pending Routine precheck waiting on a disconnected Computer. */
  disconnected(connection: RoutinePrecheckConnectionView): void {
    for (const [commandId, waiter] of this.#waiters) {
      if (waiter.connection !== connection) continue;
      this.#waiters.delete(commandId);
      waiter.reject(this.deps.createOfflineError());
    }
  }
}

export function isRoutinePrecheckOutcome(
  envelope: DaemonToAgentEnvelope,
): envelope is RoutinePrecheckOutcome {
  return envelope.type === "executed" && envelope.kind === "routine_precheck";
}
