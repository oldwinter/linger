import { lstatSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { isIP } from "node:net";
import path from "node:path";

const MODELS_DISCOVERY_TIMEOUT_MS = 2_000;
const MODELS_CACHE_TTL_MS = 30_000;
const MAX_MODELS_RESPONSE_BYTES = 256 * 1024;
const MAX_OMLX_DESCRIPTOR_BYTES = 64 * 1024;
const MAX_OMLX_API_KEY_FILE_BYTES = 4 * 1024;
const DESCRIPTOR_CACHE_TTL_MS = 5_000;
const DEFAULT_OMLX_CHAT_URL = "http://127.0.0.1:8000/v1/chat/completions";
const NON_CHAT_MODEL_RE =
  /(?:embed|embedding|rerank|bge-|whisper|sensevoice|kokoro|tts|asr|transcrib)/iu;

export const AUTO_LOCAL_MODEL_ID = "auto";

export interface LoopbackOmlxDescriptor {
  readonly version: 1;
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly chatModel?: string;
  readonly decisionModel?: string;
}

export interface ResolvedLoopbackOmlxRuntime {
  readonly endpointUrl: URL;
  readonly apiKey?: string;
  readonly chatModel?: string;
  readonly decisionModel?: string;
}

interface CachedModelsEntry {
  readonly models: readonly string[];
  readonly expiresAtMs: number;
}

interface CachedDescriptorEntry {
  readonly checkedAtMs: number;
  readonly mtimeMs: number;
  readonly size: number;
  readonly apiKeyFile?: string;
  readonly apiKeyFileMtimeMs: number;
  readonly apiKeyFileSize: number;
  readonly descriptor?: LoopbackOmlxDescriptor;
}

const discoveredModelsCache = new Map<string, CachedModelsEntry>();
const descriptorCache = new Map<string, CachedDescriptorEntry>();

/** Clears the in-process loopback model discovery and descriptor caches (for tests). */
export function resetLoopbackModelDiscoveryCache(): void {
  discoveredModelsCache.clear();
  descriptorCache.clear();
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function normalizeOptionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || hasControlChars(trimmed)) return undefined;
  return trimmed;
}

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  const unbracketed =
    lower.startsWith("[") && lower.endsWith("]") ? lower.slice(1, -1) : lower;
  if (unbracketed === "localhost" || unbracketed === "::1") return true;
  if (isIP(unbracketed) === 4) {
    return unbracketed.startsWith("127.");
  }
  return false;
}

function parseLoopbackUrl(raw: string): URL | undefined {
  if (!raw || raw.includes("\\") || hasControlChars(raw)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return undefined;
  }
  if (parsed.username !== "" || parsed.password !== "") return undefined;
  if (parsed.search !== "" || parsed.hash !== "") return undefined;
  if (!isLoopbackHostname(parsed.hostname)) return undefined;
  return parsed;
}

function effectivePort(url: URL): string {
  if (url.port) return url.port;
  return url.protocol === "https:" ? "443" : "80";
}

function sameLoopbackOrigin(left: URL, right: URL): boolean {
  if (left.protocol !== right.protocol) return false;
  if (effectivePort(left) !== effectivePort(right)) return false;
  const norm = (host: string): string => {
    const lower = host.toLowerCase();
    return lower.startsWith("[") && lower.endsWith("]")
      ? lower.slice(1, -1)
      : lower;
  };
  const lh = norm(left.hostname);
  const rh = norm(right.hostname);
  if (lh === rh) return true;
  const isV4 = (h: string): boolean => h === "127.0.0.1" || h === "localhost";
  return isV4(lh) && isV4(rh);
}

function normalizeChatCompletionsUrl(baseUrl: URL): URL {
  const normalized = new URL(baseUrl.toString());
  const trimmedPath = normalized.pathname.replace(/\/+$/u, "");
  if (trimmedPath.endsWith("/chat/completions")) {
    normalized.pathname = trimmedPath;
  } else if (trimmedPath.endsWith("/v1")) {
    normalized.pathname = `${trimmedPath}/chat/completions`;
  } else {
    normalized.pathname = `${trimmedPath}/v1/chat/completions`;
  }
  normalized.search = "";
  normalized.hash = "";
  return normalized;
}

