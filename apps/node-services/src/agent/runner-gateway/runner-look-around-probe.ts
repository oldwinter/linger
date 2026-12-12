import type {
  AgentToDaemonEnvelope,
  CapabilityLookAroundProbeFailed,
  CapabilityLookAroundProbeSucceeded,
  DaemonToAgentEnvelope,
  LookAroundProbeResult,
} from "@linger/wire-contracts/runner-gateway/types";
import {
  RUNNER_GATEWAY_PROTOCOL_VERSION,
  parseAgentToDaemonEnvelope,
} from "@linger/wire-contracts/runner-gateway/validator";
import { logAgentEvent } from "../observability/agent-log.js";
import { RunnerGatewayProtocolError } from "./runner-operation.js";

export const DEFAULT_LOOK_AROUND_PROBE_TIMEOUT_MS = 10_000;
export const MIN_LOOK_AROUND_PROBE_TIMEOUT_MS = 500;
export const MAX_LOOK_AROUND_PROBE_TIMEOUT_MS = 15_000;
export const MAX_LOOK_AROUND_PROBE_SCOPE_REPOS = 20;

const LOOK_AROUND_PROBE_RPC_GRACE_MS = 4_000;

export interface LocalLookAroundProbeCommand {
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly computerId: string;
  readonly workspaceGrantId: string;
  readonly scopeRepos?: readonly string[];
  readonly checkWake?: boolean;
  readonly includeGh?: boolean;
  readonly timeoutMs?: number;
  readonly expiresAt?: string;
  readonly signal?: AbortSignal;
}

export type LocalLookAroundProbeResult = LookAroundProbeResult;

/** The Computer rejected a Stage-0 look_around_probe RPC or did not answer. */
export class LocalLookAroundProbeError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "LocalLookAroundProbeError";
  }
}

export type LookAroundProbeOutcome =
  | CapabilityLookAroundProbeSucceeded
  | CapabilityLookAroundProbeFailed;

export interface LookAroundProbeConnectionView {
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

export interface RunnerLookAroundProbeDependencies {
  readonly createId: () => string;
  readonly getConnection: (
    computerId: string,
  ) => LookAroundProbeConnectionView | undefined;
  readonly sendToCurrentRunner: (
    envelope: AgentToDaemonEnvelope,
  ) => Promise<void>;
  readonly supportsLookAroundProbe: (daemonVersion: string) => boolean;
  readonly createOfflineError: () => Error;
  readonly createNotFoundError: () => Error;
  readonly createCapabilityError: (message: string) => Error;
}

interface ProbeWaiter {
  readonly connection: LookAroundProbeConnectionView;
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly settle: (outcome: LookAroundProbeOutcome) => void;
  readonly fail: (error: unknown) => void;
}

function resolveProbeTimeoutMs(timeoutMs?: number): number {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs)) {
    return DEFAULT_LOOK_AROUND_PROBE_TIMEOUT_MS;
  }
  const truncated = Math.trunc(timeoutMs);
  return Math.max(
    MIN_LOOK_AROUND_PROBE_TIMEOUT_MS,
    Math.min(MAX_LOOK_AROUND_PROBE_TIMEOUT_MS, truncated),
  );
}

/**
 * Coordinates strictly read-only, zero-token Stage-0 Look Around fingerprint
 * and host wake-state probes over the Runner Gateway.
 *
 * Older Daemons below the rolling-upgrade floor are refused before sending so
 * unknown frames never close live sockets, allowing TeamHub to fail open to a
 * Stage-1 sweep gracefully.
 */
export class RunnerLookAroundProbe {
  readonly #pending = new Map<string, ProbeWaiter>();

  constructor(private readonly deps: RunnerLookAroundProbeDependencies) {}

