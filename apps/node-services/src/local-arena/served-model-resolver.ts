import { isRecord } from "@linger/service-kit";

const MODELS_DISCOVERY_TIMEOUT_MS = 3_000;
const MODELS_CACHE_TTL_MS = 30_000;
const MAX_MODELS_RESPONSE_BYTES = 256 * 1024;
const NON_CHAT_MODEL_RE =
  /(?:embed|embedding|rerank|reranker|bge-|paddleocr|pp-?ocr|got-?ocr|whisper|sensevoice|funasr|paraformer|cosyvoice|kokoro|sherpa|parakeet|chattts|melotts|transcrib|markitdown|(?:^|[^a-z0-9])(?:ocr|asr|stt|tts)(?:v?\d|[0-9._:/-]|$))/iu;

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Mirrors local-daemon `normalizeOMLXWireModelID` so callers receiving a wire
 * ID (`/` replaced with `--`) can deterministically match it back to the
 * `servedID` advertised by oMLX `/v1/models` or `omlx-runtime.json`.
 */
export function normalizeOmlxWireModelId(servedId: string): string {
  const trimmed = servedId.trim();
  if (!trimmed) return "";
  const replaced = trimmed.replaceAll("/", "--");
  const sanitized = replaced
    .replaceAll(/[^A-Za-z0-9._:-]+/gu, "-")
    .replace(/^[._:-]+/u, "")
    .slice(0, 160);
  return sanitized;
}

export function buildLoopbackModelsListUrl(chatCompletionsUrl: URL): URL {
  const url = new URL(chatCompletionsUrl.toString());
  const trimmedPath = url.pathname.replace(/\/+$/u, "");
  if (trimmedPath.endsWith("/chat/completions")) {
    url.pathname = `${trimmedPath.slice(0, -"/chat/completions".length)}/models`;
  } else if (trimmedPath.endsWith("/v1")) {
    url.pathname = `${trimmedPath}/models`;
  } else {
    url.pathname = "/v1/models";
  }
  url.search = "";
  url.hash = "";
  return url;
}

/**
 * Selects the first chat-capable model ID from `/v1/models`, returning
 * `undefined` when every served model matches `NON_CHAT_MODEL_RE`.
 */
export function selectPreferredChatModel(
  models: readonly string[],
): string | undefined {
  for (const id of models) {
    const trimmed = id.trim();
    if (trimmed && !NON_CHAT_MODEL_RE.test(trimmed)) {
      return trimmed;
    }
  }
  return undefined;
}

function extractModelIdsFromList(payload: unknown): string[] {
  if (!isRecord(payload) || !Array.isArray(payload.data)) return [];
  const ids: string[] = [];
  for (const item of payload.data) {
    if (!isRecord(item) || typeof item.id !== "string") continue;
    const trimmed = item.id.trim();
    if (trimmed && !hasControlChars(trimmed)) {
      ids.push(trimmed);
    }
  }
  return ids;
}

function stripPiProviderPrefix(rawModelId: string): string {
  const trimmed = rawModelId.trim();
  const slashIndex = trimmed.indexOf("/");
  if (slashIndex <= 0) return trimmed;
  const prefix = trimmed.slice(0, slashIndex).toLowerCase();
  if (prefix.startsWith("omlx-") || prefix.startsWith("localmodels-lib-")) {
    const rest = trimmed.slice(slashIndex + 1).trim();
    if (rest) return rest;
  }
  return trimmed;
}

/**
 * Resolves a wire model ID or auto sentinel to the exact `servedID` expected
 * by oMLX `/v1/chat/completions`, caching `/v1/models` responses per origin.
 */
export class LoopbackServedModelResolver {
  readonly #nowMs: () => number;
  readonly #cache = new Map<
    string,
    {
      readonly models: readonly string[];
      readonly expiresAtMs: number;
      readonly generation: number;
    }
  >();

  constructor(nowMs: () => number = () => Date.now()) {
    this.#nowMs = nowMs;
  }

  invalidate(endpointUrl: URL, descriptorGeneration?: number): void {
    const modelsUrl = buildLoopbackModelsListUrl(endpointUrl).toString();
    if (descriptorGeneration !== undefined) {
      this.#cache.delete(`${String(descriptorGeneration)}:${modelsUrl}`);
      return;
    }
    const suffix = `:${modelsUrl}`;
    for (const key of this.#cache.keys()) {
      if (key.endsWith(suffix)) {
        this.#cache.delete(key);
      }
    }
  }

  clear(): void {
    this.#cache.clear();
  }