function readPrivateApiKeyFile(filePath: string): {
  readonly key?: string;
  readonly mtimeMs: number;
  readonly size: number;
} {
  const trimmed = filePath.trim();
  if (!trimmed || hasControlChars(trimmed)) {
    return { mtimeMs: -1, size: -1 };
  }
  try {
    const stat = lstatSync(trimmed);
    if (
      stat.isSymbolicLink() ||
      !stat.isFile() ||
      stat.size <= 0 ||
      stat.size > MAX_OMLX_API_KEY_FILE_BYTES
    ) {
      return { mtimeMs: -1, size: -1 };
    }
    const key = normalizeOptionalString(readFileSync(trimmed, "utf8"));
    return { key, mtimeMs: stat.mtimeMs, size: stat.size };
  } catch {
    return { mtimeMs: -1, size: -1 };
  }
}

function resolveElectronUserDataDir(): string | undefined {
  if (!process.versions.electron) return undefined;
  try {
    const req = createRequire(import.meta.url);
    const electron = req("electron") as {
      readonly app?: { getPath?(name: string): string };
    };
    const userData = electron?.app?.getPath?.("userData")?.trim();
    return userData || undefined;
  } catch {
    return undefined;
  }
}

function resolveDescriptorPath(options: {
  readonly descriptorFile?: string;
  readonly env?: NodeJS.ProcessEnv;
}): string | undefined {
  const explicit = options.descriptorFile?.trim();
  if (explicit && !hasControlChars(explicit)) return explicit;
  const env = options.env ?? process.env;
  for (const key of [
    "LINGER_OMLX_DESCRIPTOR_FILE",
    "MEMORY_LOCAL_OMLX_DESCRIPTOR_FILE",
    "OMLX_RUNTIME_DESCRIPTOR_FILE",
  ] as const) {
    const candidate = env[key]?.trim();
    if (candidate && !hasControlChars(candidate)) return candidate;
  }
  const stateDir = env.LINGER_COMPUTER_STATE_DIR?.trim();
  if (stateDir && !hasControlChars(stateDir)) {
    return path.join(
      path.resolve(stateDir),
      "local-models",
      "omlx-runtime.json",
    );
  }
  const userData = resolveElectronUserDataDir();
  if (userData) {
    return path.join(
      userData,
      "computer",
      "state",
      "local-models",
      "omlx-runtime.json",
    );
  }
  return undefined;
}

function resolveEnvApiKey(env: NodeJS.ProcessEnv): string | undefined {
  for (const key of ["LINGER_OMLX_API_KEY", "OMLX_API_KEY"] as const) {
    const candidate = normalizeOptionalString(env[key]);
    if (candidate) return candidate;
  }
  for (const key of [
    "LINGER_OMLX_API_KEY_FILE",
    "OMLX_API_KEY_FILE",
  ] as const) {
    const filePath = env[key]?.trim();
    if (filePath) {
      const read = readPrivateApiKeyFile(filePath);
      if (read.key) return read.key;
    }
  }
  return undefined;
}

/**
 * Reads and validates the daemon-managed `omlx-runtime.json` v1 descriptor
 * with cooldown-gated `mtime` caching. Returns `undefined` when absent,
 * symlinked, oversized, or pointing to a non-loopback host.
 */
