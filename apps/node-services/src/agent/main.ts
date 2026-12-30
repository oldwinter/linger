import { crystalRuntime } from "./agent-features/crystal-lingerx/runtime.js";
import { join } from "node:path";

import type { CompanionLocalTtsSynthesizer } from "../companion-local-tts.js";
import type {
  ModelQueueControls,
  ModelQueueHealth,
} from "../companion-health.js";
import type { Flashback } from "../flashback.js";
import type { HttpHost } from "../http-host.js";
import {
  normalizeHybridReasoningEffort,
  type HybridRouterRuntimeBridge,
} from "../hybrid-router/index.js";
import {
  createRuntimeModelCall,
  createTeamHubAnotherMePlacementSource,
  createTeamHubBackgroundOutcomeReporter,
  createTeamHubModelCallUsageReporter,
  type ModelCall,
} from "../runtime-model-call.js";
import { createTeamHubSessionCompactUsageReporter } from "../usage-totals.js";
import { createModelCallLog } from "../model-call-log.js";
import type { ProcessControl } from "../process-lifecycle.js";

import { bootstrapAgentManager } from "./bootstrap/bootstrap-agent-manager.js";
import { removeRetiredAgentState } from "./bootstrap/retired-agent-state.js";
import { createAgentManagerOperationalReadiness } from "./bootstrap/agent-manager-operational-readiness.js";
import { readAgentServiceConfig } from "./config.js";
import { TeamHubRunnerCredentialAuthority } from "./runner-gateway/runner-credential-authority.js";
import { RunnerGateway } from "./runner-gateway/runner-gateway.js";
import { runtimeModelGateway } from "./runner-gateway/runtime-model-gateway.js";
import { createTeamHubAgentCliCredentialIssuer } from "./runner-gateway/agent-cli-credential-issuer.js";
import { createComputerDaemonIdentityVerifier } from "./runner-gateway/daemon-identity-verifier.js";
import { createTeamHubLocalComputerRegistry } from "./runner-gateway/local-computer-registry.js";
import { createTeamHubRuntimeStateClient } from "./executor/teamhub-runtime-state-client.js";

import {
  closeAgentLogs,
  createAgentLogger,
  setAgentLogDirectory,
} from "./observability/agent-log.js";
import {
  createSoulGrowthAuthorizationResolver,
  mountSoulGrowthRoutes,
  SoulGrowthService,
} from "./agent-features/soul-growth-lingerx/index.js";
import { loadComputerRelease } from "./runner-gateway/computer-release.js";
import {
  createComputerInstallRoute,
  renderShellInstallers,
  renderWindowsInstallers,
  resolveInstallOrigin,
} from "./runner-gateway/install-route.js";

/** How long active Runs may finish before shutdown requeues them. */
const RUN_DRAIN_TIMEOUT_MS = 5_000;
/** One Room callback request to TeamHub. */
const ROOM_REQUEST_TIMEOUT_MS = 10_000;
/** One `/readyz` dependency probe. */
const READINESS_TIMEOUT_MS = 3_000;

export interface AgentRoleHost extends ProcessControl {
  readonly http: HttpHost;
  /** Only an already resident, in-process provider. No HTTP retrieval client. */
  readonly crystalEmbeddings?: import("./agent-features/crystal-lingerx/service.js").HotEmbeddings;
  /** Memory's flashback when the memory role shares this process. */
  readonly flashback?: Flashback;
  /** Replaces ROOM_REQUEST_TIMEOUT_MS; process tests shorten it. */
  readonly roomRequestTimeoutMs?: number;
  /** Late-bound getter for the in-process Hybrid Router runtime bridge. */
  readonly hybridRouterBridge?: () => HybridRouterRuntimeBridge | undefined;
}

/** Starts the Agent Service on the shared listener. Its model call
 * runs background prompts on Local Computers; it is absent without them. */
