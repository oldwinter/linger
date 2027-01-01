import type { ExecutionContextRef } from "./context-ref.js";
import type { McpDescriptor } from "./ghost.js";
import type { CliRunContext, AgentInput } from "./provider.js";
import type { ToolRunContext } from "./types.js";
import { asError, displayText } from "@linger/service-kit";
import type {
  OpaqueObject,
  ContextViewRef,
  LocalMcpRelayDescriptor,
  LocalRunResources,
  RuntimeConfig,
} from "@linger/wire-contracts/runner-gateway/types";
import { createTeamHubAgentRuntimeStateClient } from "@linger/wire-contracts/teamhub-internal/client";
import type { AgentLogger } from "../observability/agent-log.js";
import type {
  ContextViewContent,
  ContextViewSkill,
  ContextViewSnapshot,
} from "../runner-gateway/context-view-content.js";
import { isAgentRunnerDesiredStateError } from "../runner-gateway/remote-run-failure.js";
import {
  LocalComputerModelError,
  LocalComputerOfflineError,
  LocalRuntimeAdmissionUnavailableError,
  reasoningEffortRank,
  resolveSupportedReasoningEffort,
  type LocalAgentRunnerManagement,
  type LocalRuntimeModelDefinition,
} from "../runner-gateway/local-computer-management.js";
import type {
  LocalMcpRelayRegistrar,
  LocalMcpRelayServer,
} from "../runner-gateway/local-mcp-relay.js";
import {
  RemoteCodexProvider,
  type RemoteContextRunResourceResolver,
  type RemoteRuntimeDispatcher,
} from "../runner-gateway/remote-codex-provider.js";
import type {
  AntigravityModelRecoveryBudget,
  LocalContextRunIdentity,
  LocalContextViewIdentity,
  RunnerAgentCliCredentialController,
  RunnerContextDebugInspector,
  RunnerGateway,
  RunnerOperationDispatcher,
  RunnerOperationTarget,
} from "../runner-gateway/runner-gateway.js";
import type { LocalRuntimeSettings } from "../runtime-settings.js";
import type {
  ContextRuntimeBackend,
  ContextRuntimeBackendRequest,
  ContextRuntimeSkillDescriptor,
} from "./activation.js";
import type { RunPreparationOptions } from "./run-preparation.js";
import type { RuntimeViewPlan } from "./workspace.js";
import {
  instructionTierForContextWindow,
  type InstructionTier,
} from "../prompt/instruction-tier.js";
import {
  isWindowsShellDialect,
  shellDialectFromPlatform,
  type ShellDialect,
} from "../prompt/index.js";

type CliRunContextScope = CliRunContext["scope"];

export interface TeamHubCliConfigurationSource {
  readonly baseUrl: string;
  readonly serviceToken: string;
}

export interface TeamHubCliRunContext {
  readonly run_id?: string;
  /** The Context the CLI acts for; the Computer writes it to config.json. */
  readonly scope: CliRunContextScope;
}

/** Per-run CLI fields; the Computer writes them to `.teamhub/cli/`. */
export function buildTeamHubCliRunContext(options: {
  readonly ref: ExecutionContextRef;
  readonly runId?: string;
}): TeamHubCliRunContext {
  return {
    ...(options.runId ? { run_id: options.runId } : {}),
    scope: cliScope(options.ref),
  };
}

function cliScope(ref: ExecutionContextRef): CliRunContextScope {
  return ref.kind === "document"
    ? { kind: "document", id: ref.documentId }
    : ref.kind === "alter_ego"
      ? { kind: "task", id: ref.taskId }
      : { kind: "room", id: ref.roomId };
}

/**
 * `ensure` asks the Runner Gateway to install the Agent's long-term CLI
 * credential on the Computer; it sends nothing while the Computer holds it
 * for the current placement. Each Run ensures before it starts; nothing
 * renews a held credential.
 */
export function createRuntimeTeamHubCliConfiguration(options: {
  readonly ensure: (signal: AbortSignal) => Promise<void>;
  /** Builds the per-run CLI context for the active Run. */
  readonly buildRunContext?: (state: {
    readonly runId?: string;
  }) => TeamHubCliRunContext;
}) {
  let activeRunId: string | undefined;
  const refresh = async (signal: AbortSignal): Promise<void> => {
    signal.throwIfAborted();
    await options.ensure(signal);
  };
  return {
    refresh,
    async prepareRunInput(
      input: AgentInput,
      signal: AbortSignal,
    ): Promise<AgentInput> {
      await refresh(signal);
      const cliRunContext = options.buildRunContext?.({ runId: activeRunId });
      return cliRunContext ? { ...input, cliRunContext } : input;
    },
    setActiveRunContext(context: ToolRunContext | null): void {
      activeRunId = context?.runId;
    },
  };
}

type RuntimeStateClient = ReturnType<
  typeof createTeamHubAgentRuntimeStateClient
>;

/**
 * Posts one native Runtime question card through TeamHub. A failure throws a
 * message saying whether TeamHub refused the card or the outcome is unknown
 * and the card may already be in the Room.
 */