export function readLoopbackOmlxDescriptor(
  descriptorPath: string,
  nowMs: number = Date.now(),
): LoopbackOmlxDescriptor | undefined {
  const trimmed = descriptorPath.trim();
  if (!trimmed || hasControlChars(trimmed)) return undefined;

  const existing = descriptorCache.get(trimmed);
  if (existing && nowMs - existing.checkedAtMs < DESCRIPTOR_CACHE_TTL_MS) {
    return existing.descriptor;
  }

  let stat;
  try {
    stat = lstatSync(trimmed);
  } catch {
    descriptorCache.set(trimmed, {
      checkedAtMs: nowMs,
      mtimeMs: -1,
      size: -1,
      apiKeyFileMtimeMs: -1,
      apiKeyFileSize: -1,
    });
    return undefined;
  }
  if (
    stat.isSymbolicLink() ||
    !stat.isFile() ||
    stat.size <= 0 ||
    stat.size > MAX_OMLX_DESCRIPTOR_BYTES
  ) {
    descriptorCache.set(trimmed, {
      checkedAtMs: nowMs,
      mtimeMs: -1,
      size: -1,
      apiKeyFileMtimeMs: -1,
      apiKeyFileSize: -1,
    });
    return undefined;
  }

  if (
    existing &&
    existing.descriptor &&
    existing.mtimeMs === stat.mtimeMs &&
    existing.size === stat.size
  ) {
    if (!existing.apiKeyFile) {
      descriptorCache.set(trimmed, { ...existing, checkedAtMs: nowMs });
      return existing.descriptor;
    }
    try {
      const keyStat = lstatSync(existing.apiKeyFile);
      if (
        !keyStat.isSymbolicLink() &&
        keyStat.isFile() &&
        keyStat.mtimeMs === existing.apiKeyFileMtimeMs &&
        keyStat.size === existing.apiKeyFileSize
      ) {
        descriptorCache.set(trimmed, { ...existing, checkedAtMs: nowMs });
        return existing.descriptor;
      }
    } catch {
      // Re-read below.
    }
  }

  try {
    const raw = readFileSync(trimmed, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      (parsed as Record<string, unknown>).version !== 1
    ) {
      descriptorCache.set(trimmed, {
        checkedAtMs: nowMs,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        apiKeyFileMtimeMs: -1,
        apiKeyFileSize: -1,
      });
      return undefined;
    }
    const record = parsed as Record<string, unknown>;
    const rawBaseUrl = normalizeOptionalString(record.base_url);
    const validatedBase = rawBaseUrl ? parseLoopbackUrl(rawBaseUrl) : undefined;
    if (!validatedBase) {
      descriptorCache.set(trimmed, {
        checkedAtMs: nowMs,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        apiKeyFileMtimeMs: -1,
        apiKeyFileSize: -1,
      });
      return undefined;
    }
    let apiKey = normalizeOptionalString(record.api_key);
    const apiKeyFile = normalizeOptionalString(record.api_key_file);
    let apiKeyFileMtimeMs = -1;
    let apiKeyFileSize = -1;
    if (!apiKey && apiKeyFile) {
      const read = readPrivateApiKeyFile(apiKeyFile);
      apiKey = read.key;
      apiKeyFileMtimeMs = read.mtimeMs;
      apiKeyFileSize = read.size;
    }
    const chatModel = normalizeOptionalString(record.chat_model);
    const decisionModel = normalizeOptionalString(record.decision_model);
    const descriptor: LoopbackOmlxDescriptor = {
      version: 1,
      baseUrl: validatedBase.toString().replace(/\/+$/u, ""),
      ...(apiKey ? { apiKey } : {}),
      ...(chatModel ? { chatModel } : {}),
      ...(decisionModel ? { decisionModel } : {}),
    };
    descriptorCache.set(trimmed, {
      checkedAtMs: nowMs,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      apiKeyFile,
      apiKeyFileMtimeMs,
      apiKeyFileSize,
      descriptor,
    });
    return descriptor;
  } catch {
    descriptorCache.set(trimmed, {
      checkedAtMs: nowMs,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      apiKeyFileMtimeMs: -1,
      apiKeyFileSize: -1,
    });
    return undefined;
  }
}

/**
 * Resolves the effective loopback oMLX endpoint URL, bearer API key, and active
 * served model hints from explicit options, environment overrides, or the
 * daemon-managed `omlx-runtime.json` descriptor. Descriptor keys are only
 * attached when the target endpoint shares the descriptor's loopback origin.
 */
export function resolveLoopbackOmlxRuntime(options: {
  readonly endpointUrl: URL;
  readonly apiKey?: string;
  readonly descriptorFile?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: () => number;
}): ResolvedLoopbackOmlxRuntime {
  const env = options.env ?? process.env;
  const nowMs = (options.now ?? Date.now)();
  const descriptorPath = resolveDescriptorPath({
    descriptorFile: options.descriptorFile,
    env,
  });
  const descriptor = descriptorPath
    ? readLoopbackOmlxDescriptor(descriptorPath, nowMs)
    : undefined;

  let endpointUrl = options.endpointUrl;
  let descriptorOriginUrl: URL | undefined;
  if (descriptor?.baseUrl) {
    descriptorOriginUrl = parseLoopbackUrl(descriptor.baseUrl);
    if (
      descriptorOriginUrl &&
      options.endpointUrl.toString() === DEFAULT_OMLX_CHAT_URL
    ) {
      endpointUrl = normalizeChatCompletionsUrl(descriptorOriginUrl);
    }
  }

  const originMatches =
    descriptorOriginUrl !== undefined &&
    sameLoopbackOrigin(endpointUrl, descriptorOriginUrl);

  const explicitKey = normalizeOptionalString(options.apiKey);
  const envKey = resolveEnvApiKey(env);
  const apiKey =
    explicitKey ?? envKey ?? (originMatches ? descriptor?.apiKey : undefined);

  return {
    endpointUrl,
    ...(apiKey ? { apiKey } : {}),
    ...(originMatches && descriptor?.chatModel
      ? { chatModel: descriptor.chatModel }
      : {}),
    ...(originMatches && descriptor?.decisionModel
      ? { decisionModel: descriptor.decisionModel }
      : {}),
  };
}