  async resolveModelId(options: {
    readonly requestedModelId: string;
    readonly endpointUrl: URL;
    readonly apiKey?: string;
    readonly descriptorChatModel?: string;
    readonly descriptorGeneration?: number;
    readonly fetchImpl: typeof fetch;
    readonly cacheStoreHeader: string;
    readonly forceProbe?: boolean;
    readonly beforeProbe?: () => void;
    readonly isGenerationCurrent?: (generation: number) => boolean;
    readonly signal?: AbortSignal;
  }): Promise<string | undefined> {
    const raw = options.requestedModelId.trim();
    const adapterSep = raw.indexOf("::");
    const basePart = adapterSep > 0 ? raw.slice(0, adapterSep) : raw;
    const adapterSuffix = adapterSep > 0 ? raw.slice(adapterSep) : "";

    const resolvedBase = await this.#resolveBaseModelId({
      baseModelId: basePart,
      endpointUrl: options.endpointUrl,
      apiKey: options.apiKey,
      descriptorChatModel: options.descriptorChatModel,
      descriptorGeneration: options.descriptorGeneration ?? 0,
      fetchImpl: options.fetchImpl,
      cacheStoreHeader: options.cacheStoreHeader,
      forceProbe: options.forceProbe,
      beforeProbe: options.beforeProbe,
      isGenerationCurrent: options.isGenerationCurrent,
      signal: options.signal,
    });
    if (resolvedBase === undefined) {
      return undefined;
    }
    return `${resolvedBase}${adapterSuffix}`;
  }

  async #resolveBaseModelId(options: {
    readonly baseModelId: string;
    readonly endpointUrl: URL;
    readonly apiKey?: string;
    readonly descriptorChatModel?: string;
    readonly descriptorGeneration: number;
    readonly fetchImpl: typeof fetch;
    readonly cacheStoreHeader: string;
    readonly forceProbe?: boolean;
    readonly beforeProbe?: () => void;
    readonly isGenerationCurrent?: (generation: number) => boolean;
    readonly signal?: AbortSignal;
  }): Promise<string | undefined> {
    const candidate = stripPiProviderPrefix(options.baseModelId);
    const lower = candidate.toLowerCase();
    const isSentinel =
      candidate === "" ||
      lower === "auto" ||
      lower === "default" ||
      lower === "local-default";

    if (
      options.descriptorChatModel &&
      !options.forceProbe &&
      !NON_CHAT_MODEL_RE.test(options.descriptorChatModel)
    ) {
      if (isSentinel) {
        return options.descriptorChatModel;
      }
      if (
        candidate === options.descriptorChatModel ||
        normalizeOmlxWireModelId(options.descriptorChatModel) === candidate
      ) {
        return options.descriptorChatModel;
      }
    }

    const looksLikeWireId = candidate.includes("--");
    if (!isSentinel && !looksLikeWireId && !options.forceProbe) {
      return candidate;
    }

    const models = await this.#fetchModels({
      endpointUrl: options.endpointUrl,
      apiKey: options.apiKey,
      descriptorGeneration: options.descriptorGeneration,
      fetchImpl: options.fetchImpl,
      cacheStoreHeader: options.cacheStoreHeader,
      forceRefresh: options.forceProbe === true,
      beforeProbe: options.beforeProbe,
      isGenerationCurrent: options.isGenerationCurrent,
      signal: options.signal,
    });
    if (models.length === 0) {
      if (
        isSentinel &&
        options.descriptorChatModel &&
        NON_CHAT_MODEL_RE.test(options.descriptorChatModel)
      ) {
        return undefined;
      }
      return candidate;
    }
    if (isSentinel) {
      return selectPreferredChatModel(models);
    }
    for (const served of models) {
      if (served === candidate) return served;
    }
    for (const served of models) {
      if (normalizeOmlxWireModelId(served) === candidate) {
        return served;
      }
    }
    return candidate;
  }

  async #fetchModels(options: {
    readonly endpointUrl: URL;
    readonly apiKey?: string;
    readonly descriptorGeneration: number;
    readonly fetchImpl: typeof fetch;
    readonly cacheStoreHeader: string;
    readonly forceRefresh: boolean;
    readonly beforeProbe?: () => void;
    readonly isGenerationCurrent?: (generation: number) => boolean;
    readonly signal?: AbortSignal;
  }): Promise<readonly string[]> {
    const modelsUrl = buildLoopbackModelsListUrl(options.endpointUrl);
    const cacheKey = `${String(options.descriptorGeneration)}:${modelsUrl.toString()}`;
    const now = this.#nowMs();
    if (!options.forceRefresh) {
      const cached = this.#cache.get(cacheKey);
      if (
        cached &&
        cached.generation === options.descriptorGeneration &&
        cached.expiresAtMs > now
      ) {
        return cached.models;
      }
    }

    options.beforeProbe?.();

    const headers: Record<string, string> = {
      accept: "application/json",
      [options.cacheStoreHeader]: "off",
    };
    if (options.apiKey) {
      headers.authorization = `Bearer ${options.apiKey}`;
    }

    const timeoutSignal = AbortSignal.timeout(MODELS_DISCOVERY_TIMEOUT_MS);
    const signal = options.signal
      ? AbortSignal.any([timeoutSignal, options.signal])
      : timeoutSignal;

    try {
      const response = await options.fetchImpl(modelsUrl, {
        method: "GET",
        headers,
        redirect: "error",
        signal,
      });
      if (
        response.type === "opaqueredirect" ||
        (response.status >= 300 && response.status < 400) ||
        !response.ok
      ) {
        await response.body?.cancel?.().catch(() => undefined);
        return [];
      }
      const text = await response.text();
      if (Buffer.byteLength(text, "utf8") > MAX_MODELS_RESPONSE_BYTES) {
        return [];
      }
      const parsed = JSON.parse(text) as unknown;
      const models = extractModelIdsFromList(parsed);
      const stillCurrent = options.isGenerationCurrent
        ? options.isGenerationCurrent(options.descriptorGeneration)
        : true;
      if (!stillCurrent) {
        return [];
      }
      if (models.length > 0) {
        for (const [existingKey, existingEntry] of this.#cache.entries()) {
          if (existingEntry.generation < options.descriptorGeneration) {
            this.#cache.delete(existingKey);
          }
        }
        this.#cache.set(cacheKey, {
          models,
          expiresAtMs: now + MODELS_CACHE_TTL_MS,
          generation: options.descriptorGeneration,
        });
      }
      return models;
    } catch (error) {
      if (
        error instanceof Error &&
        error.name === "LocalChatRuntimeUnavailableError"
      ) {
        throw error;
      }
      return [];
    }
  }
}