export async function startAgentService(host: AgentRoleHost): Promise<{
  exchangeChannel?: RunnerGateway["exchangeChannel"];
  modelCall?: ModelCall;
  companionLocalTts?: CompanionLocalTtsSynthesizer;
  modelQueueHealth?: (computerId?: string) => ModelQueueHealth;
  modelQueueControls?: ModelQueueControls;
  stop(): Promise<void>;
}> {
  const { signal, progress: shutdownProgress } = host;
  host.onExit((budgetMs) => closeAgentLogs(budgetMs));
  const config = readAgentServiceConfig(process.env);
  setAgentLogDirectory(config.logDirectory);
  const roomRequestTimeoutMs =
    host.roomRequestTimeoutMs ?? ROOM_REQUEST_TIMEOUT_MS;
  const runnerGatewayConfiguration = config.runnerGateway?.configuration;
  const releaseRoot = config.computerReleaseRoot;
  const computerRelease = await loadComputerRelease(releaseRoot);
  const releaseLogger = createAgentLogger({ component: "computer-release" });
  if (!computerRelease) {
    releaseLogger.log("warn", "computer_release.missing", {
      root: releaseRoot,
    });
  }
  const installOrigin = resolveInstallOrigin(config.webPublicOrigin);
  if (computerRelease && !installOrigin) {
    releaseLogger.log("warn", "computer_release.installer_unavailable", {
      reason: "WEB_PUBLIC_ORIGIN is not set",
    });
  }
  const computerInstallation = computerRelease && {
    release: computerRelease,
    ...(installOrigin
      ? {
          shell: renderShellInstallers(computerRelease, installOrigin),
          windows: renderWindowsInstallers(computerRelease, installOrigin),
        }
      : {}),
  };
  const roomBaseUrl = config.teamHubBaseUrl;
  const { serviceToken, inboundServiceToken } = config;
  const runtimeStateClient = createTeamHubRuntimeStateClient({
    baseUrl: roomBaseUrl,
    serviceToken,
    requestTimeoutMs: roomRequestTimeoutMs,
  });
  const unmountInstall = host.http.mount(
    createComputerInstallRoute(computerInstallation),
  );
  let runnerGateway: RunnerGateway | undefined;
  let soulGrowthService: SoulGrowthService | undefined;
  let unmountCrystal: (() => void) | undefined;
  let unmountSoulGrowthRoutes: (() => void) | undefined;
  try {
    const localComputerRegistry = config.runnerGateway
      ? createTeamHubLocalComputerRegistry(runtimeStateClient)
      : undefined;
    const runnerCredentialAuthority =
      config.runnerGateway && localComputerRegistry
        ? new TeamHubRunnerCredentialAuthority({
            signingKey: config.runnerGateway.runnerSigningKey,
            registry: localComputerRegistry,
          })
        : undefined;
    const localContextRuntime = config.runnerGateway?.localContextRuntime;
    const modelCallLogger = createAgentLogger({ component: "model-call" });
    const teamHubModelInvokeUsage = createTeamHubModelCallUsageReporter({
      baseUrl: roomBaseUrl,
      serviceToken,
      logger: modelCallLogger,
    });
    const teamHubSessionCompactUsage = createTeamHubSessionCompactUsageReporter(
      {
        baseUrl: roomBaseUrl,
        serviceToken,
        logger: createAgentLogger({ component: "context-executor" }),
      },
    );
    runnerGateway =
      runnerGatewayConfiguration && localComputerRegistry
        ? new RunnerGateway({
            openConnectionsLater: true,
            ...(localContextRuntime
              ? {
                  contextContent: {
                    publicOrigin: localContextRuntime.publicOrigin,
                    signingKey: localContextRuntime.contentSigningKey,
                  },
                }
              : {}),
            computerRegistry: localComputerRegistry,
            modelQueueConcurrency: config.modelQueueConcurrency,
            localSpeech: config.localSpeech,
            logDirectory: config.logDirectory,
            ...(host.hybridRouterBridge
              ? { hybridRouterBridge: host.hybridRouterBridge }
              : {}),
            onModelInvokeUsage: (report) => {
              teamHubModelInvokeUsage(report);
              host.hybridRouterBridge?.()?.recordModelInvokeUsage(report);
            },
            onSessionCompactUsage: (report) => {
              const recorded = teamHubSessionCompactUsage(report);
              host.hybridRouterBridge?.()?.recordSessionCompactUsage(report);
              return recorded;
            },
            recordRunOperation: async (record) => {
              await runtimeStateClient.recordRunOperation({
                context_key: record.contextKey,
                epoch: record.epoch,
                run_id: record.runId,
                operation_id: record.operationId,
                runtime_type: record.runtimeType,
                ...(record.turnId ? { turn_id: record.turnId } : {}),
                ...(record.usage ? { usage: [...record.usage] } : {}),
                ...(record.estimatedContextBreakdown
                  ? {
                      estimated_context_breakdown:
                        record.estimatedContextBreakdown,
                    }
                  : {}),
              });
              if (record.usage && record.usage.length > 0) {
                const effort = normalizeHybridReasoningEffort(
                  record.reasoningEffort,
                );
                host.hybridRouterBridge?.()?.recordRunOperationUsage({
                  runtimeType: record.runtimeType,
                  ...(record.runKind ? { runKind: record.runKind } : {}),
                  ...(effort ? { effort } : {}),
                  usage: record.usage,
                });
              }
            },
            ...(computerRelease ? { computerRelease } : {}),
            computerDaemonIdentityVerifier:
              createComputerDaemonIdentityVerifier(),
            agentCliCredentialIssuer: createTeamHubAgentCliCredentialIssuer({
              baseUrl: roomBaseUrl,
              cliBaseUrl: config.teamHubCliBaseUrl,
              serviceToken,
            }),
          })
        : undefined;

    // Stateless prompts on the owner's Agent Runtime: Agent Memory, Memory,
    // and TeamHub's /v1/model-calls.
    const modelCall =
      runnerGateway &&
      createRuntimeModelCall({
        gateway: runtimeModelGateway(runnerGateway),
        placements: createTeamHubAnotherMePlacementSource({
          baseUrl: roomBaseUrl,
          serviceToken,
        }),
        onBackgroundOutcome: createTeamHubBackgroundOutcomeReporter({
          baseUrl: roomBaseUrl,
          serviceToken,
          logger: modelCallLogger,
        }),
        logger: modelCallLogger,
        ...(host.hybridRouterBridge
          ? { hybridRouterBridge: host.hybridRouterBridge }
          : {}),
        callLog: createModelCallLog({
          directory: join(config.home, "model-calls"),
          logger: modelCallLogger,
        }),
      });

    const soulGrowthLogger = createAgentLogger({ component: "soul-growth" });
    soulGrowthService = new SoulGrowthService({
      storageDir: config.soulGrowthDir,
      logger: soulGrowthLogger,
      authorizationResolver: createSoulGrowthAuthorizationResolver({
        baseUrl: roomBaseUrl,
        serviceToken,
        runtimeStateClient,
        requestTimeoutMs: roomRequestTimeoutMs,
        logger: soulGrowthLogger,
      }),
      ...(modelCall ? { modelCall } : {}),
      ...(host.hybridRouterBridge
        ? { hybridRouterBridge: host.hybridRouterBridge }
        : {}),
      ...(runnerGateway
        ? {
            getLocalModelsSnapshot: (computerId) =>
              runnerGateway?.localModelsSnapshot(computerId),
          }
        : {}),
    });
    unmountSoulGrowthRoutes = mountSoulGrowthRoutes({
      http: host.http,
      service: soulGrowthService,
      serviceToken: inboundServiceToken,
      logger: soulGrowthLogger,
    });
    const crystal = crystalRuntime(
      config.crystalDir,
      modelCall,
      (id) => runnerGateway?.localModelsSnapshot(id),
      host.crystalEmbeddings,
      ({ tenantId, accountId }) =>
        runnerGateway?.onlineOwnerPiComputers(tenantId, accountId) ?? [],
    );
    unmountCrystal = crystal.mount(host.http, inboundServiceToken);
    soulGrowthService.start();

    await removeRetiredAgentState(config.home, config.contextHostRoot);
    signal.throwIfAborted();
    const application = await bootstrapAgentManager({
      signal,
      shutdownProgress,
      runGracePeriodMs: RUN_DRAIN_TIMEOUT_MS,
      runnerCredentialAuthority,
      runnerGateway,
      localContextRuntime,
      contextHostRoot: config.contextHostRoot,
      rearviewDir: config.rearviewDir,
      roomBaseUrl,
      operationalReadiness: createAgentManagerOperationalReadiness({
        teamHubBaseUrl: roomBaseUrl,
        requestTimeoutMs: READINESS_TIMEOUT_MS,
      }),
      ...(host.flashback ? { flashback: host.flashback } : {}),
      disableMemoryMaintenance: config.disableMemoryMaintenance,
      waitingBackgroundIdleTimeoutMs: config.waitingBackgroundIdleTimeoutMs,
      ...(modelCall ? { modelCall } : {}),
      ...(host.hybridRouterBridge
        ? { hybridRouterBridge: host.hybridRouterBridge }
        : {}),
      crystal: crystal.deps,
      soulGrowth: soulGrowthService,
      serviceToken,
      inboundServiceToken,
      runtimeStateClient,
      roomRequestTimeoutMs,
      httpHost: host.http,
    });

    console.log(`AgentManager API: ${application.address.url}`);

    const activeGateway = runnerGateway;
    const companionLocalTts: CompanionLocalTtsSynthesizer | undefined =
      activeGateway
        ? (request) => activeGateway.synthesizeCompanionLocalTts(request)
        : undefined;

    const modelQueueHealth = activeGateway
      ? (computerId?: string) => activeGateway.queueHealthSummary(computerId)
      : undefined;
    const modelQueueControls: ModelQueueControls | undefined = activeGateway
      ? {
          pause: (endpoint) => activeGateway.pauseModelQueue(endpoint),
          resume: (endpoint) => activeGateway.resumeModelQueue(endpoint),
          cancel: (endpoint, key) =>
            activeGateway.cancelQueuedModelCall(endpoint, key),
        }
      : undefined;

    return {
      ...(runnerGateway
        ? { exchangeChannel: runnerGateway.exchangeChannel.bind(runnerGateway) }
        : {}),
      ...(modelCall ? { modelCall } : {}),
      ...(companionLocalTts ? { companionLocalTts } : {}),
      ...(modelQueueHealth ? { modelQueueHealth } : {}),
      ...(modelQueueControls ? { modelQueueControls } : {}),
      stop: async () => {
        try {
          unmountCrystal?.();
          unmountSoulGrowthRoutes?.();
          unmountSoulGrowthRoutes = undefined;
          await soulGrowthService?.stop();
          await application.close();
        } finally {
          runnerGateway?.close();
          unmountInstall();
        }
      },
    };
  } catch (error) {
    unmountCrystal?.();
    unmountSoulGrowthRoutes?.();
    await soulGrowthService?.stop().catch(() => undefined);
    runnerGateway?.close();
    unmountInstall();
    throw error;
  }
}
