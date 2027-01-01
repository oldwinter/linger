import { isRecord } from "@linger/service-kit";

import { normalizeOmlxWireModelId } from "../local-arena/omlx-runtime.js";
import {
  assertLoopbackUrl,
  OMLX_CACHE_STORE_HEADER,
} from "../local-arena/types.js";
import {
  isHealthyTopLevelApiStatus,
  isReadyModelStatus,
  raceWithAbortSignal,
  readBoundedStreamBytes,
} from "./hardening-lingerx.js";
import { hasAsciiControlChars, isDangerousKey } from "./types.js";

export const DEFAULT_OMLX_PROBE_TIMEOUT_MS = 2_500;
export const MAX_REPORTED_MODEL_BYTES = 2 * 1024 ** 4;
const MAX_OMLX_STATUS_RESPONSE_BYTES = 256 * 1024;
const MAX_SYNC_MODEL_ID_LENGTH = 128;
const NON_CHAT_MODEL_ID_RE =
  /(?:embed|embedding|rerank|bge-|whisper|sensevoice|kokoro|tts|asr|transcrib)/iu;

export interface ProbedOmlxAvailability {
  readonly localModelAvailable: boolean;
  readonly activeLocalModelId: string | null;
  readonly activeLocalModelBytes: number;
  readonly memoryArbiterYielded?: boolean;
}

interface DecodedStatusModel {
  readonly id: string;
  readonly loaded: boolean;
  readonly isChatCandidate: boolean;
  readonly memoryBytes: number;
  readonly diskSizeBytes: number;
}

export function clampFiniteInt(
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

export function normalizeLoopbackRootUrl(endpointUrl: URL): string {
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

function extractReportedArbiterYielded(
  doc: Record<string, unknown>,
): boolean | undefined {
  if (typeof doc.memory_arbiter_yielded === "boolean") {
    return doc.memory_arbiter_yielded;
  }
  if (typeof doc.memoryArbiterYielded === "boolean") {
    return doc.memoryArbiterYielded;
  }
  return undefined;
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
  readonly memoryArbiterYielded?: boolean;
} {
  let list: unknown[] | undefined;
  let poolUsedBytes = 0;
  let memoryArbiterYielded: boolean | undefined;
  if (Array.isArray(payload)) {
    list = payload;
  } else if (isRecord(payload)) {
    if (Array.isArray(payload.models)) {
      list = payload.models;
    } else if (Array.isArray(payload.data)) {
      list = payload.data;
    }
    poolUsedBytes = extractTopLevelMemoryBytes(payload);
    memoryArbiterYielded = extractReportedArbiterYielded(payload);
  }
  if (!list) {
    return { ok: false, models: [], poolUsedBytes: 0 };
  }
  const models: DecodedStatusModel[] = [];
  for (const item of list) {
    const decoded = decodeCatalogEntry(item, false);
    if (decoded) models.push(decoded);
  }
  return {
    ok: true,
    models,
    poolUsedBytes,
    ...(memoryArbiterYielded !== undefined ? { memoryArbiterYielded } : {}),
  };
}

function decodeApiStatusPayload(payload: unknown): {
  readonly ok: boolean;
  readonly serverUnhealthy: boolean;
  readonly loadedModels: readonly DecodedStatusModel[];
  readonly loadedCountHint?: number;
  readonly poolUsedBytes: number;
  readonly memoryArbiterYielded?: boolean;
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
  const memoryArbiterYielded = extractReportedArbiterYielded(payload);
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
    ...(memoryArbiterYielded !== undefined ? { memoryArbiterYielded } : {}),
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
          ...(decoded.memoryArbiterYielded !== undefined
            ? { memoryArbiterYielded: decoded.memoryArbiterYielded }
            : {}),
        };
      }
      return {
        localModelAvailable: true,
        activeLocalModelId: selected.id,
        activeLocalModelBytes: activeBytes,
        ...(decoded.memoryArbiterYielded !== undefined
          ? { memoryArbiterYielded: decoded.memoryArbiterYielded }
          : {}),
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
        return {
          ...offline,
          ...(decoded.memoryArbiterYielded !== undefined
            ? { memoryArbiterYielded: decoded.memoryArbiterYielded }
            : {}),
        };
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
          ...(decoded.memoryArbiterYielded !== undefined
            ? { memoryArbiterYielded: decoded.memoryArbiterYielded }
            : {}),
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