export const createRuntimeQuestion = async (
  teamhub: Parameters<typeof createTeamHubAgentRuntimeStateClient>[0],
  body: Parameters<RuntimeStateClient["createRuntimeHumanInteraction"]>[0],
  signal: AbortSignal,
  logger: AgentLogger,
): Promise<OpaqueObject> => {
  const fields = {
    execution_run_ref: body.execution_run_ref,
    operation_id: body.operation_id,
    request_id: displayText(body.request.request_id),
  };
  let response: Response;
  try {
    response = await createTeamHubAgentRuntimeStateClient(
      teamhub,
    ).createRuntimeHumanInteraction(
      body,
      AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    );
  } catch (error) {
    if (signal.aborted) throw error;
    logger.log("warn", "runtime_question.create_failed", {
      ...fields,
      outcome: "unknown",
      error: error instanceof Error ? error.message : displayText(error),
    });
    throw new Error(
      "Posting the question timed out or lost its connection, so the card may already be in the Room. Check the Room before asking again; do not post it twice.",
      { cause: error },
    );
  }
  if (response.ok) return (await response.json()) as OpaqueObject;
  const error = await response.json().then(
    (parsed: { error?: { code?: unknown; message?: unknown } }) => parsed.error,
    () => undefined,
  );
  const code = typeof error?.code === "string" ? error.code : "";
  const message = typeof error?.message === "string" ? error.message : "";
  const refused = response.status < 500;
  logger.log("warn", "runtime_question.create_failed", {
    ...fields,
    outcome: refused ? "refused" : "unknown",
    status: response.status,
    code,
  });
  const answer = `TeamHub answered ${response.status}${code ? ` ${code}` : ""}${message ? `: ${message}` : ""}`;
  throw new Error(
    response.status === 400
      ? `The question was not posted (${answer}). Correct the input and ask again.`
      : refused
        ? `The question was not posted (${answer}). This Run can no longer ask questions; do not post it again.`
        : `The question may not have been posted (${answer}). Check the Room before asking again; do not post it twice.`,
  );
};

const RUNTIME_WORKSPACE = "/workspace";
const DEFAULT_RELAY_CAPABILITY_TTL_MS = 24 * 60 * 60 * 1_000;

export interface LocalContextRuntimeGateway
  extends
    RunnerOperationDispatcher,
    Pick<
      LocalAgentRunnerManagement,
      "ensureReadyLocalAgentRunner" | "requireLocalPlacement"
    > {
  readonly readReadyLocalAgentRunnerRevision?: RunnerGateway["readReadyLocalAgentRunnerRevision"];
  readonly localComputerPlatform?: RunnerGateway["localComputerPlatform"];
  readonly localComputerHasWindowsGitBash?: RunnerGateway["localComputerHasWindowsGitBash"];
  readonly localComputerPublicOrigin?: RunnerGateway["localComputerPublicOrigin"];
  readonly contextViewContent?: ContextViewContent;
  readonly awaitLocalComputerReconnect?: RunnerGateway["awaitLocalComputerReconnect"];
  readonly awaitInitialRuntimeDiagnostics?: RunnerGateway["awaitInitialRuntimeDiagnostics"];
  readonly inspectDetachedLocalHistory?: RunnerContextDebugInspector["inspectDetachedLocalHistory"];
  readonly inspectLocalContext?: RunnerContextDebugInspector["inspectLocalContext"];
  readonly ensureAgentCliCredential?: RunnerAgentCliCredentialController["ensureAgentCliCredential"];
  readonly revokeAgentRunTokens?: RunnerAgentCliCredentialController["revokeAgentRunTokens"];
  readonly ensureLocalModelLoaded?: RunnerGateway["ensureLocalModelLoaded"];
  readonly recoverAntigravityModelCatalog?: RunnerGateway["recoverAntigravityModelCatalog"];
}

interface CleanupStep {
  completed?: boolean;
  readonly run: () => Promise<void>;
}

interface LocalContextRuntimeBackendOptions {
  readonly gateway: LocalContextRuntimeGateway;
  readonly contextViewContent: ContextViewContent;
  readonly mcpRelay: LocalMcpRelayRegistrar;
  readonly teamhubFiles?: TeamHubCliConfigurationSource;
  readonly relayCapabilityTtlMs?: number;
  readonly now?: () => number;
}

