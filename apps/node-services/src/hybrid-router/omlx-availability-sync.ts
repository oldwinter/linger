import { isRecord } from "@linger/service-kit";
import { createJsonLogger, type JsonLogger } from "@linger/service-kit/node";

import {
  ArenaOmlxDescriptorCache,
  normalizeOmlxWireModelId,
  resolveLoopbackOmlxTarget,
} from "../local-arena/omlx-runtime.js";
import {
  assertLoopbackUrl,
  DEFAULT_LOCAL_OMLX_CHAT_COMPLETIONS_URL,
  normalizeLoopbackChatCompletionsUrl,
  OMLX_CACHE_STORE_HEADER,
} from "../local-arena/types.js";
import {
  isHealthyTopLevelApiStatus,
  isReadyModelStatus,
  raceWithAbortSignal,
  readBoundedStreamBytes,
} from "./hardening-lingerx.js";
import type {
  HybridRouterRuntimeBridge,
  LocalRuntimeAvailabilitySnapshot,
} from "./runtime-bridge.js";
import {
  hasAsciiControlChars,
  isDangerousKey,
  sanitizeRouterErrorMessage,
} from "./types.js";

export const DEFAULT_OMLX_AVAILABILITY_POLL_INTERVAL_MS = 15_000;
const DEFAULT_OMLX_PROBE_TIMEOUT_MS = 2_500;
const MAX_OMLX_STATUS_RESPONSE_BYTES = 256 * 1024;
const MAX_SYNC_MODEL_ID_LENGTH = 128;
const MAX_REPORTED_MODEL_BYTES = 2 * 1024 ** 4;
const NON_CHAT_MODEL_ID_RE =
  /(?:embed|embedding|rerank|bge-|whisper|sensevoice|kokoro|tts|asr|transcrib)/iu;

export interface ProbedOmlxAvailability {
  readonly localModelAvailable: boolean;
  readonly activeLocalModelId: string | null;
  readonly activeLocalModelBytes: number;
}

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

interface DecodedStatusModel {
  readonly id: string;
  readonly loaded: boolean;
  readonly isChatCandidate: boolean;
  readonly memoryBytes: number;
  readonly diskSizeBytes: number;
}

