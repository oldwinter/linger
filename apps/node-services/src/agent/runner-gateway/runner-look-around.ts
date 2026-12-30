import { sha256Hex } from "@linger/service-kit/node";
import type { ContextViewRef } from "@linger/wire-contracts/runner-gateway/types";
import {
  encodeExecutionContextRef,
  type ExecutionContextKey,
  type ExecutionContextRef,
} from "../executor/context-ref.js";
import type { LocalRuntimeType } from "../executor/provider.js";
import type {
  RunnerOperation,
  RunnerOperationTarget,
} from "./runner-operation.js";
import { resolveLookAroundTaskTierRoute } from "./look-around-task-tier.js";
import type {
  HybridRouterBridgeProvider,
  TaskTierGatewayView,
} from "../../task-tier-routing.js";

export const DEFAULT_LOOK_AROUND_MAX_DURATION_SEC = 180;
export const MIN_LOOK_AROUND_MAX_DURATION_SEC = 1;
export const MAX_LOOK_AROUND_MAX_DURATION_SEC = 1800;

export interface RuntimeSecurityCapabilities {
  readonly isolatedHome: boolean;
  readonly forcedApprovalFlags: boolean;
  readonly readOnlySweepHardEnforced: boolean;
  readonly unverifiedIsolation: boolean;
}

export const RUNTIME_SECURITY_CAPABILITIES: Readonly<
  Record<LocalRuntimeType, RuntimeSecurityCapabilities>
> = {
  codex: {
    isolatedHome: true,
    forcedApprovalFlags: true,
    readOnlySweepHardEnforced: true,
    unverifiedIsolation: false,
  },
  claude: {
    isolatedHome: true,
    forcedApprovalFlags: true,
    readOnlySweepHardEnforced: true,
    unverifiedIsolation: false,
  },
  pi: {
    isolatedHome: true,
    forcedApprovalFlags: true,
    readOnlySweepHardEnforced: true,
    unverifiedIsolation: false,
  },
  antigravity: {
    isolatedHome: true,
    forcedApprovalFlags: true,
    readOnlySweepHardEnforced: true,
    unverifiedIsolation: false,
  },
  acp: {
    isolatedHome: false,
    forcedApprovalFlags: false,
    readOnlySweepHardEnforced: false,
    unverifiedIsolation: true,
  },
  gemini: {
    isolatedHome: true,
    forcedApprovalFlags: true,
    readOnlySweepHardEnforced: false,
    unverifiedIsolation: true,
  },
  cursor: {
    isolatedHome: true,
    forcedApprovalFlags: false,
    readOnlySweepHardEnforced: false,
    unverifiedIsolation: true,
  },
  opencode: {
    isolatedHome: true,
    forcedApprovalFlags: false,
    readOnlySweepHardEnforced: false,
    unverifiedIsolation: true,
  },
  hermes: {
    isolatedHome: true,
    forcedApprovalFlags: false,
    readOnlySweepHardEnforced: false,
    unverifiedIsolation: true,
  },
  dsh: {
    isolatedHome: true,
    forcedApprovalFlags: true,
    readOnlySweepHardEnforced: true,
    unverifiedIsolation: false,
  },
};

export function supportsLookAroundReadOnlySweep(
  runtimeType: LocalRuntimeType,
): boolean {
  const caps = RUNTIME_SECURITY_CAPABILITIES[runtimeType];
  return Boolean(
    caps && caps.readOnlySweepHardEnforced && !caps.unverifiedIsolation,
  );
}

export interface LocalLookAroundSweepCommand {
  readonly tenantId: string;
  readonly ownerActorId: string;
  readonly computerId: string;
  readonly agentId: string;
  readonly runId: string;
  readonly runtimeType: LocalRuntimeType;
  readonly runtimeOverride?: LocalRuntimeType;
  readonly modelId: string;
  readonly modelOverride?: string;
  readonly reasoningEffort?: string;
  readonly reasoningEffortOverride?: string;
  readonly workspaceGrantId: string;
  readonly assignmentRevision: number;
  readonly policyMode: "read_only_sweep";
  readonly prompt: string;
  readonly maxDurationSec: number;
  readonly signal?: AbortSignal;
}

export interface LocalLookAroundSweepResult {
  readonly runId: string;
  readonly operationId: string;
  readonly finalResponse: string;
}

/** A Look Around sweep failed during dispatch or execution. */
export class LocalLookAroundSweepError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "LocalLookAroundSweepError";
  }
}

export interface RunnerLookAroundConnectionView {
  readonly connected: boolean;
  readonly operationReconciled: boolean;
  readonly tenantOwners: ReadonlyMap<string, string>;
}