export function createLocalContextRuntimeBackend(
  options: LocalContextRuntimeBackendOptions,
): ContextRuntimeBackend<LocalRuntimeSettings> {
  // Share one Antigravity catalog recovery budget across cold-start preflight,
  // activation preflight, and the first startOperation that share a signal.
  const coldStartRecoveryBudgets = new WeakMap<
    AbortSignal,
    AntigravityModelRecoveryBudget
  >();
  const getColdStartRecoveryBudget = (
    signal: AbortSignal,
  ): AntigravityModelRecoveryBudget => {
    let budget = coldStartRecoveryBudgets.get(signal);
    if (!budget) {
      budget = { consumed: false };
      coldStartRecoveryBudgets.set(signal, budget);
    }
    return budget;
  };
  return {
    async preflight(request) {
      const modelId = requireLocalRuntimeModel(request.runtime);
      request.signal.throwIfAborted();
      await options.gateway.awaitLocalComputerReconnect?.(
        request.runtime.placement.computerId,
        request.signal,
      );
      request.signal.throwIfAborted();
      await options.gateway.awaitInitialRuntimeDiagnostics?.(
        request.runtime.placement.computerId,
        request.signal,
        request.runtime.placement.runtimeType,
      );
      request.signal.throwIfAborted();
      const recoveryBudget = getColdStartRecoveryBudget(request.signal);
      const instructionTier = await resolveLocalBackendInstructionTier({
        gateway: options.gateway,
        runtime: request.runtime,
        modelId,
        agentId: request.ref.agentId,
        signal: request.signal,
        wakeLocalModel: Boolean(request.wakeLocalModel),
        recoveryBudget,
        ...(request.onLoadingLocalModel
          ? { onLoadingLocalModel: request.onLoadingLocalModel }
          : {}),
      });
      const shellDialect = shellDialectFromPlatform(
        options.gateway.localComputerPlatform?.(
          request.runtime.placement.computerId,
        ),
        request.runtime.placement.runtimeType,
        {
          windowsGitBash:
            options.gateway.localComputerHasWindowsGitBash?.(
              request.runtime.placement.computerId,
            ) === true,
        },
      );
      return {
        instructionTier,
        ...(isWindowsShellDialect(shellDialect) ? { shellDialect } : {}),
      };
    },
    activate: (request) =>
      activateLocalContextRuntime(
        options,
        request,
        coldStartRecoveryBudgets.get(request.signal),
      ),
  };
}

async function resolveLocalBackendInstructionTier(options: {
  readonly gateway: LocalContextRuntimeGateway;
  readonly runtime: LocalRuntimeSettings;
  readonly modelId: string;
  readonly agentId?: string;
  readonly signal: AbortSignal;
  readonly wakeLocalModel: boolean;
  readonly recoveryBudget?: AntigravityModelRecoveryBudget;
  readonly onLoadingLocalModel?: () => void;
}): Promise<InstructionTier> {
  await options.gateway.awaitInitialRuntimeDiagnostics?.(
    options.runtime.placement.computerId,
    options.signal,
    options.runtime.placement.runtimeType,
  );
  options.signal.throwIfAborted();
  let model: LocalRuntimeModelDefinition;
  try {
    model = options.gateway.requireLocalPlacement(
      options.runtime.placement,
      options.modelId,
      options.runtime.reasoningEffort,
    );
  } catch (error) {
    if (
      !(error instanceof LocalComputerModelError) ||
      options.runtime.placement.runtimeType !== "antigravity" ||
      !options.gateway.recoverAntigravityModelCatalog ||
      options.recoveryBudget?.consumed
    ) {
      throw error;
    }
    const recovered = await options.gateway.recoverAntigravityModelCatalog({
      tenantId: options.runtime.placement.tenantId,
      ownerActorId: options.runtime.placement.ownerActorId,
      computerId: options.runtime.placement.computerId,
      modelId: options.modelId,
      ...(options.agentId ? { agentId: options.agentId } : {}),
      signal: options.signal,
      ...(options.recoveryBudget ? { budget: options.recoveryBudget } : {}),
    });
    if (!recovered) {
      throw error;
    }
    options.signal.throwIfAborted();
    model = options.gateway.requireLocalPlacement(
      options.runtime.placement,
      options.modelId,
      options.runtime.reasoningEffort,
    );
  }
  if (
    options.wakeLocalModel &&
    options.runtime.placement.runtimeType === "pi" &&
    options.gateway.ensureLocalModelLoaded
  ) {
    const loaded = await options.gateway.ensureLocalModelLoaded({
      computerId: options.runtime.placement.computerId,
      piModel: model.runtimeModel ?? model.id,
      signal: options.signal,
      ...(options.onLoadingLocalModel
        ? { onLoading: options.onLoadingLocalModel }
        : {}),
    });
    if (loaded) {
      options.signal.throwIfAborted();
      model = options.gateway.requireLocalPlacement(
        options.runtime.placement,
        options.modelId,
        options.runtime.reasoningEffort,
      );
    }
  }
  return instructionTierForContextWindow(model.contextWindow, {
    modelId: model.runtimeModel ?? model.id,
  });
}

