import { createJsonLogger, type JsonLogger } from "@linger/service-kit/node";

import {
  ArenaOmlxDescriptorCache,
  resolveLoopbackOmlxTarget,
} from "../local-arena/omlx-runtime.js";
import {
  assertLoopbackUrl,
  DEFAULT_LOCAL_OMLX_CHAT_COMPLETIONS_URL,
  normalizeLoopbackChatCompletionsUrl,
} from "../local-arena/types.js";
import {
  clampFiniteInt,
  DEFAULT_OMLX_PROBE_TIMEOUT_MS,
  MAX_REPORTED_MODEL_BYTES,
  normalizeLoopbackRootUrl,
  probeLoopbackOmlxAvailability,
  type ProbedOmlxAvailability,
} from "./omlx-status-probe.js";
import type {
  HybridRouterRuntimeBridge,
  LocalRuntimeAvailabilitySnapshot,
} from "./runtime-bridge.js";
import { sanitizeRouterErrorMessage } from "./types.js";

export { probeLoopbackOmlxAvailability, type ProbedOmlxAvailability };

export const DEFAULT_OMLX_AVAILABILITY_POLL_INTERVAL_MS = 15_000;
const MAX_TARGET_GENERATION_RETRIES = 2;

export interface OmlxAvailabilitySyncOptions {
  readonly runtimeBridge: HybridRouterRuntimeBridge;
  /** Optional configured loopback chat/base URL (defaults to oMLX `:8000`). */
  readonly loopbackLlmUrl?: string;
  /** Explicit URL provenance override (`"managed"` follows `omlx-runtime.json`; `"explicit"` pins the configured URL). */
  readonly urlSource?: "managed" | "explicit";
  /** Marks `loopbackLlmUrl` as an explicit user-selected endpoint even when it targets default port `:8000`. */
  readonly hasExplicitUrlOverride?: boolean;
  /** Optional explicit path to `omlx-runtime.json`. */
  readonly descriptorFile?: string;
  /** Optional environment override for descriptor and API key resolution. */
  readonly environment?: NodeJS.ProcessEnv;
  /** Periodic poll interval in ms (default 15,000 ms). */
  readonly pollIntervalMs?: number;
  /** Per-HTTP probe timeout in ms (default 2,500 ms). */
  readonly probeTimeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly nowMs?: () => number;
  readonly logger?: JsonLogger;
  /** Optional parent shutdown signal to auto-stop polling cleanly. */
  readonly signal?: AbortSignal;
}

export interface OmlxAvailabilitySyncHandle {
  /** Executes a single availability probe and syncs `runtimeBridge` immediately. */
  syncNow(): Promise<LocalRuntimeAvailabilitySnapshot>;
  /** Stops periodic polling and aborts any in-flight probe. */
  stop(): Promise<void>;
}

function resolveSyncEndpointConfig(
  options: OmlxAvailabilitySyncOptions,
  env: NodeJS.ProcessEnv,
): {
  readonly configuredUrl: URL;
  readonly hasExplicitUrlOverride: boolean;
} {
  const explicitFromSource =
    options.urlSource !== undefined
      ? options.urlSource === "explicit"
      : undefined;
  const explicitOption = options.loopbackLlmUrl?.trim();
  if (explicitOption) {
    return {
      configuredUrl: normalizeLoopbackChatCompletionsUrl(explicitOption),
      hasExplicitUrlOverride:
        options.hasExplicitUrlOverride ?? explicitFromSource ?? true,
    };
  }
  for (const candidate of [
    env.LOCAL_AI_LAB_LLM_URL?.trim(),
    env.LINGER_LOCAL_INFERENCE_URL?.trim(),
    env.OMLX_BASE_URL?.trim(),
  ]) {
    if (!candidate) continue;
    try {
      return {
        configuredUrl: normalizeLoopbackChatCompletionsUrl(candidate),
        hasExplicitUrlOverride:
          options.hasExplicitUrlOverride ?? explicitFromSource ?? true,
      };
    } catch {
      // Ignore non-loopback env values and continue fallback chain.
    }
  }
  return {
    configuredUrl: normalizeLoopbackChatCompletionsUrl(
      DEFAULT_LOCAL_OMLX_CHAT_COMPLETIONS_URL,
    ),
    hasExplicitUrlOverride:
      options.hasExplicitUrlOverride ?? explicitFromSource ?? false,
  };
}

/**
 * Periodically synchronizes live loopback oMLX model residency and memory
 * footprint into `HybridRouterRuntimeBridge` (keeping Hybrid Router and the
 * 24 GB unified-memory `/jury` guard up to date without leaking keys).
 */
