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
  isNodeAirgapBlockingOutbound,
  onNodeAirgapChange,
} from "./airgap-runtime.js";
import type {
  ModelQueueControls,
  MemoryCompanionHealth,
  ModelQueueHealth,
} from "./companion-health.js";
import {
  createHybridRouterApp,
  createHybridRouterRuntimeBridge,
  createSavingsLedger,
  startOmlxAvailabilitySync,
  type HybridRouterRuntimeBridge,
  type LocalRuntimeAvailabilitySnapshot,
} from "./hybrid-router/index.js";
import {
  createLocalArenaApp,
  createLoopbackLlmCaller,
  CyberDebateOrchestrator,
  DEFAULT_LOCAL_OMLX_CHAT_COMPLETIONS_URL,
  normalizeLoopbackChatCompletionsUrl,
  type LocalLlmCaller,
} from "./local-arena/index.js";
import { mirrorHome } from "./paths.js";
import type { ModelCall } from "./runtime-model-call.js";

export const LOCAL_ARENA_PREFIX = "/internal/v1/local-arena";
export const HYBRID_ROUTER_PREFIX = "/internal/v1/hybrid-router";

const DEFAULT_STOP_TIMEOUT_MS = 10_000;

function resolveLocalAiLabLlmEndpoint(options: {
  readonly loopbackLlmUrl?: string;
  readonly environment?: NodeJS.ProcessEnv;
}): {
  readonly endpointUrl: string;
  readonly urlSource: "managed" | "explicit";
} {
  const env = options.environment ?? process.env;
  const explicitRawUrl =
    options.loopbackLlmUrl?.trim() ||
    env.LOCAL_AI_LAB_LLM_URL?.trim() ||
    env.LINGER_LOCAL_INFERENCE_URL?.trim() ||
    env.OMLX_BASE_URL?.trim();
  if (explicitRawUrl) {
    return {
      endpointUrl:
        normalizeLoopbackChatCompletionsUrl(explicitRawUrl).toString(),
      urlSource: "explicit",
    };
  }
  return {
    endpointUrl: normalizeLoopbackChatCompletionsUrl(
      DEFAULT_LOCAL_OMLX_CHAT_COMPLETIONS_URL,
    ).toString(),
    urlSource: "managed",
  };
}

/**
 * Resolves the loopback-only local oMLX chat-completions endpoint using the
 * unified precedence: explicit option -> `LOCAL_AI_LAB_LLM_URL` ->
 * `LINGER_LOCAL_INFERENCE_URL` -> `OMLX_BASE_URL` -> default oMLX `:8000`.
 */
export function resolveLocalAiLabLlmUrl(options: {
  readonly loopbackLlmUrl?: string;
  readonly environment?: NodeJS.ProcessEnv;
}): string {
  return resolveLocalAiLabLlmEndpoint(options).endpointUrl;
}

export interface MountLocalAiLabOptions {
  readonly http: HttpHost;
  readonly logger: JsonLogger;
  readonly environment?: NodeJS.ProcessEnv;
  readonly storageRoot?: string;
  readonly loopbackLlmUrl?: string;
  /** Optional parent shutdown signal (e.g. ProcessControl.signal). */
  readonly signal?: AbortSignal;
  /** Optional host physical unified memory override in bytes (defaults to `os.totalmem()`). */
  readonly hostTotalMemoryBytes?: number;
  /** Optional cloud LLM caller for hybrid `/jury` debates. */
  readonly cloudLlmCaller?: LocalLlmCaller;
  /** Optional lazy Agent Runtime model call seam backing hybrid `/jury` cloud jurors. */
  readonly modelCall?: () => ModelCall | undefined;
  /** Optional lazy Memory companion health seam (retrieval + decision clients). */
  readonly memoryCompanionHealth?: () => MemoryCompanionHealth | undefined;
  /** Optional lazy Agent Runner Gateway ModelQueue health seam. */
  readonly modelQueueHealth?: (
    computerId?: string,
  ) => ModelQueueHealth | undefined;
  readonly modelQueueControls?: ModelQueueControls;
  /** Optional override controlling periodic loopback oMLX availability syncing. */
  readonly omlxAvailabilitySync?: boolean;
  /** Optional explicit path to atomic daemon availability-event signal file (defaults to sibling of omlx-runtime.json). */
  readonly availabilityEventFile?: string | null;
  /** Optional periodic poll interval in ms for oMLX availability syncing (default 15s). */
  readonly omlxAvailabilityPollIntervalMs?: number;
  /** Optional custom fetch implementation for oMLX availability sync probes. */
  readonly omlxFetchImpl?: typeof fetch;
  /** Bounded wait for in-flight requests and flushes to drain on stop(). */
  readonly stopTimeoutMs?: number;
}

