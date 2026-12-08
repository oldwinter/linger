import { randomBytes } from "node:crypto";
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
  type HybridRouterRuntimeBridge,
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
  BaseVsLoraSandbox,
  createHostMemoryProbe,
  createHostTelemetryProbe,
  createLoraForgeApp,
  createNodeProcessRunner,
  IdleGateMonitor,
  LoraAdapterRegistry,
  LoraTrainer,
  type LocalProcessRunner,
  type TelemetryProvider,
} from "./lora-forge/index.js";
import {
  loadLocalWikiDocumentsForSelfRefine,
  loadLocalWikiExcerptsForLoraForge,
} from "./local-ai-lab-sources.js";
import { contextHostRoot, mirrorHome } from "./paths.js";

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
  /** Bounded wait for active LoRA jobs and requests to drain on stop(). */
  readonly stopTimeoutMs?: number;
}

export interface LocalAiLabHandle {
  readonly runtimeBridge: HybridRouterRuntimeBridge;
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

  const debateOrchestrator = new CyberDebateOrchestrator({
    llmCaller,
    ...(options.cloudLlmCaller
      ? { cloudLlmCaller: options.cloudLlmCaller }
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
      const response = await llmCaller(
        {
          modelId: req.adapterWeightsPath
            ? `${req.modelId}::${path.basename(req.adapterWeightsPath)}`
            : req.modelId,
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

  const arenaApp = createLocalArenaApp(
    {
      debateOrchestrator,
      blindBattle,
      selfRefine,
      loadSelfRefineDocuments: () =>
        loadLocalWikiDocumentsForSelfRefine(memoryContextRoot),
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
      shutdownSignal: shutdownController.signal,
      loadPersonalSources: async () => {
        const [pairs, wikiExcerpts] = await Promise.all([
          blindBattle.exportPreferencePairs(),
          loadLocalWikiExcerptsForLoraForge(memoryContextRoot),
        ]);
        return { battlePairs: pairs, wikiExcerpts };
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
    stop() {
      if (stopPromise) return stopPromise;
      stopPromise = (async () => {
        options.signal?.removeEventListener("abort", onParentAbort);
        unmount();
        if (!shutdownController.signal.aborted) {
          shutdownController.abort(new Error("Local AI Lab is shutting down"));
        }
        const drain = Promise.allSettled([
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