async function activateLocalContextRuntime(
  options: LocalContextRuntimeBackendOptions,
  request: ContextRuntimeBackendRequest<LocalRuntimeSettings>,
  initialRecoveryBudget?: AntigravityModelRecoveryBudget,
) {
  const cleanup: CleanupStep[] = [];
  let activeRunContext: ToolRunContext | null = null;
  let activeRelayRun: LocalContextRunIdentity | null = null;
  try {
    const modelId = requireLocalRuntimeModel(request.runtime);
    const now = options.now ?? Date.now;
    const relayCapabilityTtlMs = positiveInteger(
      options.relayCapabilityTtlMs ?? DEFAULT_RELAY_CAPABILITY_TTL_MS,
      "relayCapabilityTtlMs",
    );
    request.signal.throwIfAborted();
    const runnerOptions = {
      placement: request.runtime.placement,
      modelId,
      ...(request.runtime.reasoningEffort === undefined
        ? {}
        : { reasoningEffort: request.runtime.reasoningEffort }),
      agentId: request.ref.agentId,
    };
    const skills = contextViewSkills(request.resources.skills);
    const externalHttpMcps = (request.resources.mcpServers ?? []).filter(
      (server) =>
        server.transport === "streamable_http" || server.transport === "sse",
    );
    const snapshotView = (
      plan: RuntimeViewPlan,
      signal: AbortSignal,
    ): Promise<ContextViewSnapshot> =>
      options.contextViewContent.snapshot({
        computerId: request.runtime.placement.computerId,
        plan,
        runtimeInstanceId: request.runtimeInstanceKey,
        skills,
        signal,
      });
    const startedAt = now();
    // Settle both branches so a snapshot published while the Runner failed
    // is released instead of staying downloadable for the process lifetime.
    const [revisionResult, snapshotResult] = await Promise.allSettled([
      options.gateway.ensureReadyLocalAgentRunner({
        ...runnerOptions,
        signal: request.signal,
      }),
      snapshotView(request.viewPlan, request.signal),
    ]);
    if (revisionResult.status === "rejected") {
      if (snapshotResult.status === "fulfilled") snapshotResult.value.release();
      throw revisionResult.reason;
    }
    if (snapshotResult.status === "rejected") throw snapshotResult.reason;
    const runnerRevision = revisionResult.value;
    const initialSnapshot = snapshotResult.value;
    request.logger.log(
      "info",
      "context_activation.local_preparation_finished",
      {
        durationMs: now() - startedAt,
      },
    );
    // The current View and the one it replaced stay published, so a Computer
    // still fetching the replaced View for an earlier start can finish.
    let current = initialSnapshot;
    let replaced: ContextViewSnapshot | undefined;
    cleanup.push({
      run: async () => {
        current.release();
        replaced?.release();
      },
    });
    let contextIdentity: LocalContextViewIdentity = {
      computerId: request.runtime.placement.computerId,
      tenantId: request.runtime.placement.tenantId,
      agentId: request.ref.agentId,
      runnerRevision,
      workspaceGrantId: request.runtime.placement.workspaceGrantId,
      executionContextKey: request.viewPlan.contextKey,
      runtimeInstanceId: request.runtimeInstanceKey,
      viewDigest: current.viewDigest,
    };
    const contextViewRef = (): ContextViewRef => ({
      view_digest: contextIdentity.viewDigest,
    });
    const debugGateway: RunnerContextDebugInspector | undefined = options
      .gateway.inspectLocalContext
      ? Object.freeze({
          inspectLocalContext: (
            input: Parameters<
              RunnerContextDebugInspector["inspectLocalContext"]
            >[0],
          ) => {
            const signal = AbortSignal.any([
              request.signal,
              viewController.signal,
              ...(input.signal ? [input.signal] : []),
            ]);
            signal.throwIfAborted();
            if (!options.gateway.readReadyLocalAgentRunnerRevision) {
              throw new Error(
                "Local Computer requires read-only Runner inspection",
              );
            }
            // Reading history must never recreate or move a Runner. Reconnect
            // may advance its revision, but every placement field must match.
            const revision =
              options.gateway.readReadyLocalAgentRunnerRevision(runnerOptions);
            return options.gateway.inspectLocalContext!({
              ...input,
              detachedHistory: input.detachedHistory ?? true,
              signal,
              context: { ...input.context, runnerRevision: revision },
            });
          },
        })
      : undefined;
    const ensureCliCredential = async (signal: AbortSignal) => {
      if (!options.gateway.ensureAgentCliCredential)
        throw new Error("Local Computer requires Agent CLI credential support");
      if (!options.gateway.readReadyLocalAgentRunnerRevision)
        throw new Error("Local Computer requires read-only Runner inspection");
      const revision =
        options.gateway.readReadyLocalAgentRunnerRevision(runnerOptions);
      await options.gateway.ensureAgentCliCredential({
        computerId: contextIdentity.computerId,
        tenantId: contextIdentity.tenantId,
        agentId: contextIdentity.agentId,
        runnerRevision: revision,
        workspaceGrantId: contextIdentity.workspaceGrantId,
        signal,
      });
    };
    const cliRuntimeConfiguration = options.teamhubFiles
      ? createRuntimeTeamHubCliConfiguration({
          buildRunContext: (state) =>
            buildTeamHubCliRunContext({ ref: request.ref, ...state }),
          ensure: ensureCliCredential,
        })
      : undefined;
    // A start or input runs with one View, so a synchronization never swaps
    // the View between choosing it and the Computer admitting it.
    let viewTail = Promise.resolve();
    const viewController = new AbortController();
    cleanup.push({
      run: async () => {
        if (activeRelayRun) options.mcpRelay.revoke(activeRelayRun);
        activeRelayRun = null;
        if (activeRunContext && options.gateway.revokeAgentRunTokens) {
          const runId = activeRunContext.runId;
          await options.gateway
            .revokeAgentRunTokens({
              tenantId: contextIdentity.tenantId,
              agentId: contextIdentity.agentId,
              runId,
            })
            .catch(() => undefined);
        }
        activeRunContext = null;
      },
    });
    const withContextView = <T>(
      operation: (queuedSignal: AbortSignal) => Promise<T>,
      signal?: AbortSignal,
    ): Promise<T> => {
      const queuedSignal = AbortSignal.any([
        request.signal,
        viewController.signal,
        ...(signal ? [signal] : []),
      ]);
      const queued = viewTail
        .catch(() => undefined)
        .then(() => {
          queuedSignal.throwIfAborted();
          return operation(queuedSignal);
        });
      viewTail = queued.then(
        () => undefined,
        () => undefined,
      );
      return queued;
    };
    cleanup.push({ run: () => viewTail });
    const synchronizeContextView = (
      viewPlan: RuntimeViewPlan,
      signal?: AbortSignal,
    ): Promise<void> =>
      withContextView(async (synchronizeSignal) => {
        const startedAt = now();
        // CLI files and the View snapshot are independent. Drain both
        // branches before returning, including when either one fails.
        const revision = options.gateway.ensureReadyLocalAgentRunner({
          ...runnerOptions,
          signal: synchronizeSignal,
        });
        const [revisionResult, cliResult, snapshotResult] =
          await Promise.allSettled([
            revision,
            // The credential belongs to the Runner the Computer holds now. A
            // reconnect (or the switch from runtime-host to the daemon) can
            // advance its revision; the old one would be refused every time.
            revision.then((runnerRevision) => {
              contextIdentity = { ...contextIdentity, runnerRevision };
              return cliRuntimeConfiguration?.refresh(synchronizeSignal);
            }),
            snapshotView(viewPlan, synchronizeSignal),
          ]);
        request.logger.log(
          "info",
          "context_runtime.local_synchronization_prepared",
          {
            durationMs: now() - startedAt,
            cliOutcome: cliResult.status,
            snapshotOutcome: snapshotResult.status,
          },
        );
        const failure = [revisionResult, cliResult, snapshotResult].find(
          (result) => result.status === "rejected",
        );
        if (failure) {
          if (snapshotResult.status === "fulfilled")
            snapshotResult.value.release();
          throw failure.reason;
        }
        const next = (
          snapshotResult as PromiseFulfilledResult<ContextViewSnapshot>
        ).value;
        if (next.viewDigest === current.viewDigest) {
          next.release();
          return;
        }
        replaced?.release();
        replaced = current;
        current = next;
        contextIdentity = { ...contextIdentity, viewDigest: next.viewDigest };
        request.logger.log("info", "context_runtime.context_view_changed", {
          viewDigest: next.viewDigest,
        });
        // An active Turn's relay identity follows the View its next input names.
        if (activeRelayRun && activeRunContext) {
          const rebound = contextRunIdentity(
            contextIdentity,
            activeRunContext.runId,
          );
          options.mcpRelay.rebind(activeRelayRun, rebound);
          activeRelayRun = rebound;
        }
      }, signal);
    const runResources: RemoteContextRunResourceResolver = {
      withContextView: (operation, signal) =>
        withContextView(() => operation(), signal),
      currentContextViewRef: contextViewRef,
      currentContextViewByteSummary: () => current.byteSummary,
      mountedSkills: () => request.resources.skills,
      async resolve(context, signal): Promise<LocalRunResources> {
        const resolveSignal = AbortSignal.any([
          request.signal,
          viewController.signal,
          ...(signal ? [signal] : []),
        ]);
        resolveSignal.throwIfAborted();
        if (
          !activeRunContext ||
          activeRunContext.runId !== context.executionRunRef
        ) {
          throw new Error(
            "Local Context Run resources require the active Shell Run",
          );
        }
        if (activeRelayRun) {
          options.mcpRelay.revoke(activeRelayRun);
          activeRelayRun = null;
        }
        const relayRun = contextRunIdentity(
          contextIdentity,
          context.executionRunRef,
        );
        const relayServers = await buildExternalMcpRelayServers(
          request.ref.agentId,
          externalHttpMcps,
          options.teamhubFiles,
          resolveSignal,
        );
        resolveSignal.throwIfAborted();
        if (
          !activeRunContext ||
          activeRunContext.runId !== context.executionRunRef
        ) {
          throw new Error(
            "Local Context Run resources require the active Shell Run",
          );
        }
        const relayPublicOrigin = options.gateway.localComputerPublicOrigin?.(
          relayRun.computerId,
        );
        const descriptors: readonly LocalMcpRelayDescriptor[] =
          relayServers.length === 0
            ? []
            : options.mcpRelay.register({
                run: relayRun,
                expiresAt: new Date(now() + relayCapabilityTtlMs).toISOString(),
                servers: relayServers,
                ...(relayPublicOrigin
                  ? { publicOrigin: relayPublicOrigin }
                  : {}),
                signal: resolveSignal,
              });
        activeRelayRun = relayServers.length === 0 ? null : relayRun;
        const localVaultIds: string[] = [];
        const seenVaultIds = new Set<string>();
        for (const binding of request.resources.localVaults ?? []) {
          if (
            binding.computerId === relayRun.computerId &&
            /^lvlt_[A-Za-z0-9_-]{8,64}$/.test(binding.vaultId) &&
            !seenVaultIds.has(binding.vaultId) &&
            localVaultIds.length < 32
          ) {
            seenVaultIds.add(binding.vaultId);
            localVaultIds.push(binding.vaultId);
          }
        }
        return {
          mcp_servers: [...descriptors],
          ...(localVaultIds.length > 0
            ? { local_vault_ids: localVaultIds }
            : {}),
        };
      },
    };

    let reasoningEffort = request.runtime.reasoningEffort;
    if (
      request.ref.kind === "alter_ego" &&
      request.taskThinkingEffort !== undefined
    ) {
      await options.gateway.awaitInitialRuntimeDiagnostics?.(
        request.runtime.placement.computerId,
        request.signal,
        request.runtime.placement.runtimeType,
      );
      request.signal.throwIfAborted();
      const model = options.gateway.requireLocalPlacement(
        request.runtime.placement,
        modelId,
        reasoningEffort,
      );
      const base = resolveSupportedReasoningEffort(model, reasoningEffort);
      // Provider-specific levels have no canonical rank and keep the Agent's
      // configured behavior.
      const baseRank = base === undefined ? -1 : reasoningEffortRank(base);
      reasoningEffort =
        base !== undefined &&
        (baseRank < 0 ||
          baseRank >= reasoningEffortRank(request.taskThinkingEffort))
          ? base
          : request.taskThinkingEffort;
    }
    const runtime: RuntimeConfig = {
      type: request.runtime.placement.runtimeType,
      model: modelId,
      ...(reasoningEffort === undefined
        ? {}
        : { reasoning_effort: reasoningEffort }),
    };
    let pendingTurnRecoveryBudget: AntigravityModelRecoveryBudget | undefined =
      initialRecoveryBudget;
    const dispatcher: RemoteRuntimeDispatcher =
      request.runtime.placement.runtimeType === "antigravity"
        ? new Proxy(options.gateway, {
            get(target, prop) {
              if (prop === "startOperation") {
                return (operationTarget: RunnerOperationTarget) => {
                  const budget = pendingTurnRecoveryBudget ?? {
                    consumed: false,
                  };
                  pendingTurnRecoveryBudget = activeRunContext
                    ? budget
                    : undefined;
                  return target.startOperation({
                    ...operationTarget,
                    ...(operationTarget.antigravityModelRecoveryBudget
                      ? {}
                      : { antigravityModelRecoveryBudget: budget }),
                  });
                };
              }
              const value: unknown = Reflect.get(target, prop, target);
              return typeof value === "function" ? value.bind(target) : value;
            },
          })
        : options.gateway;
    const provider = new RemoteCodexProvider({
      ...(request.instructionTier
        ? { instructionTier: request.instructionTier }
        : {}),
      ...(request.reasoningEffortOverride
        ? { reasoningEffortOverride: request.reasoningEffortOverride }
        : {}),
      ...(request.stopHook ? { stopHook: true } : {}),
      ...(request.ref.kind === "alter_ego" && request.taskWorktree?.enabled
        ? {
            worktreeIsolation: {
              enabled: true,
              task_id: request.ref.taskId,
              ...(request.taskWorktree.baseBranch
                ? { base_branch: request.taskWorktree.baseBranch }
                : {}),
            },
          }
        : {}),
      ...(cliRuntimeConfiguration
        ? { beforePresencePrepare: cliRuntimeConfiguration.refresh }
        : {}),
      // A reviewing Context asks TeamHub, which picks the approval Room for
      // the Context kind. Without review the Run declares none, so no
      // permission prompt makes the round trip.
      ...(options.teamhubFiles && request.permissionReview
        ? {
            onPermissionReview: async (input, signal) => {
              const client = createTeamHubAgentRuntimeStateClient(
                options.teamhubFiles!,
              );
              const { kind: _kind, request_id, ...review } = input.request;
              const response = await client.createRuntimePermissionReview(
                {
                  ...(review as Omit<
                    import("@linger/wire-contracts/teamhub-internal/types").components["schemas"]["CreateRuntimePermissionReviewRequest"],
                    | "context_key"
                    | "execution_run_ref"
                    | "operation_id"
                    | "request_id"
                  >),
                  context_key: request.viewPlan.contextKey,
                  execution_run_ref: input.executionRunRef,
                  operation_id: input.operationId,
                  request_id: displayText(request_id),
                },
                // Leave time after the judge's 15s limit to create an approval
                // card, and deliver it before the Daemon's 20s deadline.
                AbortSignal.any([signal, AbortSignal.timeout(18_000)]),
              );
              if (!response.ok) {
                await response.body?.cancel();
                throw new Error(
                  `Runtime permission review failed (${response.status})`,
                );
              }
              return (await response.json()) as import("@linger/wire-contracts/runner-gateway/types").OpaqueObject;
            },
          }
        : {}),
      ...(options.teamhubFiles && request.ref.kind === "meta"
        ? {
            onHumanInteraction: (input, signal) =>
              createRuntimeQuestion(
                options.teamhubFiles!,
                {
                  context_key: request.viewPlan.contextKey,
                  execution_run_ref: input.executionRunRef,
                  operation_id: input.operationId,
                  request: input.request,
                },
                signal,
                request.logger,
              ),
          }
        : {}),
      dispatcher,
      logger: request.logger,
      ...(debugGateway
        ? {
            debugInspector: debugGateway,
            debugRunnerRevision: () => contextIdentity.runnerRevision,
          }
        : {}),
      target: {
        tenantId: request.runtime.placement.tenantId,
        ownerActorId: request.runtime.placement.ownerActorId,
        runnerId: request.runtime.placement.computerId,
        agentId: request.ref.agentId,
        agentActorId: request.actorId,
        workspaceGrantId: request.runtime.placement.workspaceGrantId,
        executionContextKey: request.viewPlan.contextKey,
        runtimeInstanceId: request.runtimeInstanceKey,
        contextViewRef: contextViewRef(),
      },
      runtime,
      contextRunResources: runResources,
    });
    cleanup.push({ run: () => provider.close() });
    request.signal.throwIfAborted();

    let deactivationPromise: Promise<void> | null = null;
    return Object.freeze({
      provider,
      runtimeName: request.runtime.placement.runtimeType,
      sessionSpec: Object.freeze({
        workingDirectory: RUNTIME_WORKSPACE,
        threadName: request.agent.name,
        model: modelId,
        sandboxMode: "workspace-write" as const,
        baseInstructions: request.agent.instructions,
        developerInstructions: request.agent.developerInstructions,
        resources: Object.freeze({ mcpServers: Object.freeze([]) }),
      }),
      setActiveRunContext(
        context: ToolRunContext | null,
        recoveryBudget?: AntigravityModelRecoveryBudget,
      ): void {
        const previousRunId = activeRunContext?.runId;
        cliRuntimeConfiguration?.setActiveRunContext(context);
        if (!context || (previousRunId && previousRunId !== context.runId)) {
          pendingTurnRecoveryBudget = undefined;
        }
        if (context && recoveryBudget) {
          // Bind pre-claim recovery (including cold start) to the actual Run.
          recoveryBudget.consumed ||=
            pendingTurnRecoveryBudget?.consumed === true;
          pendingTurnRecoveryBudget = recoveryBudget;
        }
        if (!context && activeRelayRun) {
          options.mcpRelay.revoke(activeRelayRun);
          activeRelayRun = null;
        }
        if (
          previousRunId &&
          previousRunId !== context?.runId &&
          options.gateway.revokeAgentRunTokens
        ) {
          void options.gateway
            .revokeAgentRunTokens({
              tenantId: contextIdentity.tenantId,
              agentId: contextIdentity.agentId,
              runId: previousRunId,
            })
            .catch(() => undefined);
        }
        activeRunContext = context;
      },
      ...(cliRuntimeConfiguration
        ? { prepareRunInput: cliRuntimeConfiguration.prepareRunInput }
        : {}),
      resolveShellDialect(): ShellDialect | undefined {
        const platform = options.gateway.localComputerPlatform?.(
          request.runtime.placement.computerId,
        );
        if (!platform) {
          return undefined;
        }
        return shellDialectFromPlatform(
          platform,
          request.runtime.placement.runtimeType,
          {
            windowsGitBash:
              options.gateway.localComputerHasWindowsGitBash?.(
                request.runtime.placement.computerId,
              ) === true,
          },
        );
      },
      async resolveInstructionTier(
        nextSignal: AbortSignal,
        tierOptions?: RunPreparationOptions,
      ): Promise<InstructionTier | undefined> {
        nextSignal.throwIfAborted();
        const turnBudget: AntigravityModelRecoveryBudget =
          tierOptions?.recoveryBudget ??
            pendingTurnRecoveryBudget ?? { consumed: false };
        pendingTurnRecoveryBudget = turnBudget;
        try {
          return await resolveLocalBackendInstructionTier({
            gateway: options.gateway,
            runtime: request.runtime,
            modelId,
            agentId: request.ref.agentId,
            signal: nextSignal,
            wakeLocalModel: true,
            recoveryBudget: turnBudget,
            ...(tierOptions?.onLoadingLocalModel
              ? { onLoadingLocalModel: tierOptions.onLoadingLocalModel }
              : {}),
          });
        } catch (error) {
          if (
            !nextSignal.aborted &&
            (error instanceof LocalComputerOfflineError ||
              error instanceof LocalRuntimeAdmissionUnavailableError)
          ) {
            return undefined;
          }
          pendingTurnRecoveryBudget = undefined;
          throw error;
        }
      },
      isPlacementCurrent(): boolean {
        if (!options.gateway.readReadyLocalAgentRunnerRevision) {
          return true;
        }
        try {
          options.gateway.readReadyLocalAgentRunnerRevision(runnerOptions);
          return true;
        } catch (error) {
          if (isAgentRunnerDesiredStateError(error)) {
            return false;
          }
          // Offline, handshake-in-progress, or transient admission errors are
          // handled during run start/wait rather than by tearing down activation.
          return true;
        }
      },
      synchronize: (viewPlan: RuntimeViewPlan, signal?: AbortSignal) =>
        synchronizeContextView(viewPlan, signal),
      deactivate(): Promise<void> {
        viewController.abort(
          new Error("Local Context Runtime is deactivating"),
        );
        if (!deactivationPromise) {
          deactivationPromise = cleanupReverse(
            cleanup,
            "Local Context Runtime deactivation failed",
          ).catch((error: unknown) => {
            deactivationPromise = null;
            throw error;
          });
        }
        return deactivationPromise;
      },
    });
  } catch (error) {
    const cleanupErrors = await runCleanupReverse(cleanup);
    throw combineFailure(
      error,
      cleanupErrors,
      "Local Context Runtime activation failed",
    );
  }
}

