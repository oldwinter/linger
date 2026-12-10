import { randomBytes, randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";

import {
  hasBearerToken,
  serviceCredential,
  type JsonLogger,
} from "@linger/service-kit/node";

import type { HttpHost } from "./http-host.js";
import {
  createHybridRouterApp,
  createHybridRouterRuntimeBridge,
  createHybridTaskRouter,
  createSavingsLedger,
  startOmlxAvailabilitySync,
  type HybridRouterRuntimeBridge,
  type LocalRuntimeAvailabilitySnapshot,
} from "./hybrid-router/index.js";
import {
  BlindBattleManager,
  createLocalArenaApp,
  createLoopbackLlmCaller,
  CyberDebateOrchestrator,
  DEFAULT_LOCAL_OMLX_CHAT_COMPLETIONS_URL,
  normalizeLoopbackChatCompletionsUrl,
  SelfRefineRunner,
  type LocalLlmCaller,
} from "./local-arena/index.js";
import {
  applyLocalWikiSelfRefineRewrite,
  loadLocalMyRulesCorrectionsForLoraForge,
  loadLocalPocketNotesForLoraForge,
  loadLocalWikiDocumentsForSelfRefine,
  loadLocalWikiExcerptsForLoraForge,
} from "./local-ai-lab-sources.js";
import {
  assertSafeLocalForgePath,
  BaseVsLoraSandbox,
  createHostMemoryProbe,
  createHostTelemetryProbe,
  createLoraForgeApp,
  createNodeProcessRunner,
  IdleGateMonitor,
  LoraAdapterRegistry,
  LoraTrainer,
  type LocalProcessRunner,
  type LoraAdapterVersion,
  type TelemetryProvider,
} from "./lora-forge/index.js";
import { contextHostRoot, mirrorHome } from "./paths.js";
import type { ModelCall } from "./runtime-model-call.js";

export const LOCAL_ARENA_PREFIX = "/internal/v1/local-arena";
export const LORA_FORGE_PREFIX = "/internal/v1/lora-forge";
export const HYBRID_ROUTER_PREFIX = "/internal/v1/hybrid-router";

const DEFAULT_STOP_TIMEOUT_MS = 10_000;

/**
 * Resolves the loopback-only local oMLX chat-completions endpoint using the
 * unified precedence: explicit option -> `LOCAL_AI_LAB_LLM_URL` ->
 * `LINGER_LOCAL_INFERENCE_URL` -> `OMLX_BASE_URL` -> default oMLX `:8000`.
 */
export function resolveLocalAiLabLlmUrl(options: {
  readonly loopbackLlmUrl?: string;
  readonly environment?: NodeJS.ProcessEnv;
}): string {
  const env = options.environment ?? process.env;
  const rawUrl =
    options.loopbackLlmUrl?.trim() ||
    env.LOCAL_AI_LAB_LLM_URL?.trim() ||
    env.LINGER_LOCAL_INFERENCE_URL?.trim() ||
    env.OMLX_BASE_URL?.trim() ||
    DEFAULT_LOCAL_OMLX_CHAT_COMPLETIONS_URL;
  return normalizeLoopbackChatCompletionsUrl(rawUrl).toString();
}

export interface MountLocalAiLabOptions {
  readonly http: HttpHost;
  readonly logger: JsonLogger;
  readonly environment?: NodeJS.ProcessEnv;
  readonly storageRoot?: string;
  /** Optional read-only Memory context host root for Self-Refine and LoRA Wiki sources. */
  readonly memoryContextRoot?: string;
  readonly loopbackLlmUrl?: string;
  /** Optional home directory override for deterministic `~/.omlx/models` discovery tests. */
  readonly homeDir?: string;
  /** Optional parent shutdown signal (e.g. ProcessControl.signal). */
  readonly signal?: AbortSignal;
  /** Optional process runner override for deterministic testing. */
  readonly processRunner?: LocalProcessRunner;
  /** Optional host telemetry override for deterministic testing. */
  readonly telemetryProvider?: TelemetryProvider;
  /** Optional host physical unified memory override in bytes (defaults to `os.totalmem()`). */
  readonly hostTotalMemoryBytes?: number;
  /** Optional Airlock-protected cloud LLM caller for hybrid `/jury` debates. */
  readonly cloudLlmCaller?: LocalLlmCaller;
  /** Optional lazy Agent Runtime model call seam backing hybrid `/jury` cloud jurors. */
  readonly modelCall?: () => ModelCall | undefined;
  /** Optional override controlling periodic loopback oMLX availability syncing. */
  readonly omlxAvailabilitySync?: boolean;
  /** Optional periodic poll interval in ms for oMLX availability syncing (default 15s). */
  readonly omlxAvailabilityPollIntervalMs?: number;
  /** Optional custom fetch implementation for oMLX availability sync probes. */
  readonly omlxFetchImpl?: typeof fetch;
  /** Bounded wait for active LoRA jobs and requests to drain on stop(). */
  readonly stopTimeoutMs?: number;
}

export interface LocalAiLabHandle {
  readonly runtimeBridge: HybridRouterRuntimeBridge;
  /** Returns the currently active LoRA adapter for `baseModelId`, if any. */
  getActiveAdapter(baseModelId: string): Promise<LoraAdapterVersion | null>;
  /** Triggers an immediate loopback oMLX availability probe and bridge sync. */
  syncOmlxAvailability(): Promise<LocalRuntimeAvailabilitySnapshot>;
  stop(): Promise<void>;
}

function unauthenticatedResponse(): Response {
  return Response.json(
    {
      error: {
        code: "UNAUTHENTICATED",
        message: "Service bearer token is required",
        request_id: `request_${randomBytes(16).toString("hex")}`,
      },
    },
    { status: 401 },
  );
}

function createModelCallCloudLlmCaller(
  getModelCall: () => ModelCall | undefined,
): LocalLlmCaller {
  return async (request, signal) => {
    const modelCall = getModelCall();
    if (!modelCall) {
      throw new Error(
        "Cloud model runtime is not ready; connect the Local Computer or start the agent role.",
      );
    }
    const systemParts: string[] = [];
    const dialogueParts: string[] = [];
    for (const msg of request.messages) {
      if (msg.role === "system") {
        systemParts.push(msg.content);
      } else if (msg.role === "assistant") {
        dialogueParts.push(`Assistant:\n${msg.content}`);
      } else {
        dialogueParts.push(msg.content);
      }
    }
    if (request.responseFormat === "json_object") {
      systemParts.push(
        "Return a single valid JSON object with no surrounding markdown fences or extra text.",
      );
    }
    const instructions = systemParts.join("\n\n").trim() || undefined;
    const input = dialogueParts.join("\n\n").trim() || "Respond concisely.";
    const started = performance.now();
    const result = await modelCall.text({
      kind: "insight",
      key: `local-arena:jury:${randomUUID()}`,
      ...(instructions ? { instructions } : {}),
      input,
      ...(signal ? { signal } : {}),
    });
    return {
      content: result.output,
      modelId: result.model || request.modelId,
      latencyMs: Math.max(0, Math.round(performance.now() - started)),
    };
  };
}

/**
 * Mounts `/internal/v1/local-arena`, `/internal/v1/lora-forge`, and
 * `/internal/v1/hybrid-router` on Node Services' shared `HttpHost`, guarded by
 * the `node-services-internal` bearer credential.
 */
export async function mountLocalAiLabRoutes(
  options: MountLocalAiLabOptions,
): Promise<LocalAiLabHandle> {
  const env = options.environment ?? process.env;
  const credential = serviceCredential("node-services-internal", env);
  const rootDir =
    options.storageRoot ?? path.join(mirrorHome(env), "local-ai-lab");
  const memoryContextRoot =
    options.memoryContextRoot ??
    (options.storageRoot
      ? path.join(options.storageRoot, "memory-context")
      : contextHostRoot(env));
  const arenaDir = path.join(rootDir, "local-arena");
  const forgeDir = path.join(rootDir, "lora-forge");
  const routerDir = path.join(rootDir, "hybrid-router");

  const rawLlmCaller = createLoopbackLlmCaller({
    baseUrl: resolveLocalAiLabLlmUrl({
      loopbackLlmUrl: options.loopbackLlmUrl,
      environment: env,
    }),
    environment: env,
  });
  let activeLocalInferenceSlots = 0;
  const llmCaller: LocalLlmCaller = async (request, signal) => {
    activeLocalInferenceSlots += 1;
    try {
      return await rawLlmCaller(request, signal);
    } finally {
      activeLocalInferenceSlots = Math.max(0, activeLocalInferenceSlots - 1);
    }
  };

  const resolvedCloudLlmCaller =
    options.cloudLlmCaller ??
    (options.modelCall
      ? createModelCallCloudLlmCaller(options.modelCall)
      : undefined);

  const debateOrchestrator = new CyberDebateOrchestrator({
    llmCaller,
    ...(resolvedCloudLlmCaller
      ? { cloudLlmCaller: resolvedCloudLlmCaller }
      : {}),
    hostTotalMemoryBytes: options.hostTotalMemoryBytes ?? os.totalmem(),
    logger: options.logger.child({ role: "local-arena" }),
  });
  const blindBattle = new BlindBattleManager({
    llmCaller,
    ledgerPath: path.join(arenaDir, "blind-battles.json"),
    logger: options.logger.child({ role: "local-arena" }),
  });
  const selfRefine = new SelfRefineRunner({
    llmCaller,
    queuePath: path.join(arenaDir, "self-refine-proposals.json"),
    logger: options.logger.child({ role: "local-arena" }),
  });

  const hostMemoryProbe = createHostMemoryProbe();
  const hostTelemetryProbe = createHostTelemetryProbe({
    memoryProbe: hostMemoryProbe,
    totalMemoryBytes: () => options.hostTotalMemoryBytes ?? os.totalmem(),
    getActiveInferenceSlots: () => activeLocalInferenceSlots,
  });
  const idleGateMonitor = new IdleGateMonitor({
    telemetryProvider:
      options.telemetryProvider ?? (() => hostTelemetryProbe.readSnapshot()),
    logger: options.logger.child({ role: "lora-forge" }),
  });
  const adapterRegistry = new LoraAdapterRegistry({
    registryPath: path.join(forgeDir, "adapters-registry.json"),
    allowedRootDir: forgeDir,
    logger: options.logger.child({ role: "lora-forge" }),
  });
  const shutdownController = new AbortController();
  const onParentAbort = (): void => {
    if (!shutdownController.signal.aborted) {
      shutdownController.abort(
        options.signal?.reason ?? new Error("Local AI Lab is shutting down"),
      );
    }
  };
  if (options.signal) {
    if (options.signal.aborted) {
      onParentAbort();
    } else {
      options.signal.addEventListener("abort", onParentAbort, { once: true });
    }
  }

  const trainer = new LoraTrainer({
    idleGateMonitor,
    adapterRegistry,
    processRunner: options.processRunner ?? createNodeProcessRunner(),
    logger: options.logger.child({ role: "lora-forge" }),
  });
  const sandbox = new BaseVsLoraSandbox({
    adapterRegistry,
    modelCaller: async (req, signal) => {
      const started = performance.now();
      let modelId = req.modelId;
      if (req.adapterWeightsPath) {
        const safeAdapterPath = await assertSafeLocalForgePath(
          req.adapterWeightsPath,
          "adapterWeightsPath",
          forgeDir,
        );
        modelId = `${req.modelId}::${path.basename(safeAdapterPath)}`;
      }
      const response = await llmCaller(
        {
          modelId,
          messages: [{ role: "user", content: req.prompt }],
          maxTokens: req.maxTokens,
        },
        signal,
      );
      return {
        content: response.content,
        latencyMs: Math.max(1, Math.round(performance.now() - started)),
      };
    },
    logger: options.logger.child({ role: "lora-forge" }),
  });

  const hybridRouter = createHybridTaskRouter({
    logger: options.logger.child({ role: "hybrid-router" }),
  });
  const savingsLedger = createSavingsLedger({
    stateFilePath: path.join(routerDir, "savings-ledger.json"),
    logger: options.logger.child({ role: "hybrid-router" }),
  });
  await savingsLedger.load();
  const runtimeBridge = createHybridRouterRuntimeBridge({
    router: hybridRouter,
    ledger: savingsLedger,
    logger: options.logger.child({ role: "hybrid-router" }),
    onAvailabilityChange: (snapshot) => {
      debateOrchestrator.setActiveLocalModelBytes(
        snapshot.activeLocalModelBytes,
      );
    },
  });

  const hasExplicitOmlxEnv = Boolean(
    env.LINGER_OMLX_DESCRIPTOR_FILE?.trim() ||
    env.MEMORY_LOCAL_OMLX_DESCRIPTOR_FILE?.trim() ||
    env.OMLX_RUNTIME_DESCRIPTOR_FILE?.trim() ||
    env.LINGER_COMPUTER_STATE_DIR?.trim() ||
    env.OMLX_BASE_URL?.trim() ||
    env.LINGER_LOCAL_INFERENCE_URL?.trim() ||
    env.LOCAL_AI_LAB_LLM_URL?.trim(),
  );
  const shouldSyncOmlx =
    options.omlxAvailabilitySync ??
    (options.loopbackLlmUrl === undefined || hasExplicitOmlxEnv);
  const omlxSync = shouldSyncOmlx
    ? startOmlxAvailabilitySync({
        runtimeBridge,
        ...(options.loopbackLlmUrl
          ? { loopbackLlmUrl: options.loopbackLlmUrl }
          : {}),
        environment: env,
        ...(options.omlxAvailabilityPollIntervalMs !== undefined
          ? { pollIntervalMs: options.omlxAvailabilityPollIntervalMs }
          : {}),
        ...(options.omlxFetchImpl ? { fetchImpl: options.omlxFetchImpl } : {}),
        logger: options.logger.child({ role: "hybrid-router" }),
        signal: shutdownController.signal,
      })
    : undefined;

  const arenaApp = createLocalArenaApp(
    {
      debateOrchestrator,
      blindBattle,
      selfRefine,
      loadSelfRefineDocuments: () =>
        loadLocalWikiDocumentsForSelfRefine(memoryContextRoot),
      applySelfRefineRewrite: (params) =>
        applyLocalWikiSelfRefineRewrite(memoryContextRoot, params),
      shutdownSignal: shutdownController.signal,
    },
    LOCAL_ARENA_PREFIX,
  );
  const forgeApp = createLoraForgeApp(
    {
      idleGateMonitor,
      adapterRegistry,
      trainer,
      sandbox,
      forgeRootDir: forgeDir,
      environment: env,
      ...(options.homeDir ? { homeDir: options.homeDir } : {}),
      shutdownSignal: shutdownController.signal,
      loadPersonalSources: async () => {
        const [battlePairs, wikiExcerpts, pocketNotes, myRulesCorrections] =
          await Promise.all([
            blindBattle.exportPreferencePairs(),
            loadLocalWikiExcerptsForLoraForge(memoryContextRoot),
            loadLocalPocketNotesForLoraForge(memoryContextRoot),
            loadLocalMyRulesCorrectionsForLoraForge(memoryContextRoot),
          ]);
        return {
          battlePairs,
          wikiExcerpts,
          pocketNotes,
          myRulesCorrections,
        };
      },
    },
    LORA_FORGE_PREFIX,
  );
  const routerApp = createHybridRouterApp(
    { router: hybridRouter, ledger: savingsLedger, runtimeBridge },
    HYBRID_ROUTER_PREFIX,
  );

  const authorize = (request: Request): Response | undefined => {
    if (
      !credential ||
      !hasBearerToken(
        request.headers.get("authorization") ?? undefined,
        credential,
      )
    ) {
      return unauthenticatedResponse();
    }
    return undefined;
  };

  const inFlightRequests = new Set<Promise<Response>>();

  const dispatch = (request: Request): Response | Promise<Response> => {
    const denied = authorize(request);
    if (denied) return denied;
    const pathname = new URL(request.url).pathname;
    if (
      pathname === LOCAL_ARENA_PREFIX ||
      pathname.startsWith(`${LOCAL_ARENA_PREFIX}/`)
    ) {
      return arenaApp.fetch(request);
    }
    if (
      pathname === LORA_FORGE_PREFIX ||
      pathname.startsWith(`${LORA_FORGE_PREFIX}/`)
    ) {
      return forgeApp.fetch(request);
    }
    if (
      pathname === HYBRID_ROUTER_PREFIX ||
      pathname.startsWith(`${HYBRID_ROUTER_PREFIX}/`)
    ) {
      return routerApp.fetch(request);
    }
    return new Response(null, { status: 404 });
  };

  const unmount = options.http.mount({
    prefixes: [LOCAL_ARENA_PREFIX, LORA_FORGE_PREFIX, HYBRID_ROUTER_PREFIX],
    fetch: (request) => {
      const responsePromise = Promise.resolve().then(() => dispatch(request));
      inFlightRequests.add(responsePromise);
      void responsePromise.finally(() => {
        inFlightRequests.delete(responsePromise);
      });
      return responsePromise;
    },
  });

  const stopTimeoutMs = Math.max(
    0,
    Math.trunc(options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS),
  );
  let stopPromise: Promise<void> | undefined;

  return {
    runtimeBridge,
    getActiveAdapter: (baseModelId: string) =>
      adapterRegistry.getActiveAdapter(baseModelId),
    syncOmlxAvailability: () =>
      omlxSync
        ? omlxSync.syncNow()
        : Promise.resolve(runtimeBridge.getAvailability()),
    stop() {
      if (stopPromise) return stopPromise;
      stopPromise = (async () => {
        options.signal?.removeEventListener("abort", onParentAbort);
        unmount();
        if (!shutdownController.signal.aborted) {
          shutdownController.abort(new Error("Local AI Lab is shutting down"));
        }
        const drain = Promise.allSettled([
          omlxSync ? omlxSync.stop() : Promise.resolve(),
          trainer.stop(stopTimeoutMs),
          runtimeBridge.flush(),
          ...[...inFlightRequests],
        ]).then(() => undefined);
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            drain,
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, stopTimeoutMs);
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      })();
      return stopPromise;
    },
  };
}