  async probe(
    command: LocalLookAroundProbeCommand,
  ): Promise<LocalLookAroundProbeResult> {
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
    if (!this.deps.supportsLookAroundProbe(connection.hello.daemon_version)) {
      throw this.deps.createCapabilityError(
        "Local Computer does not yet advertise Stage-0 look_around_probe support",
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
      throw new LocalLookAroundProbeError(
        "LOOK_AROUND_PROBE_GRANT_UNAVAILABLE",
        "Workspace grant is not authorized on this Local Computer",
        false,
      );
    }

    const scopeRepos = (command.scopeRepos ?? [])
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0 && entry.length <= 200)
      .slice(0, MAX_LOOK_AROUND_PROBE_SCOPE_REPOS);
    const timeoutMs = resolveProbeTimeoutMs(command.timeoutMs);
    const commandId = this.deps.createId();
    const expiresAt =
      command.expiresAt ??
      new Date(
        Date.now() + timeoutMs + LOOK_AROUND_PROBE_RPC_GRACE_MS,
      ).toISOString();

    const envelope = parseAgentToDaemonEnvelope({
      type: "execute",
      kind: "look_around_probe",
      protocol_version: RUNNER_GATEWAY_PROTOCOL_VERSION,
      command_id: commandId,
      runner_id: command.computerId,
      tenant_id: command.tenantId,
      owner_actor_id: command.ownerActorId,
      connection_epoch: connection.connectionEpoch,
      expires_at: expiresAt,
      workspace_grant_id: command.workspaceGrantId,
      ...(scopeRepos.length > 0 ? { scope_repos: scopeRepos } : {}),
      ...(command.checkWake !== undefined
        ? { check_wake: command.checkWake }
        : {}),
      ...(command.includeGh !== undefined
        ? { include_gh: command.includeGh }
        : {}),
      timeout_ms: timeoutMs,
    });

    const outcome = await this.#awaitOutcome(
      commandId,
      connection,
      command.tenantId,
      command.ownerActorId,
      expiresAt,
      envelope,
      command.signal,
    );
    if (outcome.outcome === "failed") {
      throw new LocalLookAroundProbeError(
        outcome.error.code,
        outcome.error.message,
        outcome.error.retryable,
      );
    }
    return outcome.result;
  }

  async #awaitOutcome(
    commandId: string,
    connection: LookAroundProbeConnectionView,
    tenantId: string,
    ownerActorId: string,
    expiresAt: string,
    envelope: AgentToDaemonEnvelope,
    signal?: AbortSignal,
  ): Promise<LookAroundProbeOutcome> {
    let onAbort: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const response = new Promise<LookAroundProbeOutcome>((resolve, reject) => {
      const waitMs = Math.min(
        MAX_LOOK_AROUND_PROBE_TIMEOUT_MS + LOOK_AROUND_PROBE_RPC_GRACE_MS,
        Math.max(1_000, Date.parse(expiresAt) - Date.now()),
      );
      timer = setTimeout(() => {
        reject(
          new LocalLookAroundProbeError(
            "LOOK_AROUND_PROBE_TIMEOUT",
            "Local Computer did not answer the Stage-0 Look Around probe",
            true,
          ),
        );
      }, waitMs);
      timer.unref();
      onAbort = () => reject(signal?.reason);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#pending.set(commandId, {
        connection,
        tenantId,
        ownerActorId,
        settle: resolve,
        fail: reject,
      });
    });

    try {
      const [, result] = await Promise.all([
        this.deps.sendToCurrentRunner(envelope),
        response,
      ]);
      return result;
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      this.#pending.delete(commandId);
    }
  }

  receiveOutcome(
    connection: LookAroundProbeConnectionView,
    envelope: LookAroundProbeOutcome,
  ): void {
    if (
      envelope.runner_id !== connection.runnerId ||
      envelope.connection_epoch !== connection.connectionEpoch ||
      connection.tenantOwners.get(envelope.tenant_id) !==
        envelope.owner_actor_id
    ) {
      throw new RunnerGatewayProtocolError(
        "Runner Look Around probe outcome identity mismatch",
      );
    }
    const waiter = this.#pending.get(envelope.command_id);
    if (!waiter) {
      logAgentEvent("info", "runner.look_around_probe.late_outcome", {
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
        "Runner Look Around probe waiter identity mismatch",
      );
    }
    this.#pending.delete(envelope.command_id);
    waiter.settle(envelope);
  }

  disconnected(connection: LookAroundProbeConnectionView): void {
    for (const [commandId, waiter] of this.#pending) {
      if (waiter.connection !== connection) continue;
      this.#pending.delete(commandId);
      waiter.fail(this.deps.createOfflineError());
    }
  }
}

export function isLookAroundProbeOutcome(
  envelope: DaemonToAgentEnvelope,
): envelope is LookAroundProbeOutcome {
  return envelope.type === "executed" && envelope.kind === "look_around_probe";
}