export function startOmlxAvailabilitySync(
  options: OmlxAvailabilitySyncOptions,
): OmlxAvailabilitySyncHandle {
  const env = options.environment ?? process.env;
  const pollIntervalMs = clampFiniteInt(
    options.pollIntervalMs,
    DEFAULT_OMLX_AVAILABILITY_POLL_INTERVAL_MS,
    50,
    300_000,
  );
  const probeTimeoutMs = clampFiniteInt(
    options.probeTimeoutMs,
    DEFAULT_OMLX_PROBE_TIMEOUT_MS,
    100,
    15_000,
  );
  const fetchImpl = options.fetchImpl ?? fetch;
  const nowMs = options.nowMs ?? (() => Date.now());
  const logger: JsonLogger =
    options.logger ??
    createJsonLogger({ service: "node-services" }).child({
      role: "hybrid-router",
      component: "omlx-availability-sync",
    });

  const { configuredUrl, hasExplicitUrlOverride } = resolveSyncEndpointConfig(
    options,
    env,
  );

  const descriptorCache = new ArenaOmlxDescriptorCache({
    assertLoopback: assertLoopbackUrl,
    nowMs,
    refreshIntervalMs: Math.min(5_000, pollIntervalMs),
  });

  const stopController = new AbortController();
  let stopped = false;
  let hasSyncedOnce = false;
  const initialAvailability = options.runtimeBridge.getAvailability();
  let retrievalBytes = initialAvailability.activeLocalModelBytes;
  let hasExternalRetrievalBytes = retrievalBytes > 0;
  let lastPublishedBytes: number | undefined;
  let isInternalBridgeWrite = false;
  let inFlight: Promise<LocalRuntimeAvailabilitySnapshot> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;

  const hadOwnUpdateMethod = Object.hasOwn(
    options.runtimeBridge,
    "updateAvailability",
  );
  const rawUpdateMethod = options.runtimeBridge.updateAvailability;
  const boundOriginalUpdate = rawUpdateMethod.bind(options.runtimeBridge);
  const wrappedUpdateAvailability: HybridRouterRuntimeBridge["updateAvailability"] =
    (patch) => {
      const snapshot = boundOriginalUpdate(patch);
      if (!isInternalBridgeWrite && patch.activeLocalModelBytes !== undefined) {
        retrievalBytes = snapshot.activeLocalModelBytes;
        hasExternalRetrievalBytes = true;
      }
      return snapshot;
    };
  let installedBridgeWrapper = false;
  try {
    options.runtimeBridge.updateAvailability = wrappedUpdateAvailability;
    installedBridgeWrapper = true;
  } catch {
    installedBridgeWrapper = false;
  }

  const restoreBridgeUpdateMethod = (): void => {
    if (!installedBridgeWrapper) return;
    installedBridgeWrapper = false;
    try {
      if (
        options.runtimeBridge.updateAvailability === wrappedUpdateAvailability
      ) {
        if (hadOwnUpdateMethod) {
          options.runtimeBridge.updateAvailability = rawUpdateMethod;
        } else {
          Reflect.deleteProperty(options.runtimeBridge, "updateAvailability");
        }
      }
    } catch {
      // Non-configurable bridge stubs leave their method intact.
    }
  };

  const publishInternalAvailability = (
    patch: Parameters<HybridRouterRuntimeBridge["updateAvailability"]>[0],
  ): LocalRuntimeAvailabilitySnapshot => {
    isInternalBridgeWrite = true;
    try {
      return boundOriginalUpdate(patch);
    } finally {
      isInternalBridgeWrite = false;
    }
  };

  const readCurrentTarget = (forceRevalidate: boolean) =>
    resolveLoopbackOmlxTarget({
      configuredUrl,
      defaultUrl: DEFAULT_LOCAL_OMLX_CHAT_COMPLETIONS_URL,
      urlSource: options.urlSource,
      hasExplicitUrlOverride,
      forceRevalidate,
      descriptorFile: options.descriptorFile,
      environment: env,
      cache: descriptorCache,
      assertLoopback: assertLoopbackUrl,
      normalizeChatUrl: normalizeLoopbackChatCompletionsUrl,
    });

  const publishNonChatSnapshot = (): LocalRuntimeAvailabilitySnapshot => {
    const current = options.runtimeBridge.getAvailability();
    if (!hasExternalRetrievalBytes && current.activeLocalModelBytes > 0) {
      retrievalBytes = current.activeLocalModelBytes;
      hasExternalRetrievalBytes = true;
    }
    const nextBytes = hasExternalRetrievalBytes
      ? retrievalBytes
      : current.activeLocalModelBytes;
    const changed =
      !hasSyncedOnce ||
      current.localModelAvailable !== false ||
      current.activeLocalModelId !== null ||
      current.activeLocalModelBytes !== nextBytes;
    hasSyncedOnce = true;
    if (!changed) {
      lastPublishedBytes = current.activeLocalModelBytes;
      return current;
    }
    // Retrieval fallback proxies hold their own resident weights; clear
    // chat availability without zeroing activeLocalModelBytes.
    const updated = publishInternalAvailability({
      localModelAvailable: false,
      activeLocalModelId: null,
      activeLocalModelBytes: nextBytes,
    });
    lastPublishedBytes = updated.activeLocalModelBytes;
    return updated;
  };

  const syncNow = (): Promise<LocalRuntimeAvailabilitySnapshot> => {
    if (stopped || stopController.signal.aborted) {
      return Promise.resolve(options.runtimeBridge.getAvailability());
    }
    if (inFlight) return inFlight;

    const run = (async (): Promise<LocalRuntimeAvailabilitySnapshot> => {
      try {
        for (
          let attempt = 0;
          attempt <= MAX_TARGET_GENERATION_RETRIES;
          attempt += 1
        ) {
          const target = readCurrentTarget(attempt > 0);
          const beforeProbe = options.runtimeBridge.getAvailability();
          if (target.descriptorState.kind === "non_chat_provider") {
            if (
              !installedBridgeWrapper &&
              (lastPublishedBytes === undefined
                ? beforeProbe.activeLocalModelBytes > 0
                : beforeProbe.activeLocalModelBytes !== lastPublishedBytes)
            ) {
              retrievalBytes = beforeProbe.activeLocalModelBytes;
              hasExternalRetrievalBytes = true;
            }
          } else {
            retrievalBytes = 0;
            hasExternalRetrievalBytes = false;
          }
          if (target.nonChatDescriptorProvider) {
            if (stopped || stopController.signal.aborted) {
              return options.runtimeBridge.getAvailability();
            }
            return publishNonChatSnapshot();
          }

          const baseRootUrl = normalizeLoopbackRootUrl(target.endpointUrl);
          const probed = await probeLoopbackOmlxAvailability({
            baseRootUrl,
            apiKey: target.apiKey,
            descriptorChatModel: target.chatModel,
            fetchImpl,
            probeTimeoutMs,
            shouldContinue: () => {
              const live = readCurrentTarget(true);
              return (
                !live.nonChatDescriptorProvider &&
                live.descriptorGeneration === target.descriptorGeneration
              );
            },
            signal: stopController.signal,
          });

          if (stopped || stopController.signal.aborted) {
            return options.runtimeBridge.getAvailability();
          }

          const postProbeTarget = readCurrentTarget(true);
          if (postProbeTarget.nonChatDescriptorProvider) {
            return publishNonChatSnapshot();
          }
          if (
            postProbeTarget.descriptorGeneration !== target.descriptorGeneration
          ) {
            continue;
          }

          const current = options.runtimeBridge.getAvailability();
          if (
            !installedBridgeWrapper &&
            postProbeTarget.descriptorState.kind === "non_chat_provider" &&
            current.activeLocalModelBytes !== beforeProbe.activeLocalModelBytes
          ) {
            retrievalBytes = current.activeLocalModelBytes;
            hasExternalRetrievalBytes = true;
          }
          const preservedRetrievalBytes = hasExternalRetrievalBytes
            ? retrievalBytes
            : 0;
          const effectiveBytes =
            postProbeTarget.descriptorState.kind === "non_chat_provider"
              ? Math.min(
                  MAX_REPORTED_MODEL_BYTES,
                  probed.activeLocalModelBytes + preservedRetrievalBytes,
                )
              : probed.activeLocalModelBytes;
          const changed =
            !hasSyncedOnce ||
            current.localModelAvailable !== probed.localModelAvailable ||
            current.activeLocalModelId !== probed.activeLocalModelId ||
            current.activeLocalModelBytes !== effectiveBytes;
          hasSyncedOnce = true;

          if (!changed) {
            lastPublishedBytes = current.activeLocalModelBytes;
            return current;
          }
          const updated = publishInternalAvailability({
            localModelAvailable: probed.localModelAvailable,
            activeLocalModelId: probed.activeLocalModelId,
            activeLocalModelBytes: effectiveBytes,
          });
          lastPublishedBytes = updated.activeLocalModelBytes;
          return updated;
        }
        return options.runtimeBridge.getAvailability();
      } catch (error) {
        logger.log("warn", "hybrid_router.omlx_availability_sync_failed", {
          error: sanitizeRouterErrorMessage(error),
        });
        return options.runtimeBridge.getAvailability();
      }
    })();

    const tracked = run.finally(() => {
      if (inFlight === tracked) {
        inFlight = undefined;
      }
    });
    inFlight = tracked;
    return tracked;
  };

  const stop = async (): Promise<void> => {
    if (stopped) {
      await inFlight?.catch(() => undefined);
      restoreBridgeUpdateMethod();
      return;
    }
    stopped = true;
    options.signal?.removeEventListener("abort", onParentAbort);
    if (timer) {
      clearInterval(timer);
      timer = undefined;
    }
    if (!stopController.signal.aborted) {
      stopController.abort(new Error("oMLX availability sync stopped"));
    }
    await inFlight?.catch(() => undefined);
    restoreBridgeUpdateMethod();
  };

  const onParentAbort = (): void => {
    void stop();
  };

  if (options.signal) {
    if (options.signal.aborted) {
      stopped = true;
      stopController.abort(
        options.signal.reason ?? new Error("oMLX availability sync stopped"),
      );
      return { syncNow, stop };
    }
    options.signal.addEventListener("abort", onParentAbort, { once: true });
  }

  // Kick off initial probe immediately (non-blocking) and schedule periodic syncs.
  void syncNow();
  timer = setInterval(() => {
    void syncNow();
  }, pollIntervalMs);
  timer.unref?.();

  return { syncNow, stop };
}
