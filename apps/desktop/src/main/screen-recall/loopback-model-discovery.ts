const MODELS_DISCOVERY_TIMEOUT_MS = 2_000;
const MODELS_CACHE_TTL_MS = 30_000;
const MAX_MODELS_RESPONSE_BYTES = 256 * 1024;

export const AUTO_LOCAL_MODEL_ID = "auto";

interface CachedModelEntry {
  readonly modelId: string;
  readonly expiresAtMs: number;
}

const discoveredModelCache = new Map<string, CachedModelEntry>();

/** Clears the in-process loopback model discovery cache (for tests). */
export function resetLoopbackModelDiscoveryCache(): void {
  discoveredModelCache.clear();
}

function buildModelsListUrl(chatCompletionsUrl: URL): string {
  const url = new URL(chatCompletionsUrl.toString());
  const normalizedPath = url.pathname.replace(/\/+$/u, "");
  if (normalizedPath.endsWith("/chat/completions")) {
    url.pathname = `${normalizedPath.slice(0, -"/chat/completions".length)}/models`;
  } else if (normalizedPath.endsWith("/v1")) {
    url.pathname = `${normalizedPath}/models`;
  } else {
    url.pathname = "/v1/models";
  }
  url.search = "";
  url.hash = "";
  return url.toString();
}

function extractFirstModelId(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null || !("data" in payload)) {
    return null;
  }
  const { data } = payload;
  if (!Array.isArray(data)) return null;
  for (const item of data) {
    if (typeof item === "object" && item !== null && "id" in item) {
      const candidate: unknown = item.id;
      if (typeof candidate === "string") {
        const id = candidate.trim();
        if (id) return id;
      }
    }
  }
  return null;
}

/**
 * Resolves `"auto"` (or empty) model IDs against the loopback OpenAI-compatible
 * `/v1/models` endpoint (e.g. oMLX on `127.0.0.1:8000`) so background features
 * reuse whichever model is currently loaded instead of hardcoding Ollama tags.
 * Explicit user-configured model IDs are returned unchanged without network I/O.
 */
export async function resolveLoopbackModelId(options: {
  readonly endpointUrl: URL;
  readonly configuredModelId: string;
  readonly fetchFn: typeof fetch;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
}): Promise<string> {
  const configured = options.configuredModelId.trim();
  if (configured && configured.toLowerCase() !== AUTO_LOCAL_MODEL_ID) {
    return configured;
  }

  const nowMs = (options.now ?? Date.now)();
  const modelsUrl = buildModelsListUrl(options.endpointUrl);
  const cached = discoveredModelCache.get(modelsUrl);
  if (cached && cached.expiresAtMs > nowMs) {
    return cached.modelId;
  }

  const timeoutSignal = AbortSignal.timeout(MODELS_DISCOVERY_TIMEOUT_MS);
  const signal = options.signal
    ? AbortSignal.any([timeoutSignal, options.signal])
    : timeoutSignal;

  try {
    const response = await options.fetchFn(modelsUrl, {
      method: "GET",
      headers: { accept: "application/json" },
      redirect: "error",
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel?.().catch(() => undefined);
      return AUTO_LOCAL_MODEL_ID;
    }
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > MAX_MODELS_RESPONSE_BYTES) {
      return AUTO_LOCAL_MODEL_ID;
    }
    const parsed: unknown = JSON.parse(text);
    const modelId = extractFirstModelId(parsed);
    if (modelId) {
      discoveredModelCache.set(modelsUrl, {
        modelId,
        expiresAtMs: nowMs + MODELS_CACHE_TTL_MS,
      });
      return modelId;
    }
  } catch {
    // Best-effort discovery; caller still handles HTTP/unavailable fallback cleanly.
  }
  return AUTO_LOCAL_MODEL_ID;
}