export interface RunnerLookAroundDependencies {
  readonly getConnection: (
    computerId: string,
  ) => RunnerLookAroundConnectionView | undefined;
  readonly ensureReadyLocalAgentRunner: (options: {
    readonly placement: {
      readonly type: "local";
      readonly tenantId: string;
      readonly ownerActorId: string;
      readonly computerId: string;
      readonly runtimeType: LocalRuntimeType;
      readonly workspaceGrantId: string;
      readonly assignmentRevision: number;
    };
    readonly modelId: string;
    readonly reasoningEffort?: string;
    readonly agentId: string;
    readonly signal?: AbortSignal;
  }) => Promise<number>;
  readonly ensureAgentCliCredential?: (options: {
    readonly computerId: string;
    readonly tenantId: string;
    readonly agentId: string;
    readonly runnerRevision: number;
    readonly workspaceGrantId: string;
    readonly signal?: AbortSignal;
  }) => Promise<void>;
  readonly revokeAgentRunTokens?: (options: {
    readonly tenantId: string;
    readonly agentId: string;
    readonly runId: string;
  }) => Promise<void>;
  readonly publishEmptyContextView?: (input: {
    readonly computerId: string;
    readonly ref: ExecutionContextRef;
    readonly contextKey: ExecutionContextKey;
    readonly runtimeInstanceId: string;
    readonly signal: AbortSignal;
  }) => Promise<{ readonly viewDigest: string; release(): void } | undefined>;
  readonly startOperation: (
    target: RunnerOperationTarget,
  ) => Promise<RunnerOperation>;
  readonly taskTierGateway?: TaskTierGatewayView;
  readonly hybridRouterBridge?: HybridRouterBridgeProvider;
  readonly createOfflineError: () => Error;
  readonly createNotFoundError: () => Error;
}

/**
 * Dispatches one autonomous Look Around read-only sweep operation to a
 * connected Local Computer Daemon with `policy_mode: "read_only_sweep"`
 * strictly enforced.
 */
export class RunnerLookAround {
  constructor(private readonly deps: RunnerLookAroundDependencies) {}