function clampFiniteInt(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function toSafeModelBytes(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.min(MAX_REPORTED_MODEL_BYTES, Math.floor(value));
}

function sanitizeModelId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_SYNC_MODEL_ID_LENGTH ||
    hasAsciiControlChars(trimmed) ||
    isDangerousKey(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

function isChatModelCandidate(
  modelId: string,
  modelType?: string,
  engineType?: string,
  configModelType?: string,
): boolean {
  for (const rawKind of [modelType, engineType, configModelType]) {
    const kind = rawKind?.trim().toLowerCase() ?? "";
    if (!kind) continue;
    if (
      kind === "embedding" ||
      kind === "embeddings" ||
      kind === "embed" ||
      kind === "reranker" ||
      kind === "rerank" ||
      kind === "cross_encoder" ||
      kind === "cross-encoder" ||
      kind === "audio" ||
      kind === "asr" ||
      kind === "stt" ||
      kind === "tts" ||
      kind === "speech" ||
      kind === "transcription" ||
      kind === "audio_sts" ||
      kind === "speech_to_speech"
    ) {
      return false;
    }
    if (
      kind === "llm" ||
      kind === "text" ||
      kind === "chat" ||
      kind === "causal_lm" ||
      kind === "mlx-lm" ||
      kind === "mlx_lm" ||
      kind === "vlm" ||
      kind === "vision" ||
      kind === "multimodal" ||
      kind === "mlx-vlm" ||
      kind === "mlx_vlm"
    ) {
      return true;
    }
  }
  return !NON_CHAT_MODEL_ID_RE.test(modelId);
}

function normalizeLoopbackRootUrl(endpointUrl: URL): string {
  const copy = new URL(endpointUrl.toString());
  const trimmedPath = copy.pathname.replace(/\/+$/u, "");
  if (trimmedPath.endsWith("/v1/chat/completions")) {
    copy.pathname = trimmedPath.slice(0, -"/v1/chat/completions".length) || "/";
  } else if (trimmedPath.endsWith("/chat/completions")) {
    copy.pathname = trimmedPath.slice(0, -"/chat/completions".length) || "/";
  } else if (trimmedPath.endsWith("/v1")) {
    copy.pathname = trimmedPath.slice(0, -"/v1".length) || "/";
  }
  copy.search = "";
  copy.hash = "";
  return copy.toString().replace(/\/+$/u, "");
}

function decodeCatalogEntry(
  raw: unknown,
  defaultLoaded: boolean,
): DecodedStatusModel | null {
  if (!isRecord(raw)) return null;
  const id = sanitizeModelId(raw.id) ?? sanitizeModelId(raw.name);
  if (!id) return null;

  const modelType =
    typeof raw.model_type === "string"
      ? raw.model_type
      : typeof raw.type === "string"
        ? raw.type
        : undefined;
  const engineType =
    typeof raw.engine_type === "string" ? raw.engine_type : undefined;
  const configModelType =
    typeof raw.config_model_type === "string"
      ? raw.config_model_type
      : isRecord(raw.config) && typeof raw.config.model_type === "string"
        ? raw.config.model_type
        : undefined;

  const statusLower = (
    typeof raw.status === "string"
      ? raw.status
      : typeof raw.state === "string"
        ? raw.state
        : ""
  )
    .trim()
    .toLowerCase();

  let loaded = defaultLoaded;
  if (statusLower.length > 0 && !isReadyModelStatus(statusLower)) {
    loaded = false;
  } else if (typeof raw.loaded === "boolean") {
    loaded = raw.loaded;
  } else if (typeof raw.is_loaded === "boolean") {
    loaded = raw.is_loaded;
  } else if (statusLower.length > 0) {
    loaded = true;
  }

  const memoryBytes =
    toSafeModelBytes(raw.memory_bytes) ||
    toSafeModelBytes(raw.actual_size) ||
    toSafeModelBytes(raw.resident_estimated_size) ||
    toSafeModelBytes(raw.estimated_size);
  const diskSizeBytes =
    toSafeModelBytes(raw.disk_size) ||
    toSafeModelBytes(raw.file_size) ||
    toSafeModelBytes(raw.size_bytes);

  return {
    id,
    loaded,
    isChatCandidate: isChatModelCandidate(
      id,
      modelType,
      engineType,
      configModelType,
    ),
    memoryBytes,
    diskSizeBytes,
  };
}

function extractTopLevelMemoryBytes(doc: Record<string, unknown>): number {
  let bytes = 0;
  for (const key of ["model_memory_used", "memory_used", "used_bytes"]) {
    bytes = Math.max(bytes, toSafeModelBytes(doc[key]));
  }
  if (isRecord(doc.memory_pressure)) {
    bytes = Math.max(
      bytes,
      toSafeModelBytes(doc.memory_pressure.current_bytes),
    );
  }
  if (isRecord(doc.active_models)) {
    bytes = Math.max(
      bytes,
      toSafeModelBytes(doc.active_models.model_memory_used),
    );
    if (isRecord(doc.active_models.memory_pressure)) {
      bytes = Math.max(
        bytes,
        toSafeModelBytes(doc.active_models.memory_pressure.current_bytes),
      );
    }
  }
  return bytes;
}

function selectPreferredLoadedModel(
  models: readonly DecodedStatusModel[],
  descriptorChatModel?: string,
): DecodedStatusModel | null {
  const loadedChat = models.filter((m) => m.loaded && m.isChatCandidate);
  if (loadedChat.length === 0) {
    return null;
  }
  if (descriptorChatModel) {
    const trimmed = descriptorChatModel.trim();
    const wire = normalizeOmlxWireModelId(trimmed);
    const exactMatch = loadedChat.find((m) => m.id === trimmed);
    if (exactMatch) return exactMatch;
    if (wire) {
      const wireMatch = loadedChat.find(
        (m) => normalizeOmlxWireModelId(m.id) === wire,
      );
      if (wireMatch) return wireMatch;
    }
  }
  return loadedChat[0] ?? null;
}

function decodeModelsStatusPayload(payload: unknown): {
  readonly ok: boolean;
  readonly models: readonly DecodedStatusModel[];
  readonly poolUsedBytes: number;
} {
  let list: unknown[] | undefined;
  let poolUsedBytes = 0;
  if (Array.isArray(payload)) {
    list = payload;
  } else if (isRecord(payload)) {
    if (Array.isArray(payload.models)) {
      list = payload.models;
    } else if (Array.isArray(payload.data)) {
      list = payload.data;
    }
    poolUsedBytes = extractTopLevelMemoryBytes(payload);
  }
  if (!list) {
    return { ok: false, models: [], poolUsedBytes: 0 };
  }
  const models: DecodedStatusModel[] = [];
  for (const item of list) {
    const decoded = decodeCatalogEntry(item, false);
    if (decoded) models.push(decoded);
  }
  return { ok: true, models, poolUsedBytes };
}

function decodeApiStatusPayload(payload: unknown): {
  readonly ok: boolean;
  readonly serverUnhealthy: boolean;
  readonly loadedModels: readonly DecodedStatusModel[];
  readonly loadedCountHint?: number;
  readonly poolUsedBytes: number;
} {
  if (!isRecord(payload)) {
    return {
      ok: false,
      serverUnhealthy: false,
      loadedModels: [],
      poolUsedBytes: 0,
    };
  }
  const poolUsedBytes = extractTopLevelMemoryBytes(payload);
  const topStatus =
    typeof payload.status === "string"
      ? payload.status.trim().toLowerCase()
      : "";
  if (topStatus.length > 0 && !isHealthyTopLevelApiStatus(topStatus)) {
    return {
      ok: true,
      serverUnhealthy: true,
      loadedModels: [],
      poolUsedBytes,
    };
  }
  const loadedModels: DecodedStatusModel[] = [];

  const appendModelsList = (rawList: unknown, defaultLoaded: boolean): void => {
    if (!Array.isArray(rawList)) return;
    for (const item of rawList) {
      if (typeof item === "string") {
        if (!defaultLoaded) continue;
        const id = sanitizeModelId(item);
        if (id) {
          loadedModels.push({
            id,
            loaded: true,
            isChatCandidate: isChatModelCandidate(id),
            memoryBytes: 0,
            diskSizeBytes: 0,
          });
        }
        continue;
      }
      const decoded = decodeCatalogEntry(item, defaultLoaded);
      if (decoded && decoded.loaded) loadedModels.push(decoded);
    }
  };

  if (Array.isArray(payload.loaded_models)) {
    appendModelsList(payload.loaded_models, true);
  }
  if (Array.isArray(payload.models)) {
    appendModelsList(payload.models, false);
  }
  if (
    isRecord(payload.active_models) &&
    Array.isArray(payload.active_models.models)
  ) {
    appendModelsList(payload.active_models.models, true);
  }

  let loadedCountHint: number | undefined;
  for (const key of ["models_loaded", "loaded_model_count"]) {
    const val = payload[key];
    if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
      loadedCountHint = Math.trunc(val);
      break;
    }
  }

  const recognized =
    loadedModels.length > 0 ||
    loadedCountHint !== undefined ||
    poolUsedBytes > 0 ||
    typeof payload.status === "string" ||
    typeof payload.version === "string";

  return {
    ok: recognized,
    serverUnhealthy: false,
    loadedModels,
    ...(loadedCountHint !== undefined ? { loadedCountHint } : {}),
    poolUsedBytes,
  };
}

function decodeLegacyModelsList(payload: unknown): {
  readonly ok: boolean;
  readonly models: readonly DecodedStatusModel[];
} {
  if (!isRecord(payload) || !Array.isArray(payload.data)) {
    return { ok: false, models: [] };
  }
  const models: DecodedStatusModel[] = [];
  for (const item of payload.data) {
    const decoded = decodeCatalogEntry(item, true);
    if (decoded) models.push(decoded);
  }
  return { ok: true, models };
}

async function readBoundedResponseJson(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<unknown> {
  const declared = response.headers.get("content-length");
  if (declared !== null) {
    const parsedLen = Number(declared);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      return undefined;
    }
  }
  if (!response.body) {
    const text = await raceWithAbortSignal(response.text(), signal);
    if (Buffer.byteLength(text, "utf8") > maxBytes) return undefined;
    return JSON.parse(text) as unknown;
  }
  const merged = await readBoundedStreamBytes(response.body, maxBytes, {
    ...(signal ? { signal } : {}),
  });
  return JSON.parse(merged.toString("utf8")) as unknown;
}

async function fetchLoopbackStatusJson(options: {
  readonly url: string;
  readonly apiKey?: string;
  readonly fetchImpl: typeof fetch;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}): Promise<
  | { readonly outcome: "ok"; readonly payload: unknown }
  | { readonly outcome: "unsupported" }
  | { readonly outcome: "unreachable" }
> {
  let validated: URL;
  try {
    validated = assertLoopbackUrl(options.url);
  } catch {
    return { outcome: "unreachable" };
  }

  const headers: Record<string, string> = {
    accept: "application/json",
    [OMLX_CACHE_STORE_HEADER]: "off",
  };
  if (options.apiKey) {
    headers.authorization = `Bearer ${options.apiKey}`;
  }

  const timeoutSignal = AbortSignal.timeout(options.timeoutMs);
  const signal = options.signal
    ? AbortSignal.any([timeoutSignal, options.signal])
    : timeoutSignal;

  try {
    const response = await raceWithAbortSignal(
      options.fetchImpl(validated, {
        method: "GET",
        headers,
        redirect: "error",
        signal,
      }),
      signal,
    );
    if (
      response.type === "opaqueredirect" ||
      (response.status >= 300 && response.status < 400)
    ) {
      await response.body?.cancel().catch(() => undefined);
      return { outcome: "unreachable" };
    }
    if (
      response.status === 404 ||
      response.status === 405 ||
      response.status === 501
    ) {
      await response.body?.cancel().catch(() => undefined);
      return { outcome: "unsupported" };
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { outcome: "unreachable" };
    }
    const payload = await readBoundedResponseJson(
      response,
      MAX_OMLX_STATUS_RESPONSE_BYTES,
      signal,
    );
    if (payload === undefined) {
      return { outcome: "unreachable" };
    }
    return { outcome: "ok", payload };
  } catch {
    return { outcome: "unreachable" };
  }
}

/**
 * Probes a loopback oMLX server via `/v1/models/status`, `/api/status`, and
 * `/v1/models` to resolve the currently loaded served chat model ID and active
 * unified memory footprint. Degrades cleanly to `{ localModelAvailable: false,
 * activeLocalModelId: null, activeLocalModelBytes: 0 }` when offline,
 * unauthorized, or unloaded.
 */
export async function probeLoopbackOmlxAvailability(options: {
  readonly baseRootUrl: string;
  readonly apiKey?: string;
  readonly descriptorChatModel?: string;
  readonly fetchImpl?: typeof fetch;
  readonly probeTimeoutMs?: number;
  readonly shouldContinue?: () => boolean;
  readonly signal?: AbortSignal;
}): Promise<ProbedOmlxAvailability> {
  const offline: ProbedOmlxAvailability = {
    localModelAvailable: false,
    activeLocalModelId: null,
    activeLocalModelBytes: 0,
  };
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = clampFiniteInt(
    options.probeTimeoutMs,
    DEFAULT_OMLX_PROBE_TIMEOUT_MS,
    100,
    15_000,
  );
  const root = options.baseRootUrl.replace(/\/+$/u, "");

  // 1. Primary: /v1/models/status (oMLX loaded flag + per-model & pool memory bytes).
  const statusRes = await fetchLoopbackStatusJson({
    url: `${root}/v1/models/status`,
    apiKey: options.apiKey,
    fetchImpl,
    timeoutMs,
    signal: options.signal,
  });
  if (statusRes.outcome === "ok") {
    const decoded = decodeModelsStatusPayload(statusRes.payload);
    if (decoded.ok) {
      const selected = selectPreferredLoadedModel(
        decoded.models,
        options.descriptorChatModel,
      );
      const sumLoadedBytes = decoded.models
        .filter((m) => m.loaded)
        .reduce(
          (acc, m) => Math.min(MAX_REPORTED_MODEL_BYTES, acc + m.memoryBytes),
          0,
        );
      let activeBytes = Math.max(decoded.poolUsedBytes, sumLoadedBytes);
      if (selected && activeBytes === 0) {
        if (options.shouldContinue && !options.shouldContinue()) {
          return offline;
        }
        // Enrich memory usage from /api/status if /v1/models/status omitted byte counts.
        const apiStatusRes = await fetchLoopbackStatusJson({
          url: `${root}/api/status`,
          apiKey: options.apiKey,
          fetchImpl,
          timeoutMs,
          signal: options.signal,
        });
        if (apiStatusRes.outcome === "ok") {
          const apiDecoded = decodeApiStatusPayload(apiStatusRes.payload);
          if (
            apiDecoded.ok &&
            !apiDecoded.serverUnhealthy &&
            apiDecoded.poolUsedBytes > 0
          ) {
            activeBytes = apiDecoded.poolUsedBytes;
          }
        }
        if (activeBytes === 0 && selected.diskSizeBytes > 0) {
          activeBytes = selected.diskSizeBytes;
        }
      }
      if (!selected) {
        return {
          localModelAvailable: false,
          activeLocalModelId: null,
          activeLocalModelBytes: activeBytes,
        };
      }
      return {
        localModelAvailable: true,
        activeLocalModelId: selected.id,
        activeLocalModelBytes: activeBytes,
      };
    }
  } else if (statusRes.outcome === "unreachable") {
    return offline;
  }

  if (options.shouldContinue && !options.shouldContinue()) {
    return offline;
  }

  // 2. Secondary: /api/status (carries loaded models + memory_used / memory_pressure).
  let apiStatusMemoryBytes = 0;
  let apiStatusLoadedHint: number | undefined;
  const apiRes = await fetchLoopbackStatusJson({
    url: `${root}/api/status`,
    apiKey: options.apiKey,
    fetchImpl,
    timeoutMs,
    signal: options.signal,
  });
  if (apiRes.outcome === "ok") {
    const decoded = decodeApiStatusPayload(apiRes.payload);
    if (decoded.ok) {
      if (decoded.serverUnhealthy) {
        return offline;
      }
      apiStatusMemoryBytes = decoded.poolUsedBytes;
      apiStatusLoadedHint = decoded.loadedCountHint;
      if (apiStatusLoadedHint === 0) {
        return offline;
      }
      const selected = selectPreferredLoadedModel(
        decoded.loadedModels,
        options.descriptorChatModel,
      );
      if (selected) {
        const sumBytes = decoded.loadedModels.reduce(
          (acc, m) => Math.min(MAX_REPORTED_MODEL_BYTES, acc + m.memoryBytes),
          0,
        );
        return {
          localModelAvailable: true,
          activeLocalModelId: selected.id,
          activeLocalModelBytes: Math.max(apiStatusMemoryBytes, sumBytes),
        };
      }
    }
  } else if (apiRes.outcome === "unreachable") {
    return offline;
  }

  if (options.shouldContinue && !options.shouldContinue()) {
    return offline;
  }

  // 3. Legacy fallback: /v1/models (OpenAI-compatible model catalog).
  const legacyRes = await fetchLoopbackStatusJson({
    url: `${root}/v1/models`,
    apiKey: options.apiKey,
    fetchImpl,
    timeoutMs,
    signal: options.signal,
  });
  if (legacyRes.outcome !== "ok") {
    return offline;
  }
  const legacyDecoded = decodeLegacyModelsList(legacyRes.payload);
  if (!legacyDecoded.ok) {
    return offline;
  }
  const selected = selectPreferredLoadedModel(
    legacyDecoded.models,
    options.descriptorChatModel,
  );
  if (!selected) {
    return offline;
  }
  const modelBytes = Math.max(
    apiStatusMemoryBytes,
    selected.memoryBytes,
    selected.diskSizeBytes,
  );
  return {
    localModelAvailable: true,
    activeLocalModelId: selected.id,
    activeLocalModelBytes: modelBytes,
  };
}

function resolveSyncEndpointConfig(
  options: OmlxAvailabilitySyncOptions,
  env: NodeJS.ProcessEnv,
): {
  readonly configuredUrl: URL;
  readonly hasExplicitUrlOverride: boolean;
} {
  const explicitOption = options.loopbackLlmUrl?.trim();
  if (explicitOption) {
    return {
      configuredUrl: normalizeLoopbackChatCompletionsUrl(explicitOption),
      hasExplicitUrlOverride: options.hasExplicitUrlOverride ?? true,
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
        hasExplicitUrlOverride: options.hasExplicitUrlOverride ?? true,
      };
    } catch {
      // Ignore non-loopback env values and continue fallback chain.
    }
  }
  return {
    configuredUrl: normalizeLoopbackChatCompletionsUrl(
      DEFAULT_LOCAL_OMLX_CHAT_COMPLETIONS_URL,
    ),
    hasExplicitUrlOverride: options.hasExplicitUrlOverride ?? false,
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
        const target = readCurrentTarget(false);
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