function contextViewSkills(
  skills: readonly ContextRuntimeSkillDescriptor[],
): readonly ContextViewSkill[] {
  return skills.map((skill) => {
    if (!skill.manifestId)
      throw new TypeError(`Skill ${skill.skillId} has no package manifest`);
    return {
      package_name: skill.packageName,
      manifest_id: skill.manifestId,
      package_sha256: skill.packageSha256,
    };
  });
}

function requireLocalRuntimeModel(runtime: LocalRuntimeSettings): string {
  return requireNonEmpty(runtime.model, "runtime.model");
}

function contextRunIdentity(
  context: LocalContextViewIdentity,
  executionRunRef: string,
): LocalContextRunIdentity {
  return { ...context, executionRunRef };
}

async function cleanupReverse(
  steps: readonly CleanupStep[],
  message: string,
): Promise<void> {
  const errors = await runCleanupReverse(steps);
  if (errors.length > 0) throw new AggregateError(errors, message);
}

async function runCleanupReverse(
  steps: readonly CleanupStep[],
): Promise<Error[]> {
  const errors: Error[] = [];
  for (const step of [...steps].reverse()) {
    if (step.completed) continue;
    try {
      await step.run();
      step.completed = true;
    } catch (error) {
      errors.push(asError(error));
    }
  }
  return errors;
}