/**
 * Mirrors local-daemon `normalizeOMLXWireModelID` so wire IDs (`/` -> `--`)
 * can be matched back to the `servedID` advertised by oMLX.
 */
export function normalizeOmlxWireModelId(servedId: string): string {
  const trimmed = servedId.trim();
  if (!trimmed) return "";
  return trimmed
    .replaceAll("/", "--")
    .replaceAll(/[^A-Za-z0-9._:-]+/gu, "-")
    .replace(/^[._:-]+/u, "")
    .slice(0, 160);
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

function extractModelIds(payload: unknown): string[] {
  if (typeof payload !== "object" || payload === null || !("data" in payload)) {
    return [];
  }
  const { data } = payload;
  if (!Array.isArray(data)) return [];
  const ids: string[] = [];
  for (const item of data) {
    if (typeof item === "object" && item !== null && "id" in item) {
      const candidate: unknown = item.id;
      if (typeof candidate === "string") {
        const id = candidate.trim();
        if (id && !hasControlChars(id)) ids.push(id);
      }
    }
  }
  return ids;
}

function selectPreferredChatModel(models: readonly string[]): string | null {
  for (const id of models) {
    if (!NON_CHAT_MODEL_RE.test(id)) return id;
  }
  return models[0] ?? null;
}

async function fetchLoopbackModels(options: {
  readonly endpointUrl: URL;
  readonly apiKey?: string;
  readonly fetchFn: typeof fetch;
  readonly signal?: AbortSignal;
  readonly nowMs: number;
}): Promise<readonly string[]> {
  const modelsUrl = buildModelsListUrl(options.endpointUrl);
  const cached = discoveredModelsCache.get(modelsUrl);
  if (cached && cached.expiresAtMs > options.nowMs) {
    return cached.models;
  }

  const timeoutSignal = AbortSignal.timeout(MODELS_DISCOVERY_TIMEOUT_MS);
  const signal = options.signal
    ? AbortSignal.any([timeoutSignal, options.signal])
    : timeoutSignal;

  const headers: Record<string, string> = {
    accept: "application/json",
    "X-oMLX-Cache-Store": "off",
  };
  if (options.apiKey) {
    headers.authorization = `Bearer ${options.apiKey}`;
  }

  try {
    const response = await options.fetchFn(modelsUrl, {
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
    const parsed: unknown = JSON.parse(text);
    const models = extractModelIds(parsed);
    if (models.length > 0) {
      discoveredModelsCache.set(modelsUrl, {
        models,
        expiresAtMs: options.nowMs + MODELS_CACHE_TTL_MS,
      });
    }
    return models;
  } catch {
    return [];
  }
}

/**
 * Resolves `"auto"` (or empty) model IDs against the managed `omlx-runtime.json`
 * hint or the authenticated loopback `/v1/models` endpoint, and aligns oMLX
 * wire IDs (`--`) to their exact `servedID`. Plain explicit model IDs without
 * wire encoding are returned unchanged without network I/O.
 */
export async function resolveLoopbackModelId(options: {
  readonly endpointUrl: URL;
  readonly configuredModelId: string;
  readonly fetchFn: typeof fetch;
  readonly apiKey?: string;
  readonly descriptorModelId?: string;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
}): Promise<string> {
  const configured = stripPiProviderPrefix(options.configuredModelId);
  const isAuto =
    !configured || configured.toLowerCase() === AUTO_LOCAL_MODEL_ID;
  const descriptorHint = normalizeOptionalString(options.descriptorModelId);

  if (descriptorHint) {
    if (isAuto) {
      return descriptorHint;
    }
    if (
      configured === descriptorHint ||
      normalizeOmlxWireModelId(descriptorHint) === configured
    ) {
      return descriptorHint;
    }
  }

  const looksLikeWireId = configured.includes("--");
  if (!isAuto && !looksLikeWireId) {
    return configured;
  }

  const nowMs = (options.now ?? Date.now)();
  const models = await fetchLoopbackModels({
    endpointUrl: options.endpointUrl,
    apiKey: options.apiKey,
    fetchFn: options.fetchFn,
    signal: options.signal,
    nowMs,
  });
  if (models.length === 0) {
    return isAuto ? AUTO_LOCAL_MODEL_ID : configured;
  }
  if (isAuto) {
    return selectPreferredChatModel(models) ?? AUTO_LOCAL_MODEL_ID;
  }
  for (const served of models) {
    if (served === configured) return served;
  }
  for (const served of models) {
    if (normalizeOmlxWireModelId(served) === configured) {
      return served;
    }
  }
  return configured;
}
