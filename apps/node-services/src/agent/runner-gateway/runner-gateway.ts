import { INTERACTIVE_PRIORITY, type ModelLease } from "../../model-tasks.js";
import { HostAdmissionController } from "./host-admission.js";
import type {
  CompanionLocalTtsRequest,
  CompanionLocalTtsResult,
} from "../../companion-local-tts.js";
import type {
  ModelQueueControlEndpoint,
  ModelQueueHealth,
} from "../../companion-health.js";
import {
  RunnerComputerTools,
  type ComputerToolRequest,
} from "./runner-computer-tools.js";
import {
  RunnerHerdrCore,
  type OwnerHerdrCoreCallRequest,
} from "./runner-herdr-core.js";
import type {
  DebugHistoryInspectionRequest,
  DebugHistoryInspectionResult,
  LocalMcpRelayDescriptor,
  LocalModelsSnapshot,
  RunnerHello,
} from "@linger/wire-contracts/runner-gateway/types";
import { AgentRunnerLifecycle } from "./agent-runner-lifecycle.js";
import {
  FIRST_ANTIGRAVITY_VAULT_COMPUTER_VERSION,
  FIRST_LOCAL_MODELS_METRICS_COMPUTER_VERSION,
  FIRST_GOOGLE_DIRECT_COMPUTER_VERSION,
  FIRST_ROUTINE_PRECHECK_COMPUTER_VERSION,
  FIRST_LOOK_AROUND_PROBE_COMPUTER_VERSION,
  findRuntimeModel,
  isComputerVersionAtLeast,
  isSupportedLocalRuntimeType,
  LocalComputerCapabilityError,
  LocalComputerModelError,
  LocalComputerNotFoundError,
  LocalComputerOfflineError,
  type LocalPluginConfigureCommand,
  type LocalAgentRunnerManagement,
  type LocalAntigravityVaultCommand,
  type LocalAntigravityVaultResult,
  type LocalBrowserConnectionCommand,
  type LocalBrowserConnectionStatus,
  type LocalComputerPermissionCommand,
  type LocalComputerPermissionStatus,
  type LocalDownloadSourceCommand,
  type LocalGoogleDirectCommand,
  type LocalGoogleDirectResult,
  type LocalRoutinePrecheckCommand,
  type LocalRoutinePrecheckResult,
  type LocalLookAroundProbeCommand,
  type LocalLookAroundProbeResult,
  type LocalModelRequestMetricsCommand,
  type LocalModelSourceCommand,
  type LocalAiControlCommand,
  type LocalLookAroundSweepCommand,
  type LocalLookAroundSweepResult,
  type LocalSystemTelemetryCommand,
  type LocalModelsStaticMetricsCommand,
  type LocalPlacementRequirement,
  type LocalReasoningEffort,
  type LocalRuntimeModelDefinition,
  type LocalRuntimeSetupCommand,
  type LocalRuntimeSetupStatus,
  type LocalRuntimeType,
  type LocalSkillPackageArchive,
  type LocalSkillPackageCommand,
  type LocalSkillScanCommand,
  type LocalSkillScanResult,
  normalizeLocalPiModel,
} from "./local-computer-management.js";
import { RunnerCliCredentials } from "./runner-cli-credentials.js";
import {
  isServingConnection,
  RunnerConnections,
  type OutdatedComputerHello,
  type OutdatedComputerWelcome,
} from "./runner-connections.js";
import {
  createContextViewContent,
  type ContextViewContent,
} from "./context-view-content.js";
import {
  renderStaticPrefixBundle,
  shellDialectFromPlatform,
} from "../prompt/index.js";
import { RunnerDebugInspection } from "./runner-debug-inspection.js";
import type {
  AgentCliCredentialEnsure,
  AgentCliRunTokenRevoke,
  DetachedLocalHistoryRequest,
  LocalAgentRunnerOptions,
  LocalContextViewIdentity,
  LocalMcpRelayRunIdentity,
  RunnerAgentCliCredentialController,
  RunnerContextDebugInspector,
  RunnerGatewayConnection,
  RunnerGatewayConnectionOptions,
  RunnerGatewayContext,
  RunnerGatewayControllers,
  RunnerGatewayOptions,
  RunnerGatewayPeer,
} from "./runner-gateway-context.js";
import {
  type ConnectedRunner,
  createRunnerGatewayContext,
  validateRunnerGatewayContext,
} from "./runner-gateway-context.js";
import { type RunnerGatewayPrincipal } from "./runner-gateway-principal.js";
import { RunnerLocalCapabilities } from "./runner-local-capabilities.js";
import {
  RunnerLocalModels,
  type EnsureLocalModelLoadedOptions,
  type LocalModelActionAck,
  type LocalModelActionCommand,
} from "./runner-local-models.js";
import {
  RunnerLocalModelsStaticMetrics,
  type LocalModelRequestMetricsResponse,
  type LocalModelsStaticMetricsResponse,
} from "./runner-local-models-static-metrics.js";
import {
  RunnerLocalModelsKit,
  type LocalModelsKitActionAck,
  type LocalModelsKitActionCommand,
} from "./runner-local-models-kit.js";