function combineFailure(
  failure: unknown,
  cleanupErrors: readonly Error[],
  message: string,
): unknown {
  return cleanupErrors.length === 0
    ? failure
    : new AggregateError([failure, ...cleanupErrors], message, {
        cause: failure,
      });
}

function requireNonEmpty(value: string | undefined, field: string): string {
  if (!value?.trim()) throw new TypeError(`${field} must not be empty`);
  return value;
}

function positiveInteger(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${field} must be a positive safe integer`);
  }
  return value;
}

interface ResolvedMcpCredentialEntry {
  readonly mcp_server_id?: string;
  readonly headers?: Record<string, string>;
}

async function buildExternalMcpRelayServers(
  agentId: string,
  servers: readonly McpDescriptor[],
  teamhub: TeamHubCliConfigurationSource | undefined,
  signal?: AbortSignal,
): Promise<readonly LocalMcpRelayServer[]> {
  if (servers.length === 0) return Object.freeze([]);
  const headersByMcpId = new Map<string, Readonly<Record<string, string>>>();
  const needsCredentials = servers.some(
    (server) => server.hasCredentials === true,
  );
  if (needsCredentials && teamhub) {
    const endpoint = new URL(
      `/internal/agents/${encodeURIComponent(agentId)}/mcp-servers/resolve-credentials`,
      teamhub.baseUrl,
    );
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        authorization: `Bearer ${teamhub.serviceToken}`,
      },
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(10_000)])
        : AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(
        `Failed to resolve external MCP server credentials (${response.status})`,
      );
    }
    const payload = (await response.json()) as {
      readonly servers?: readonly ResolvedMcpCredentialEntry[];
    };
    for (const entry of payload.servers ?? []) {
      if (entry.mcp_server_id && entry.headers) {
        headersByMcpId.set(entry.mcp_server_id, entry.headers);
      }
    }
  }
  return Object.freeze(
    servers.map((server) => {
      const httpHeaders = headersByMcpId.get(server.mcpId);
      return {
        mcpId: server.mcpId,
        name: server.name,
        transport: server.transport,
        url: server.url,
        toolNames: server.allowedTools,
        allowAllTools: server.allowedTools.length === 0,
        enforceSsrf: true,
        ...(httpHeaders ? { httpHeaders } : {}),
      };
    }),
  );
}