export interface LocalAiLabHandle {
  readonly runtimeBridge: HybridRouterRuntimeBridge;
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
    const resolvedModel = result.model?.trim();
    return {
      content: result.output,
      modelId: resolvedModel || request.modelId,
      latencyMs: Math.max(0, Math.round(performance.now() - started)),
    };
  };
}

/**
 * Mounts `/internal/v1/local-arena` and `/internal/v1/hybrid-router` on Node
 * Services' shared `HttpHost`, guarded by the `node-services-internal` bearer
 * credential.
 */
export async function mountLocalAiLabRoutes(
  options: MountLocalAiLabOptions,
): Promise<LocalAiLabHandle> {
  const env = options.environment ?? process.env;
  const credential = serviceCredential("node-services-internal", env);
  const rootDir =
    options.storageRoot ?? path.join(mirrorHome(env), "local-ai-lab");
  const routerDir = path.join(rootDir, "hybrid-router");

  const resolvedLlmEndpoint = resolveLocalAiLabLlmEndpoint({
    loopbackLlmUrl: options.loopbackLlmUrl,
    environment: env,
  });

  const llmCaller = createLoopbackLlmCaller({
    baseUrl: resolvedLlmEndpoint.endpointUrl,
    urlSource: resolvedLlmEndpoint.urlSource,
    ...(options.loopbackLlmUrl
      ? { loopbackLlmUrl: options.loopbackLlmUrl }
      : {}),
    ...(options.omlxFetchImpl ? { fetchImpl: options.omlxFetchImpl } : {}),
    environment: env,
  });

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

  const savingsLedger = createSavingsLedger({
    stateFilePath: path.join(routerDir, "savings-ledger.json"),
    logger: options.logger.child({ role: "hybrid-router" }),
  });
  await savingsLedger.load();
  const runtimeBridge = createHybridRouterRuntimeBridge({
    ledger: savingsLedger,
    airGapped: isNodeAirgapBlockingOutbound(),
    logger: options.logger.child({ role: "hybrid-router" }),
    onAvailabilityChange: (snapshot) => {
      debateOrchestrator.setActiveLocalModelBytes(
        snapshot.activeLocalModelBytes,
      );
    },
  });
  const unsubscribeAirgap = onNodeAirgapChange((blocked) => {
    runtimeBridge.updateAvailability({ airGapped: blocked });
  });

  const hasExplicitOmlxEnv = Boolean(
    env.LINGER_OMLX_DESCRIPTOR_FILE?.trim() ||
    env.MEMORY_LOCAL_OMLX_DESCRIPTOR_FILE?.trim() ||
    env.OMLX_RUNTIME_DESCRIPTOR_FILE?.trim() ||
    env.LINGER_COMPUTER_STATE_DIR?.trim() ||
    env.LOCALMODELS_STATE_DIR?.trim() ||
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
        loopbackLlmUrl: resolvedLlmEndpoint.endpointUrl,
        urlSource: resolvedLlmEndpoint.urlSource,
        environment: env,
        ...(options.availabilityEventFile !== undefined
          ? { availabilityEventFile: options.availabilityEventFile }
          : {}),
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
      shutdownSignal: shutdownController.signal,
    },
    LOCAL_ARENA_PREFIX,
  );
  const routerApp = createHybridRouterApp(
    {
      ledger: savingsLedger,
      runtimeBridge,
      ...(credential ? { availabilityEventToken: credential } : {}),
      ...(options.memoryCompanionHealth
        ? { getMemoryCompanionHealth: options.memoryCompanionHealth }
        : {}),
      ...(options.modelQueueHealth
        ? { getModelQueueHealth: options.modelQueueHealth }
        : {}),
      ...(options.modelQueueControls
        ? { modelQueueControls: options.modelQueueControls }
        : {}),
    },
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
      pathname === HYBRID_ROUTER_PREFIX ||
      pathname.startsWith(`${HYBRID_ROUTER_PREFIX}/`)
    ) {
      return routerApp.fetch(request);
    }
    return new Response(null, { status: 404 });
  };

  const unmount = options.http.mount({
    prefixes: [LOCAL_ARENA_PREFIX, HYBRID_ROUTER_PREFIX],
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
    syncOmlxAvailability: () =>
      omlxSync
        ? omlxSync.syncNow()
        : Promise.resolve(runtimeBridge.getAvailability()),
    stop() {
      if (stopPromise) return stopPromise;
      stopPromise = (async () => {
        unsubscribeAirgap();
        options.signal?.removeEventListener("abort", onParentAbort);
        unmount();
        if (!shutdownController.signal.aborted) {
          shutdownController.abort(new Error("Local AI Lab is shutting down"));
        }
        const drain = Promise.allSettled([
          omlxSync ? omlxSync.stop() : Promise.resolve(),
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