import {
  RunnerLocalSpeech,
  type LocalAsrTranscribeCommand,
  type LocalAsrTranscribeResult,
  type LocalSpeechActionAck,
  type LocalSpeechActionCommand,
} from "./runner-local-speech.js";
import {
  RunnerLocalTts,
  type LocalTtsActionAck,
  type LocalTtsActionCommand,
  type LocalTtsStreamCommand,
  type LocalTtsStreamStart,
  type LocalTtsSynthesizeCommand,
  type LocalTtsSynthesizeResult,
} from "./runner-local-tts.js";
import { RunnerOperationPreparation } from "./runner-operation-preparation.js";
import type {
  AntigravityModelRecoveryBudget,
  RunnerCapacityPermit,
  RunnerCapacityTarget,
} from "./runner-operation.js";
import {
  type RunnerOperation,
  type RunnerOperationDispatcher,
  type RunnerOperationTarget,
  type RunnerProviderPrepareOptions,
  type RunnerProviderPrepareTarget,
  type RunnerSessionCompactOptions,
  type RunnerSessionCompactOutcome,
  type RunnerSessionCompactTarget,
} from "./runner-operation.js";
import { RunnerOperations } from "./runner-operations.js";
import {
  endpointConcurrency,
  endpointLocality,
  ModelQueue,
  resolveQueueEndpoint,
  type ModelEndpoint,
  type ModelWork,
} from "./model-queue.js";
import {
  RunnerModelInvocation,
  type RunnerModelInvokeOutcome,
  type RunnerModelInvokeRequest,
} from "./runner-model-invocation.js";
import { RunnerSessionCompaction } from "./runner-session-compaction.js";
import { RunnerLookAround } from "./runner-look-around.js";
import {
  LocalAntigravityVaultError,
  RunnerAntigravityVault,
} from "./runner-antigravity-vault.js";
import { RunnerGoogleDirect } from "./runner-google-direct.js";
import { RunnerRoutinePrecheck } from "./runner-routine-precheck.js";
import { RunnerLookAroundProbe } from "./runner-look-around-probe.js";
export { RUNNER_HEARTBEAT_TIMEOUT_CLOSE_CODE } from "./runner-connections.js";
export type {
  AgentRunnerIdentity,
  AgentRunnerPlacement,
} from "./agent-runner-desired-state.js";
export type {
  AgentCliCredentialEnsure,
  AgentCliRunTokenRevoke,
  DetachedLocalHistoryRequest,
  InvalidOperationFrame,
  LocalContextRunIdentity,
  LocalContextViewIdentity,
  LocalMcpRelayRunIdentity,
  RunnerAgentCliCredentialController,
  RunnerContextDebugInspector,
  RunnerGatewayConnection,
  RunnerGatewayConnectionOptions,
  RunnerGatewayOptions,
  RunnerGatewayPeer,
  RunnerGatewayWriteGuard,
  RunnerModelInvokeUsageEvent,
  RunnerSessionCompactUsageEvent,
} from "./runner-gateway-context.js";
export type { RunnerGatewayPrincipal } from "./runner-gateway-principal.js";
export {
  MODEL_INVOKE_MAX_PROMPT_BYTES,
  RunnerModelInvokeUnavailableError,
} from "./runner-model-invocation.js";
export type {
  RunnerModelInvokeOutcome,
  RunnerModelInvokeRequest,
} from "./runner-model-invocation.js";
export {
  RunnerDaemonIdentityInUseError,
  RunnerGatewayError,
  RunnerGatewayProtocolError,
  RunnerOperationError,
  RunnerOperationInputError,
  RunnerUpgradeRequiredError,
} from "./runner-operation.js";
export {
  RunnerWorkspaceGrantReadOnlyError,
  RunnerWorkspaceGrantUnavailableError,
} from "./runner-operation-preparation.js";
export type {
  AntigravityModelRecoveryBudget,
  RunnerOperation,
  RunnerOperationDispatcher,
  RunnerOperationInput,
  RunnerOperationScope,
  RunnerOperationTarget,
} from "./runner-operation.js";
export class RunnerGateway
  implements
    RunnerOperationDispatcher,
    LocalAgentRunnerManagement,
    RunnerAgentCliCredentialController,
    RunnerContextDebugInspector
{
  /** Serves Context View manifests and files to connected Computers. */
  readonly contextViewContent?: ContextViewContent;
  /** Configured public HTTP(S) origin when Context View content is enabled. */
  readonly configuredPublicOrigin?: string;
  readonly #context: RunnerGatewayContext;
  readonly #connections: RunnerConnections;
  readonly #lifecycle: AgentRunnerLifecycle;
  readonly #operations: RunnerOperations;
  readonly #debug: RunnerDebugInspection;
  readonly #capabilities: RunnerLocalCapabilities;
  readonly #cli: RunnerCliCredentials;
  readonly #preparation: RunnerOperationPreparation;
  readonly #compaction: RunnerSessionCompaction;
  readonly #modelInvocation: RunnerModelInvocation;
  readonly #hostAdmission: HostAdmissionController;
  readonly #queue: ModelQueue;
  readonly #computerTools: RunnerComputerTools;
  readonly #herdrCore: RunnerHerdrCore;
  readonly #localModels: RunnerLocalModels;
  readonly #localModelsKit: RunnerLocalModelsKit;
  readonly #localModelsStaticMetrics: RunnerLocalModelsStaticMetrics<ConnectedRunner>;
  readonly #localSpeech: RunnerLocalSpeech;
  readonly #localTts: RunnerLocalTts;
  readonly #lookAround: RunnerLookAround;
  readonly #antigravityVault: RunnerAntigravityVault;
  readonly #googleDirect: RunnerGoogleDirect;
  readonly #routinePrecheck: RunnerRoutinePrecheck;
  readonly #lookAroundProbe: RunnerLookAroundProbe;
  constructor(options: RunnerGatewayOptions) {
    const context = createRunnerGatewayContext(options);
    this.#context = context;
    const owners: RunnerGatewayControllers = {
      connections: () => this.#connections,
      lifecycle: () => this.#lifecycle,
      operations: () => this.#operations,
      debug: () => this.#debug,
      capabilities: () => this.#capabilities,
      cli: () => this.#cli,
      preparation: () => this.#preparation,
      compaction: () => this.#compaction,
      modelInvocation: () => this.#modelInvocation,
      queue: () => this.#queue,
      hostAdmission: () => this.#hostAdmission,
      computerTools: () => this.#computerTools,
      herdrCore: () => this.#herdrCore,
      localModels: () => this.#localModels,
      localModelsKit: () => this.#localModelsKit,
      localModelsStaticMetrics: () => this.#localModelsStaticMetrics,
      localSpeech: () => this.#localSpeech,
      localTts: () => this.#localTts,
      antigravityVault: () => this.#antigravityVault,
      googleDirect: () => this.#googleDirect,
      routinePrecheck: () => this.#routinePrecheck,
      lookAroundProbe: () => this.#lookAroundProbe,
      contextViewContent: () => this.contextViewContent,
    };
    this.#connections = new RunnerConnections(context, owners);
    this.#lifecycle = new AgentRunnerLifecycle(context, owners);
    this.#operations = new RunnerOperations(context, owners);
    this.#debug = new RunnerDebugInspection(context, owners);
    this.#capabilities = new RunnerLocalCapabilities(context, owners);
    this.#cli = new RunnerCliCredentials(context, owners);
    this.#preparation = new RunnerOperationPreparation(context, owners);
    this.#compaction = new RunnerSessionCompaction(context, owners);
    this.#modelInvocation = new RunnerModelInvocation(context, owners);
    this.#hostAdmission = new HostAdmissionController(options.now ?? Date.now);
    this.#queue = new ModelQueue(
      (endpoint) => {
        const connection = this.#connections.getConnection(endpoint.computerId);
        return endpointConcurrency(
          this.runtimeModels(endpoint.computerId, endpoint.runtimeType),
          (endpoint.runtimeType === "pi" || endpoint.runtimeType === "dsh") &&
            connection?.connected &&
            this.#connections.supportsLocalModelsConcurrencyProbe(
              endpoint.computerId,
            )
            ? connection.localModelsSnapshot
            : undefined,
          endpoint.model,
          context.modelQueueConcurrency,
          endpoint.runtimeType,
        );
      },
      context.now,
      // A background model call is below every Run, so it is swapped out first.
      (endpoint, priority, count) => {
        if (
          this.#modelInvocation.yieldCall(endpoint, priority, count) < count &&
          priority <= INTERACTIVE_PRIORITY
        )
          this.#operations.yieldFor(endpoint, priority);
      },
      (endpoint) => this.#operations.describeHolders(endpoint),
      (endpoint) => {
        const connection = this.#connections.getConnection(endpoint.computerId);
        return (
          connection !== undefined &&
          this.#connections.supportsModelInvokeCancel(
            endpoint.computerId,
            connection.connectionEpoch,
          )
        );
      },
      ({ computerId, runtimeType, model }) => {
        const connection = this.#connections.getConnection(computerId);
        return endpointLocality(
          this.runtimeModels(computerId, runtimeType),
          (runtimeType === "pi" || runtimeType === "dsh") &&
            connection?.connected
            ? connection.localModelsSnapshot
            : undefined,
          model,
          runtimeType,
        );
      },
      this.#hostAdmission,
      context.modelQueueConcurrency,
    );
    this.#computerTools = new RunnerComputerTools(context, owners);
    this.#herdrCore = new RunnerHerdrCore(context, owners);
    this.#localModels = new RunnerLocalModels(context, owners);
    this.#localModelsKit = new RunnerLocalModelsKit(context, owners);
    this.#localModelsStaticMetrics = new RunnerLocalModelsStaticMetrics({
      logDirectory: context.options.logDirectory,
      createId: context.createId,
      getConnection: (computerId) =>
        this.#connections.getConnection(computerId),
      isServingConnection,
      supportsMetrics: (version) =>
        isComputerVersionAtLeast(
          version,
          FIRST_LOCAL_MODELS_METRICS_COMPUTER_VERSION,
        ),
      sendToCurrentRunner: (envelope) =>
        this.#connections.sendToCurrentRunner(envelope),
      createOfflineError: () => new LocalComputerOfflineError(),
      createNotFoundError: () => new LocalComputerNotFoundError(),
    });
    this.#localSpeech = new RunnerLocalSpeech(context, owners);
    this.#localTts = new RunnerLocalTts(context, owners);
    this.#lookAround = new RunnerLookAround({
      getConnection: (computerId) =>
        this.#connections.getConnection(computerId),
      ensureReadyLocalAgentRunner: (opts) =>
        this.#lifecycle.ensureReadyLocalAgentRunner(opts),
      ...(context.agentCliCredentialIssuer
        ? {
            ensureAgentCliCredential: (opts) =>
              this.#cli.ensureAgentCliCredential(opts),
            ...(context.agentCliCredentialIssuer.revokeRunTokens
              ? {
                  revokeAgentRunTokens: (opts) =>
                    this.revokeAgentRunTokens(opts),
                }
              : {}),
          }
        : {}),
      publishEmptyContextView: async (input) => {
        const content = this.contextViewContent;
        if (!content) return undefined;
        return content.snapshot({
          computerId: input.computerId,
          plan: {
            ref: input.ref,
            contextKey: input.contextKey,
            mappings: [],
          },
          runtimeInstanceId: input.runtimeInstanceId,
          skills: [],
          signal: input.signal,
        });
      },
      startOperation: (target) => this.#operations.startOperation(target),
      taskTierGateway: {
        supportsModelInvoke: (computerId, runtimeType) =>
          this.supportsModelInvoke(computerId, runtimeType),
        supportsModelInvokeModel: (computerId) =>
          this.supportsModelInvokeModel(computerId),
        runtimeModels: (computerId, runtimeType) =>
          this.runtimeModels(computerId, runtimeType),
        localModelsSnapshot: (computerId) =>
          this.localModelsSnapshot(computerId),
      },
      hybridRouterBridge: options.hybridRouterBridge,
      createOfflineError: () => new LocalComputerOfflineError(),
      createNotFoundError: () => new LocalComputerNotFoundError(),
    });
    this.#antigravityVault = new RunnerAntigravityVault({
      createId: context.createId,
      getConnection: (computerId) =>
        this.#connections.getConnection(computerId),
      sendToCurrentRunner: (envelope) =>
        this.#connections.sendToCurrentRunner(envelope),
      supportsAntigravityVault: (daemonVersion) =>
        isComputerVersionAtLeast(
          daemonVersion,
          FIRST_ANTIGRAVITY_VAULT_COMPUTER_VERSION,
        ),
      createOfflineError: () => new LocalComputerOfflineError(),
      createNotFoundError: () => new LocalComputerNotFoundError(),
      createCapabilityError: (message) =>
        new LocalComputerCapabilityError(message),
    });
    this.#googleDirect = new RunnerGoogleDirect({
      createId: context.createId,
      getConnection: (computerId) =>
        this.#connections.getConnection(computerId),
      sendToCurrentRunner: (envelope) =>
        this.#connections.sendToCurrentRunner(envelope),
      supportsGoogleDirect: (daemonVersion) =>
        isComputerVersionAtLeast(
          daemonVersion,
          FIRST_GOOGLE_DIRECT_COMPUTER_VERSION,
        ),
      createOfflineError: () => new LocalComputerOfflineError(),
      createNotFoundError: () => new LocalComputerNotFoundError(),
      createCapabilityError: (message) =>
        new LocalComputerCapabilityError(message),
    });
    this.#routinePrecheck = new RunnerRoutinePrecheck({
      createId: context.createId,
      getConnection: (computerId) =>
        this.#connections.getConnection(computerId),
      sendToCurrentRunner: (envelope) =>
        this.#connections.sendToCurrentRunner(envelope),
      supportsRoutinePrecheck: (daemonVersion) =>
        isComputerVersionAtLeast(
          daemonVersion,
          FIRST_ROUTINE_PRECHECK_COMPUTER_VERSION,
        ),
      createOfflineError: () => new LocalComputerOfflineError(),
      createNotFoundError: () => new LocalComputerNotFoundError(),
      createCapabilityError: (message) =>
        new LocalComputerCapabilityError(message),
    });
    this.#lookAroundProbe = new RunnerLookAroundProbe({
      createId: context.createId,
      getConnection: (computerId) =>
        this.#connections.getConnection(computerId),
      sendToCurrentRunner: (envelope) =>
        this.#connections.sendToCurrentRunner(envelope),
      supportsLookAroundProbe: (daemonVersion) =>
        isComputerVersionAtLeast(
          daemonVersion,
          FIRST_LOOK_AROUND_PROBE_COMPUTER_VERSION,
        ),
      createOfflineError: () => new LocalComputerOfflineError(),
      createNotFoundError: () => new LocalComputerNotFoundError(),
      createCapabilityError: (message) =>
        new LocalComputerCapabilityError(message),
    });
    validateRunnerGatewayContext(context);
    this.configuredPublicOrigin = options.contextContent?.publicOrigin;
    if (options.contextContent) {
      this.contextViewContent = createContextViewContent({
        ...options.contextContent,
        isCurrentConnection: (computerId, connectionEpoch) =>
          this.#connections.isCurrentConnection(computerId, connectionEpoch),
        staticPrefixes: (computerId, prefixOptions) =>
          renderStaticPrefixBundle({
            ...context.deploymentFeatures,
            shellDialect: shellDialectFromPlatform(
              this.#connections.localComputerPlatform(computerId),
              "pi",
              {
                windowsGitBash:
                  prefixOptions?.windowsGitBash ??
                  this.#connections.localComputerHasWindowsGitBash(computerId),
              },
            ),
          }),
      });
    }
  }
  subscribeLocalComputerReady(
    listener: (
      computerId: string,
      readyRuntimeTypes?: readonly LocalRuntimeType[],
    ) => void,
  ): () => void {
    return this.#connections.subscribeLocalComputerReady(listener);
  }

  async awaitLocalComputerReconnect(
    computerId: string,
    signal: AbortSignal,
  ): Promise<void> {
    return this.#connections.awaitLocalComputerReconnect(computerId, signal);
  }

  async awaitInitialRuntimeDiagnostics(
    computerId: string,
    signal?: AbortSignal,
    runtimeType?: LocalRuntimeType,
  ): Promise<void> {
    return this.#connections.awaitInitialRuntimeDiagnostics(
      computerId,
      signal,
      runtimeType,
    );
  }

  isLocalComputerExecutionReady(computerId: string): boolean {
    return this.#connections.isLocalComputerExecutionReady(computerId);
  }

  isLocalRuntimeExecutionReady(
    computerId: string,
    runtimeType: LocalRuntimeType,
  ): boolean {
    return this.#connections.isLocalRuntimeExecutionReady(
      computerId,
      runtimeType,
    );
  }

  /** Admits Computers once this process has opened its epoch. */
  openConnections(): void {
    this.#connections.openConnections();
  }

  /** Disconnects active Computers and clears retained per-runner metadata caches. */
  close(): void {
    this.#connections.close();
    this.#localSpeech.close();
  }

  async acceptConnection(
    principal: RunnerGatewayPrincipal,
    value: RunnerHello,
    peer: RunnerGatewayPeer,
    options?: RunnerGatewayConnectionOptions,
  ): Promise<RunnerGatewayConnection> {
    return this.#connections.acceptConnection(principal, value, peer, options);
  }

  async requireComputerReinstall(
    principal: RunnerGatewayPrincipal,
  ): Promise<void> {
    return this.#connections.requireComputerReinstall(principal);
  }

  async acceptOutdatedComputer(
    principal: RunnerGatewayPrincipal,
    hello: OutdatedComputerHello,
  ): Promise<OutdatedComputerWelcome> {
    return this.#connections.acceptOutdatedComputer(principal, hello);
  }

  readReadyLocalAgentRunnerRevision(options: LocalAgentRunnerOptions): number {
    return this.#lifecycle.readReadyLocalAgentRunnerRevision(options);
  }

  async ensureReadyLocalAgentRunner(
    options: LocalAgentRunnerOptions,
  ): Promise<number> {
    return this.#lifecycle.ensureReadyLocalAgentRunner(options);
  }

  noteAgentPlacement(agentId: string, computerId: string): Promise<void> {
    return this.#lifecycle.noteAgentPlacement(agentId, computerId);
  }

  async finalizeDeletedLocalAgentRunner(agentId: string): Promise<void> {
    return this.#lifecycle.finalizeDeletedLocalAgentRunner(agentId);
  }

  async acquireOperationCapacity(
    target: RunnerCapacityTarget,
    signal: AbortSignal,
    onQueueWait?: (queueAhead: number) => void,
  ): Promise<RunnerCapacityPermit> {
    return this.#operations.acquireOperationCapacity(
      target,
      signal,
      onQueueWait,
    );
  }

  async startOperation(
    target: RunnerOperationTarget,
  ): Promise<RunnerOperation> {
    try {
      return await this.#operations.startOperation(target);
    } catch (error) {
      if (
        !(error instanceof LocalComputerModelError) ||
        target.request.runtime.type !== "antigravity" ||
        target.request.runtime.model === undefined
      ) {
        throw error;
      }
      const recoveryEpoch = this.#connections.getConnection(
        target.runnerId,
      )?.connectionEpoch;
      if (recoveryEpoch === undefined) throw error;
      const recovered = await this.recoverAntigravityModelCatalog({
        tenantId: target.tenantId,
        ownerActorId: target.ownerActorId,
        computerId: target.runnerId,
        modelId: target.request.runtime.model,
        agentId: target.agentId,
        signal: target.signal,
        preemptSignal: target.preemptSignal,
        ...(target.antigravityModelRecoveryBudget
          ? { budget: target.antigravityModelRecoveryBudget }
          : {}),
      });
      if (
        !recovered ||
        !this.#connections.isCurrentConnection(target.runnerId, recoveryEpoch)
      ) {
        throw error;
      }
      // The failed attempt released any caller-supplied capacityPermit in its
      // finally block; omit capacityPermit so the retry reserves fresh capacity.
      return await this.#operations.startOperation(
        {
          ...target,
          capacityPermit: undefined,
        },
        recoveryEpoch,
      );
    }
  }

  /**
   * Performs one bounded recovery wait for a stale Antigravity model catalog
   * (e.g. degraded `models=1` right after a local Orca account switch), nudging
   * the Daemon via `antigravity_vault` `list` and waiting for the refreshed
   * diagnostics plus any same-generation placement refresh to become ready on
   * the same connection epoch. Callers may pass a shared `budget` so cold-start
   * preflight, next-turn async preflight, and `startOperation` share one
   * recovery attempt per turn.
   */
  async recoverAntigravityModelCatalog(options: {
    readonly tenantId: string;
    readonly ownerActorId?: string;
    readonly computerId: string;
    readonly modelId: string;
    readonly agentId?: string;
    readonly signal?: AbortSignal;
    readonly preemptSignal?: AbortSignal;
    readonly budget?: AntigravityModelRecoveryBudget;
  }): Promise<boolean> {
    if (options.budget?.consumed) {
      return false;
    }
    if (
      !options.ownerActorId ||
      this.#context.antigravityModelRecoveryWaitMs <= 0
    ) {
      return false;
    }
    const waitSignal = options.preemptSignal
      ? options.signal
        ? AbortSignal.any([options.signal, options.preemptSignal])
        : options.preemptSignal
      : options.signal;
    if (waitSignal?.aborted) {
      return false;
    }
    const connection = this.#connections.getConnection(options.computerId);
    if (
      !isServingConnection(connection) ||
      !isComputerVersionAtLeast(
        connection.hello.daemon_version,
        FIRST_ANTIGRAVITY_VAULT_COMPUTER_VERSION,
      )
    ) {
      return false;
    }
    const beforeDiagnostic = connection.hello.runtime_diagnostics.find(
      ({ type }) => type === "antigravity",
    );
    if (beforeDiagnostic?.status !== "ready") {
      return false;
    }
    const connectionEpoch = connection.connectionEpoch;
    const beforeRevision = connection.runtimeDiagnosticsRevision;
    const beforeEmail =
      beforeDiagnostic.account_email?.trim().toLowerCase() ?? "";
    const placementState = (): "none" | "pending" | "ready" | "failed" =>
      options.agentId
        ? this.#lifecycle.placementObservationState(
            options.computerId,
            options.tenantId,
            options.agentId,
          )
        : "none";
    const modelOffered = (): boolean =>
      findRuntimeModel(
        this.#preparation.runtimeModelsForComputer(options.computerId),
        "antigravity",
        options.modelId,
      ) !== undefined;
    const readyToProceed = (): boolean => {
      const current = this.#connections.getConnection(options.computerId);
      return (
        current?.connectionEpoch === connectionEpoch &&
        (current.pendingDiagnosticsRefreshes ?? 0) === 0 &&
        modelOffered() &&
        placementState() !== "pending" &&
        placementState() !== "failed"
      );
    };
    const connectionStillValid = (): boolean => {
      const current = this.#connections.getConnection(options.computerId);
      return (
        current?.connectionEpoch === connectionEpoch &&
        isServingConnection(current) &&
        placementState() !== "failed"
      );
    };
    if (readyToProceed()) {
      return true;
    }
    if (options.budget) {
      options.budget.consumed = true;
    }

    const recoveryAbort = new AbortController();
    const combinedSignal = waitSignal
      ? AbortSignal.any([waitSignal, recoveryAbort.signal])
      : recoveryAbort.signal;

    // Subscribe to runtime_diagnostics and same-epoch placement readiness
    // before nudging the Daemon so an in-flight probe cannot settle in between.
    const diagnosticsWait = this.#context.runtimeDiagnosticsWaiters
      .waitForUpdate(
        options.computerId,
        connectionEpoch,
        connectionStillValid,
        readyToProceed,
        this.#context.antigravityModelRecoveryWaitMs,
        combinedSignal,
      )
      .catch(() => false);

    // Nudge the Daemon to check host credentials immediately and refresh
    // Antigravity if the account switched; short-circuit early when the Daemon
    // confirms the exact same known account and diagnostics revision.
    const vaultCheck = this.executeAntigravityVault({
      tenantId: options.tenantId,
      ownerActorId: options.ownerActorId,
      computerId: options.computerId,
      action: "list",
      signal: combinedSignal,
    }).then(
      (result) => {
        // An Orca fallback can only describe the native seed, which may still
        // belong to the previous account. This also covers older Daemons.
        const currentAccount = result.snapshot.current_account;
        if (
          !currentAccount.present ||
          (result.snapshot.orca_installed &&
            result.snapshot.source === "native_single")
        )
          return;
        const snapshotEmail = currentAccount.email?.trim().toLowerCase() ?? "";
        const snapshotSubject = currentAccount.subject?.trim() ?? "";
        const snapshotAccountId = currentAccount.account_id?.trim() ?? "";
        const activeAccount =
          result.snapshot.accounts.find((account) => account.is_active) ??
          result.snapshot.accounts.find((account) => account.is_selected);
        const activeEmail = activeAccount?.email?.trim().toLowerCase() ?? "";
        const activeSubject = activeAccount?.subject?.trim() ?? "";
        const activeId = activeAccount?.id?.trim() ?? "";
        const snapshotConflictsWithActive =
          activeAccount !== undefined &&
          ((snapshotAccountId !== "" &&
            activeId !== "" &&
            snapshotAccountId !== activeId) ||
            (snapshotSubject !== "" &&
              activeSubject !== "" &&
              snapshotSubject !== activeSubject) ||
            (activeEmail !== "" && activeEmail !== snapshotEmail) ||
            (activeEmail === "" &&
              (snapshotSubject === "" || activeSubject === "")));
        const currentConnection = this.#connections.getConnection(
          options.computerId,
        );
        if (
          beforeEmail !== "" &&
          snapshotEmail !== "" &&
          !snapshotConflictsWithActive &&
          snapshotEmail === beforeEmail &&
          currentConnection?.connectionEpoch === connectionEpoch &&
          currentConnection.runtimeDiagnosticsRevision === beforeRevision &&
          !modelOffered()
        ) {
          recoveryAbort.abort();
        }
      },
      (vaultError) => {
        if (
          vaultError instanceof LocalAntigravityVaultError &&
          !vaultError.retryable
        ) {
          recoveryAbort.abort();
        }
      },
    );

    try {
      const recovered = await diagnosticsWait;
      if (waitSignal?.aborted) {
        throw waitSignal.reason;
      }
      return recovered && connectionStillValid() && readyToProceed();
    } finally {
      recoveryAbort.abort();
      await vaultCheck.catch(() => undefined);
    }
  }

  async authorizeLocalMcpRelay(options: {
    run: LocalMcpRelayRunIdentity;
    operationId: string;
    executionLeaseId: string;
    descriptor: LocalMcpRelayDescriptor;
    methodClass?:
      | "initialize"
      | "initialized"
      | "tools_list"
      | "tools_call"
      | "other";
    signal?: AbortSignal;
  }): Promise<void> {
    return this.#preparation.authorizeLocalMcpRelay(options);
  }

  async ensureAgentCliCredential(
    options: AgentCliCredentialEnsure,
  ): Promise<void> {
    return this.#cli.ensureAgentCliCredential(options);
  }

  async revokeAgentRunTokens(options: AgentCliRunTokenRevoke): Promise<void> {
    const issuer = this.#context.agentCliCredentialIssuer;
    if (!issuer?.revokeRunTokens) return;
    await issuer.revokeRunTokens(
      { tenantId: options.tenantId, agentId: options.agentId },
      {
        ...(options.runId ? { runId: options.runId } : {}),
        ...(options.jti ? { jti: options.jti } : {}),
      },
      options.signal,
    );
  }

  async inspectDetachedLocalHistory(
    options: DetachedLocalHistoryRequest,
  ): Promise<DebugHistoryInspectionResult> {
    return this.#debug.inspectDetachedLocalHistory(options);
  }

  inspectLocalContext(options: {
    readonly context: LocalContextViewIdentity;
    readonly request: DebugHistoryInspectionRequest;
    readonly detachedHistory?: boolean;
    readonly signal?: AbortSignal;
  }): Promise<DebugHistoryInspectionResult> {
    return this.#debug.inspectLocalContext(options);
  }

  canReadDetachedHistory(
    computerId: string,
    runtimeType: LocalRuntimeType,
  ): boolean {
    return this.#debug.canReadDetachedHistory(computerId, runtimeType);
  }

  async connectLocalBrowser(
    command: LocalBrowserConnectionCommand,
  ): Promise<LocalBrowserConnectionStatus> {
    return this.#capabilities.connectLocalBrowser(command);
  }

  async computerPermissions(
    command: LocalComputerPermissionCommand,
  ): Promise<LocalComputerPermissionStatus> {
    return this.#capabilities.computerPermissions(command);
  }

  async scanLocalSkills(
    command: LocalSkillScanCommand,
  ): Promise<LocalSkillScanResult> {
    return this.#capabilities.scanLocalSkills(command);
  }

  async packageLocalSkill(
    command: LocalSkillPackageCommand,
  ): Promise<LocalSkillPackageArchive> {
    return this.#capabilities.packageLocalSkill(command);
  }

  async actOnLocalModels(
    command: LocalModelActionCommand,
  ): Promise<LocalModelActionAck> {
    return this.#localModels.act(command);
  }

  async actOnLocalModelsKit(
    command: LocalModelsKitActionCommand,
  ): Promise<LocalModelsKitActionAck> {
    return this.#localModelsKit.act(command);
  }

  async readLocalModelsStaticMetrics(
    command: LocalModelsStaticMetricsCommand,
  ): Promise<LocalModelsStaticMetricsResponse> {
    return this.#localModelsStaticMetrics.readStaticMetrics(command);
  }

  async readLocalModelRequestMetrics(
    command: LocalModelRequestMetricsCommand,
  ): Promise<LocalModelRequestMetricsResponse> {
    return this.#localModelsStaticMetrics.readRequestMetrics(command);
  }

  async ensureLocalModelLoaded(
    options: EnsureLocalModelLoadedOptions,
  ): Promise<boolean> {
    return this.#localModels.ensureLoaded(options);
  }

  async actOnLocalSpeech(
    command: LocalSpeechActionCommand,
  ): Promise<LocalSpeechActionAck> {
    return this.#localSpeech.act(command);
  }

  async transcribeLocalAsr(
    command: LocalAsrTranscribeCommand,
  ): Promise<LocalAsrTranscribeResult> {
    return this.#localSpeech.transcribe(command);
  }

  async actOnLocalTts(
    command: LocalTtsActionCommand,
  ): Promise<LocalTtsActionAck> {
    return this.#localTts.act(command);
  }

  async synthesizeLocalTts(
    command: LocalTtsSynthesizeCommand,
  ): Promise<LocalTtsSynthesizeResult> {
    return this.#localTts.synthesize(command);
  }

  async synthesizeCompanionLocalTts(
    request: CompanionLocalTtsRequest,
  ): Promise<CompanionLocalTtsResult> {
    return this.#localTts.synthesizeCompanion(request);
  }

  async streamLocalTts(
    command: LocalTtsStreamCommand,
  ): Promise<LocalTtsStreamStart> {
    return this.#localTts.stream(command);
  }

  async modelSource(command: LocalModelSourceCommand) {
    return this.#capabilities.modelSource(command);
  }

  async downloadSource(command: LocalDownloadSourceCommand) {
    return this.#capabilities.downloadSource(command);
  }

  async systemTelemetry(command: LocalSystemTelemetryCommand) {
    return this.#capabilities.systemTelemetry(command);
  }

  async localAiControl(command: LocalAiControlCommand) {
    return this.#capabilities.localAiControl(command);
  }

  async executeAntigravityVault(
    command: LocalAntigravityVaultCommand,
  ): Promise<LocalAntigravityVaultResult> {
    return this.#antigravityVault.execute(command);
  }

  async executeGoogleDirect(
    command: LocalGoogleDirectCommand,
  ): Promise<LocalGoogleDirectResult> {
    return this.#googleDirect.execute(command);
  }

  async executeRoutinePrecheck(
    command: LocalRoutinePrecheckCommand,
  ): Promise<LocalRoutinePrecheckResult> {
    return this.#routinePrecheck.execute(command);
  }

  async probeLookAround(
    command: LocalLookAroundProbeCommand,
  ): Promise<LocalLookAroundProbeResult> {
    return this.#lookAroundProbe.probe(command);
  }

  async runLookAroundSweep(
    command: LocalLookAroundSweepCommand,
  ): Promise<LocalLookAroundSweepResult> {
    return this.#lookAround.runSweep(command);
  }

  async runtimeSetup(
    command: LocalRuntimeSetupCommand,
  ): Promise<LocalRuntimeSetupStatus> {
    return this.#capabilities.runtimeSetup(command);
  }

  exchangeChannel(
    command: LocalPluginConfigureCommand,
    request: Parameters<RunnerLocalCapabilities["exchangeChannel"]>[1],
  ) {
    return this.#capabilities.exchangeChannel(command, request);
  }

  async configurePlugin(command: LocalPluginConfigureCommand) {
    return this.#capabilities.configurePlugin(command);
  }

  async runLocalComputerMutation<T>(
    computerId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    return this.#connections.runLocalComputerMutation(computerId, operation);
  }

  async removeLocalComputer(command: {
    readonly tenantId: string;
    readonly ownerActorId: string;
    readonly computerId: string;
  }): Promise<void> {
    return this.#connections.removeLocalComputer(command);
  }

  requireLocalPlacement(
    requirement: LocalPlacementRequirement,
    modelId: string,
    reasoningEffort?: LocalReasoningEffort,
  ): LocalRuntimeModelDefinition {
    return this.#connections.requireLocalPlacement(
      requirement,
      modelId,
      reasoningEffort,
    );
  }

  localComputerPlatform(computerId: string): string | undefined {
    return this.#connections.localComputerPlatform(computerId);
  }

  localComputerHasWindowsGitBash(computerId: string): boolean {
    return this.#connections.localComputerHasWindowsGitBash(computerId);
  }

  localComputerPublicOrigin(computerId: string): string | undefined {
    return this.#connections.localComputerPublicOrigin(computerId);
  }

  /** The models a connected Computer reports for a Runtime; undefined while
   * it is offline. */
  runtimeModels(
    computerId: string,
    runtimeType: LocalRuntimeType,
  ): readonly LocalRuntimeModelDefinition[] | undefined {
    const connection = this.#connections.getConnection(computerId);
    if (!connection?.connected) return undefined;
    const models =
      this.#preparation.runtimeModelsForComputer(computerId)[runtimeType];
    if (runtimeType !== "pi") return models;
    if (!this.#connections.supportsLocalModelsConcurrencyProbe(computerId)) {
      return models;
    }
    const snapshot = connection.localModelsSnapshot;
    if (!snapshot?.available) return models;
    const loadedConcurrency = new Map<string, number>();
    for (const row of snapshot.models) {
      if (
        row.state === "loaded" &&
        row.pi_model &&
        typeof row.concurrency === "number" &&
        Number.isSafeInteger(row.concurrency) &&
        row.concurrency >= 1
      ) {
        loadedConcurrency.set(
          normalizeLocalPiModel(row.pi_model),
          row.concurrency,
        );
      }
    }
    if (loadedConcurrency.size === 0) return models;
    return models.map((model) => {
      if (model.concurrencyFixed) return model;
      const concurrency = loadedConcurrency.get(
        normalizeLocalPiModel(model.id),
      );
      return concurrency === undefined ? model : { ...model, concurrency };
    });
  }

  supportsDurableCodexSession(runnerId: string): boolean {
    return this.#connections.supportsDurableCodexSession(runnerId);
  }

  prepareProvider(
    target: RunnerProviderPrepareTarget,
    options: RunnerProviderPrepareOptions,
  ): { readonly prepareId: string } | undefined {
    return this.#preparation.prepareProvider(target, options);
  }

  compactParkedSession(
    target: RunnerSessionCompactTarget,
    options: RunnerSessionCompactOptions,
  ): Promise<RunnerSessionCompactOutcome> {
    return this.#compaction.compactParkedSession(target, options);
  }

  supportsSessionCompaction(
    computerId: string,
    runtimeType: LocalRuntimeType,
  ): boolean {
    return this.#connections.supportsSessionCompaction(computerId, runtimeType);
  }

  /** Whether the connected Computer supports explicit `model` selection on model_invoke. */
  supportsModelInvokeModel(computerId: string): boolean {
    const connection = this.#connections.getConnection(computerId);
    return Boolean(
      connection &&
      this.#connections.supportsModelInvokeModel(
        computerId,
        connection.connectionEpoch,
      ),
    );
  }

  /** Whether the connected Computer supports streamed model deltas on model_invoke. */
  supportsModelInvokeDelta(computerId: string): boolean {
    const connection = this.#connections.getConnection(computerId);
    return Boolean(
      connection &&
      this.#connections.supportsModelInvokeDelta(
        computerId,
        connection.connectionEpoch,
      ),
    );
  }

  /**
   * Runs one model call on the Computer's signed-in Runtime once the model
   * queue admits it. It takes no Operation slot. Throws
   * LocalComputerOfflineError when the Computer is offline or drops, and
   * RunnerModelInvokeUnavailableError when it cannot run this Runtime.
   */
  invokeModel(
    computerId: string,
    request: RunnerModelInvokeRequest,
  ): Promise<RunnerModelInvokeOutcome> {
    return this.#modelInvocation.invokeModel(computerId, request);
  }

  /** Reserves a place for one model call on this endpoint. */
  acquireModelCall(
    endpoint: ModelEndpoint,
    work: ModelWork,
    signal: AbortSignal,
  ): Promise<ModelLease> {
    const resolved = resolveQueueEndpoint(
      endpoint.computerId,
      endpoint.runtimeType,
      endpoint.model,
      this.#preparation.runtimeModelsForComputer(endpoint.computerId),
    );
    return this.#queue.acquire(resolved, work, signal);
  }

  /** Pure read-only ModelQueue & AdaptiveLimit lane health summary. */
  queueHealthSummary(computerId?: string): ModelQueueHealth {
    return this.#queue.healthSummary(computerId);
  }

  pauseModelQueue(endpoint: ModelQueueControlEndpoint): boolean {
    if (!isSupportedLocalRuntimeType(endpoint.runtime_type)) return false;
    return this.#queue.pause(
      resolveQueueEndpoint(
        endpoint.computer_id,
        endpoint.runtime_type,
        endpoint.model,
        this.#preparation.runtimeModelsForComputer(endpoint.computer_id),
      ),
    );
  }

  resumeModelQueue(endpoint: ModelQueueControlEndpoint): boolean {
    if (!isSupportedLocalRuntimeType(endpoint.runtime_type)) return false;
    return this.#queue.resume(
      resolveQueueEndpoint(
        endpoint.computer_id,
        endpoint.runtime_type,
        endpoint.model,
        this.#preparation.runtimeModelsForComputer(endpoint.computer_id),
      ),
    );
  }

  cancelQueuedModelCall(
    endpoint: ModelQueueControlEndpoint,
    key: string,
  ): boolean {
    if (!isSupportedLocalRuntimeType(endpoint.runtime_type)) return false;
    return this.#queue.cancelWaiting(
      resolveQueueEndpoint(
        endpoint.computer_id,
        endpoint.runtime_type,
        endpoint.model,
        this.#preparation.runtimeModelsForComputer(endpoint.computer_id),
      ),
      key,
    );
  }

  callComputerTool(request: ComputerToolRequest) {
    return this.#computerTools.call(request);
  }

  callHerdrCore(request: OwnerHerdrCoreCallRequest) {
    return this.#herdrCore.callOwnerTool(request);
  }

  supportsHerdrCore(computerId: string): boolean {
    return this.#herdrCore.supportsHerdrCore(computerId);
  }

  servingOwnerConnectionEpoch(
    computerId: string,
    tenantId: string,
    ownerActorId: string,
  ): number | undefined {
    return this.#herdrCore.servingOwnerConnectionEpoch(
      computerId,
      tenantId,
      ownerActorId,
    );
  }

  onHerdrCoreComputerDisconnected(
    listener: (computerId: string) => void,
  ): () => void {
    return this.#herdrCore.onComputerDisconnected(listener);
  }

  /** Restrict local model discovery to connected Computers of this exact owner. */
  onlineOwnerPiComputers(tenantId: string, ownerActorId: string): string[] {
    const ids: string[] = [];
    for (const connection of this.#connections.allConnections()) {
      if (
        connection.tenantOwners.get(tenantId) === ownerActorId &&
        this.#connections.isLocalRuntimeExecutionReady(
          connection.runnerId,
          "pi",
        ) &&
        this.supportsModelInvokeModel(connection.runnerId)
      )
        ids.push(connection.runnerId);
    }
    return ids;
  }

  /** Latest local model library snapshot reported by a connected Computer. */
  localModelsSnapshot(computerId: string): LocalModelsSnapshot | undefined {
    const connection = this.#connections.getConnection(computerId);
    return connection?.connected ? connection.localModelsSnapshot : undefined;
  }

  modelInvokeAvailability(computerId: string, runtimeType: LocalRuntimeType) {
    return this.#connections.modelInvokeAvailability(computerId, runtimeType);
  }

  supportsModelInvoke(
    computerId: string,
    runtimeType: LocalRuntimeType,
  ): boolean {
    return this.#connections.supportsModelInvoke(computerId, runtimeType);
  }
}