  async runSweep(
    command: LocalLookAroundSweepCommand,
  ): Promise<LocalLookAroundSweepResult> {
    command.signal?.throwIfAborted();
    if (command.policyMode !== "read_only_sweep") {
      throw new LocalLookAroundSweepError(
        "LOOK_AROUND_POLICY_MODE_INVALID",
        'Look Around sweeps require policy_mode "read_only_sweep"',
        false,
      );
    }
    if (!supportsLookAroundReadOnlySweep(command.runtimeType)) {
      throw new LocalLookAroundSweepError(
        "LOOK_AROUND_RUNTIME_UNSUPPORTED",
        `Runtime "${command.runtimeType}" does not guarantee hard read-only sweep enforcement; switch to a supported runtime (codex, claude, pi, or antigravity) or upgrade to a verified release`,
        false,
      );
    }
    if (
      command.runtimeOverride &&
      !supportsLookAroundReadOnlySweep(command.runtimeOverride)
    ) {
      throw new LocalLookAroundSweepError(
        "LOOK_AROUND_RUNTIME_UNSUPPORTED",
        `Override runtime "${command.runtimeOverride}" does not guarantee hard read-only sweep enforcement; switch to a supported runtime (codex, claude, pi, or antigravity)`,
        false,
      );
    }

    const connection = this.deps.getConnection(command.computerId);
    if (!connection?.connected || !connection.operationReconciled) {
      throw this.deps.createOfflineError();
    }
    if (
      connection.tenantOwners.get(command.tenantId) !== command.ownerActorId
    ) {
      throw this.deps.createNotFoundError();
    }

    let effectiveRuntimeOverride = command.runtimeOverride;
    let effectiveModelOverride = command.modelOverride;
    if (this.deps.taskTierGateway) {
      const tierRoute = resolveLookAroundTaskTierRoute({
        gateway: this.deps.taskTierGateway,
        computerId: command.computerId,
        bridgeProvider: this.deps.hybridRouterBridge,
        runtimeType: command.runtimeType,
        modelId: command.modelId,
        ...(command.runtimeOverride
          ? { runtimeOverride: command.runtimeOverride }
          : {}),
        ...(command.modelOverride
          ? { modelOverride: command.modelOverride }
          : {}),
        ...((command.reasoningEffortOverride ?? command.reasoningEffort)
          ? {
              reasoningEffort:
                command.reasoningEffortOverride ?? command.reasoningEffort,
            }
          : {}),
        supportsReadOnlySweep: supportsLookAroundReadOnlySweep,
      });
      if (tierRoute.kind === "blocked") {
        throw new LocalLookAroundSweepError(
          tierRoute.code,
          tierRoute.message,
          tierRoute.retryable,
        );
      }
      if (tierRoute.kind === "offload_local") {
        effectiveRuntimeOverride = "pi";
        effectiveModelOverride = tierRoute.modelId;
      } else if (tierRoute.kind === "failover_cloud") {
        effectiveRuntimeOverride = tierRoute.runtimeType;
        effectiveModelOverride = tierRoute.modelId;
      }
    }

    const boundedDurationSec = Math.min(
      MAX_LOOK_AROUND_MAX_DURATION_SEC,
      Math.max(
        MIN_LOOK_AROUND_MAX_DURATION_SEC,
        Math.trunc(
          command.maxDurationSec || DEFAULT_LOOK_AROUND_MAX_DURATION_SEC,
        ),
      ),
    );
    const timeoutController = new AbortController();
    let timedOut = false;
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      timeoutController.abort(
        new LocalLookAroundSweepError(
          "LOOK_AROUND_TIMEOUT",
          `Look Around sweep timed out after ${boundedDurationSec}s`,
          true,
        ),
      );
    }, boundedDurationSec * 1_000);
    timeoutTimer.unref();

    const combinedSignal = command.signal
      ? AbortSignal.any([command.signal, timeoutController.signal])
      : timeoutController.signal;

    const placement = {
      type: "local" as const,
      tenantId: command.tenantId,
      ownerActorId: command.ownerActorId,
      computerId: command.computerId,
      runtimeType: command.runtimeType,
      workspaceGrantId: command.workspaceGrantId,
      assignmentRevision: command.assignmentRevision,
    };

    const ref = {
      kind: "alter_ego" as const,
      agentId: command.agentId,
      taskId: `look_around_${command.runId}`,
    };
    const executionContextKey = encodeExecutionContextRef(ref);
    const runtimeInstanceId = `look_around:${command.runId}`;
    let publishedView:
      | { readonly viewDigest: string; release(): void }
      | undefined;

    try {
      const runnerRevision = await this.deps.ensureReadyLocalAgentRunner({
        placement,
        modelId: command.modelId,
        ...(command.reasoningEffort
          ? { reasoningEffort: command.reasoningEffort }
          : {}),
        agentId: command.agentId,
        signal: combinedSignal,
      });

      if (this.deps.ensureAgentCliCredential) {
        await this.deps.ensureAgentCliCredential({
          computerId: command.computerId,
          tenantId: command.tenantId,
          agentId: command.agentId,
          runnerRevision,
          workspaceGrantId: command.workspaceGrantId,
          signal: combinedSignal,
        });
      }

      let contextViewRef: ContextViewRef;
      if (this.deps.publishEmptyContextView) {
        publishedView = await this.deps.publishEmptyContextView({
          computerId: command.computerId,
          ref,
          contextKey: executionContextKey,
          runtimeInstanceId,
          signal: combinedSignal,
        });
      }
      if (publishedView) {
        contextViewRef = { view_digest: publishedView.viewDigest };
      } else {
        contextViewRef = {
          view_digest: sha256Hex(
            JSON.stringify({
              version: 1,
              execution_context_key: executionContextKey,
              runtime_instance_id: runtimeInstanceId,
              mappings: [],
              skills: [],
            }),
          ),
        };
      }

      const operation = await this.deps.startOperation({
        runKind: "proactive",
        tenantId: command.tenantId,
        ownerActorId: command.ownerActorId,
        runnerId: command.computerId,
        agentId: command.agentId,
        workspaceGrantId: command.workspaceGrantId,
        executionContextKey,
        runtimeInstanceId,
        contextViewRef,
        ...(effectiveRuntimeOverride
          ? { runtimeOverride: effectiveRuntimeOverride }
          : {}),
        ...(effectiveModelOverride
          ? { modelOverride: effectiveModelOverride }
          : {}),
        ...(command.reasoningEffortOverride
          ? { reasoningEffortOverride: command.reasoningEffortOverride }
          : {}),
        signal: combinedSignal,
        request: {
          kind: "run.start",
          runtime: {
            type: command.runtimeType,
            model: command.modelId,
            ...(command.reasoningEffort
              ? { reasoning_effort: command.reasoningEffort }
              : {}),
          },
          session_options: {
            thread_name: "Look Around",
          },
          session: command.runtimeType === "codex" ? { threadId: "" } : {},
          input: {
            type: "text",
            text: command.prompt,
          },
          run_context: {
            execution_run_ref: command.runId,
            source_inbox_ids: [],
            permission_review: true,
            policy_mode: "read_only_sweep",
          },
          run_resources: {
            mcp_servers: [],
          },
        },
      });

      const onAbort = () => {
        void operation
          .cancel(timedOut ? "look_around_timeout" : "look_around_aborted")
          .catch(() => undefined);
      };
      combinedSignal.addEventListener("abort", onAbort, { once: true });
      try {
        const drainEvents = (async () => {
          for await (const _event of operation.events) {
            // Drain stream so operation.result settles cleanly.
          }
        })();
        const result = await operation.result;
        await drainEvents.catch(() => undefined);
        return {
          runId: command.runId,
          operationId: operation.operationId,
          finalResponse: result.final_response ?? "",
        };
      } finally {
        combinedSignal.removeEventListener("abort", onAbort);
      }
    } catch (error) {
      if (timedOut) {
        throw new LocalLookAroundSweepError(
          "LOOK_AROUND_TIMEOUT",
          `Look Around sweep timed out after ${boundedDurationSec}s`,
          true,
        );
      }
      throw error;
    } finally {
      clearTimeout(timeoutTimer);
      publishedView?.release();
      if (this.deps.revokeAgentRunTokens) {
        await this.deps
          .revokeAgentRunTokens({
            tenantId: command.tenantId,
            agentId: command.agentId,
            runId: command.runId,
          })
          .catch(() => undefined);
      }
    }
  }
}
