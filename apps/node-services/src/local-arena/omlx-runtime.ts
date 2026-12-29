import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";

import {
  classifyOmlxDescriptorProvider,
  isRecord,
  type OmlxDescriptorProviderClassification,
} from "@linger/service-kit";

export {
  classifyOmlxDescriptorProvider,
  type OmlxDescriptorProviderClassification,
};

const MAX_OMLX_DESCRIPTOR_BYTES = 64 * 1024;
const MAX_OMLX_API_KEY_FILE_BYTES = 4 * 1024;
const DEFAULT_OMLX_DESCRIPTOR_REFRESH_MS = 5_000;
const MODELS_DISCOVERY_TIMEOUT_MS = 3_000;
const MODELS_CACHE_TTL_MS = 30_000;
const MAX_MODELS_RESPONSE_BYTES = 256 * 1024;
const NON_CHAT_MODEL_RE =
  /(?:embed|embedding|rerank|bge-|whisper|sensevoice|kokoro|tts|asr|transcrib)/iu;

export interface LocalArenaOmlxDescriptor {
  readonly version: 1;
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly chatModel?: string;
  readonly decisionModel?: string;
}

export type LocalArenaOmlxDescriptorState =
  | {
      readonly kind: "omlx";
      readonly descriptor: LocalArenaOmlxDescriptor;
    }
  | {
      readonly kind: "non_chat_provider";
      readonly provider: string;
      readonly baseUrl?: string;
    }
  | {
      readonly kind: "absent";
    };

export interface ResolvedLoopbackOmlxTarget {
  readonly endpointUrl: URL;
  readonly apiKey?: string;
  readonly chatModel?: string;
  readonly decisionModel?: string;
  readonly nonChatDescriptorProvider?: string;
  readonly descriptorState: LocalArenaOmlxDescriptorState;
  readonly descriptorGeneration: number;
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
  if (trimmed.length === 0 || hasControlChars(trimmed)) return undefined;
  return trimmed;
}

function readPrivateKeyFile(filePath: string): {
  readonly key?: string;
  readonly dev: number;
  readonly ino: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  readonly size: number;
} {
  const trimmed = filePath.trim();
  if (!trimmed || hasControlChars(trimmed)) {
    return { dev: -1, ino: -1, mtimeMs: -1, ctimeMs: -1, size: -1 };
  }
  try {
    const stat = lstatSync(trimmed);
    if (
      stat.isSymbolicLink() ||
      !stat.isFile() ||
      stat.size <= 0 ||
      stat.size > MAX_OMLX_API_KEY_FILE_BYTES
    ) {
      return { dev: -1, ino: -1, mtimeMs: -1, ctimeMs: -1, size: -1 };
    }
    const raw = readFileSync(trimmed, "utf8").trim();
    if (!raw || hasControlChars(raw)) {
      return {
        dev: stat.dev,
        ino: stat.ino,
        mtimeMs: stat.mtimeMs,
        ctimeMs: stat.ctimeMs,
        size: stat.size,
      };
    }
    return {
      key: raw,
      dev: stat.dev,
      ino: stat.ino,
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      size: stat.size,
    };
  } catch {
    return { dev: -1, ino: -1, mtimeMs: -1, ctimeMs: -1, size: -1 };
  }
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

function normalizeLoopbackHost(hostname: string): string {
  const lower = hostname.toLowerCase();
  if (lower.startsWith("[") && lower.endsWith("]")) {
    return lower.slice(1, -1);
  }
  return lower;
}

function effectivePort(url: URL): string {
  if (url.port) return url.port;
  return url.protocol === "https:" ? "443" : "80";
}

/**
 * Reports whether two loopback URLs refer to the same origin (protocol, host,
 * and port), treating `127.0.0.1` and `localhost` as equivalent loopback hosts.
 */
export function sameLoopbackOrigin(left: URL, right: URL): boolean {
  if (left.protocol !== right.protocol) return false;
  if (effectivePort(left) !== effectivePort(right)) return false;
  const leftHost = normalizeLoopbackHost(left.hostname);
  const rightHost = normalizeLoopbackHost(right.hostname);
  if (leftHost === rightHost) return true;
  const isV4Local = (host: string): boolean =>
    host === "127.0.0.1" || host === "localhost";
  return isV4Local(leftHost) && isV4Local(rightHost);
}

/**
 * Resolves the managed `omlx-runtime.json` path from explicit options or
 * runtime environment variables.
 */
export function resolveArenaOmlxDescriptorPath(options: {
  readonly descriptorFile?: string;
  readonly environment?: NodeJS.ProcessEnv;
}): string | undefined {
  const explicit = options.descriptorFile?.trim();
  if (explicit && !hasControlChars(explicit)) return explicit;
  const env = options.environment ?? process.env;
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
      const read = readPrivateKeyFile(filePath);
      if (read.key) return read.key;
    }
  }
  return undefined;
}

interface KeyFileStatIdentity {
  readonly dev: number;
  readonly ino: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  readonly size: number;
}

const EMPTY_KEY_FILE_IDENTITY: KeyFileStatIdentity = {
  dev: -1,
  ino: -1,
  mtimeMs: -1,
  ctimeMs: -1,
  size: -1,
};

function readKeyFileIdentity(filePath: string): KeyFileStatIdentity {
  try {
    const keyStat = lstatSync(filePath);
    if (
      !keyStat.isSymbolicLink() &&
      keyStat.isFile() &&
      keyStat.size > 0 &&
      keyStat.size <= MAX_OMLX_API_KEY_FILE_BYTES
    ) {
      return {
        dev: keyStat.dev,
        ino: keyStat.ino,
        mtimeMs: keyStat.mtimeMs,
        ctimeMs: keyStat.ctimeMs,
        size: keyStat.size,
      };
    }
  } catch {
    // Missing or unreadable keyfile maps to empty identity.
  }
  return EMPTY_KEY_FILE_IDENTITY;
}

function sameKeyFileIdentity(
  left: KeyFileStatIdentity,
  right: KeyFileStatIdentity,
): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs &&
    left.size === right.size
  );
}

function parseDescriptorContent(
  raw: string,
  assertLoopback: (rawUrl: string) => URL,
): {
  readonly state: LocalArenaOmlxDescriptorState;
  readonly apiKeyFile?: string;
  readonly apiKeyFileIdentity: KeyFileStatIdentity;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return {
      state: { kind: "absent" },
      apiKeyFileIdentity: EMPTY_KEY_FILE_IDENTITY,
    };
  }
  if (!isRecord(parsed) || parsed.version !== 1) {
    return {
      state: { kind: "absent" },
      apiKeyFileIdentity: EMPTY_KEY_FILE_IDENTITY,
    };
  }

  // Classify provider before touching api_key or api_key_file so non-chat
  // retrieval fallback credentials are never read or inherited by chat callers.
  const providerClassification = classifyOmlxDescriptorProvider(
    parsed.provider,
  );
  if (providerClassification.kind === "invalid") {
    return {
      state: { kind: "absent" },
      apiKeyFileIdentity: EMPTY_KEY_FILE_IDENTITY,
    };
  }
  if (providerClassification.kind === "non_chat_provider") {
    let nonChatBaseUrl: string | undefined;
    const rawNonChatBase = normalizeOptionalString(parsed.base_url);
    if (rawNonChatBase) {
      try {
        nonChatBaseUrl = assertLoopback(rawNonChatBase)
          .toString()
          .replace(/\/+$/u, "");
      } catch {
        nonChatBaseUrl = undefined;
      }
    }
    return {
      state: {
        kind: "non_chat_provider",
        provider: providerClassification.provider,
        ...(nonChatBaseUrl ? { baseUrl: nonChatBaseUrl } : {}),
      },
      apiKeyFileIdentity: EMPTY_KEY_FILE_IDENTITY,
    };
  }

  const rawBaseUrl = normalizeOptionalString(parsed.base_url);
  if (!rawBaseUrl) {
    return {
      state: { kind: "absent" },
      apiKeyFileIdentity: EMPTY_KEY_FILE_IDENTITY,
    };
  }
  let validatedBase: URL;
  try {
    validatedBase = assertLoopback(rawBaseUrl);
  } catch {
    return {
      state: { kind: "absent" },
      apiKeyFileIdentity: EMPTY_KEY_FILE_IDENTITY,
    };
  }

  let apiKey = normalizeOptionalString(parsed.api_key);
  const apiKeyFile = normalizeOptionalString(parsed.api_key_file);
  let apiKeyFileIdentity = EMPTY_KEY_FILE_IDENTITY;
  if (!apiKey && apiKeyFile) {
    const read = readPrivateKeyFile(apiKeyFile);
    apiKey = read.key;
    apiKeyFileIdentity = {
      dev: read.dev,
      ino: read.ino,
      mtimeMs: read.mtimeMs,
      ctimeMs: read.ctimeMs,
      size: read.size,
    };
  }

  const chatModel = normalizeOptionalString(parsed.chat_model);
  const decisionModel = normalizeOptionalString(parsed.decision_model);

  return {
    state: {
      kind: "omlx",
      descriptor: {
        version: 1,
        baseUrl: validatedBase.toString().replace(/\/+$/u, ""),
        ...(apiKey ? { apiKey } : {}),
        ...(chatModel ? { chatModel } : {}),
        ...(decisionModel ? { decisionModel } : {}),
      },
    },
    apiKeyFile,
    apiKeyFileIdentity,
  };
}

/**
 * Inspects a single snapshot of `omlx-runtime.json`, distinguishing oMLX chat
 * descriptors from explicit non-chat retrieval fallback descriptors without
 * reading non-chat API keyfiles.
 */
export function inspectLocalArenaOmlxDescriptor(
  descriptorPath: string | undefined,
  assertLoopback: (rawUrl: string) => URL,
): LocalArenaOmlxDescriptorState {
  const trimmed = descriptorPath?.trim() ?? "";
  if (!trimmed || hasControlChars(trimmed)) return { kind: "absent" };
  try {
    const stat = lstatSync(trimmed);
    if (
      stat.isSymbolicLink() ||
      !stat.isFile() ||
      stat.size <= 0 ||
      stat.size > MAX_OMLX_DESCRIPTOR_BYTES
    ) {
      return { kind: "absent" };
    }
    const raw = readFileSync(trimmed, "utf8");
    return parseDescriptorContent(raw, assertLoopback).state;
  } catch {
    return { kind: "absent" };
  }
}

/**
 * Reads and validates a single snapshot of the daemon-managed `omlx-runtime.json`
 * v1 descriptor, rejecting symlinks, oversized files, non-loopback URLs, and
 * non-chat retrieval fallback descriptors.
 */
export function readLocalArenaOmlxDescriptor(
  descriptorPath: string | undefined,
  assertLoopback: (rawUrl: string) => URL,
): LocalArenaOmlxDescriptor | undefined {
  const state = inspectLocalArenaOmlxDescriptor(descriptorPath, assertLoopback);
  return state.kind === "omlx" ? state.descriptor : undefined;
}

/**
 * Cooldown-gated `mtime` watcher for `omlx-runtime.json` so arena callers pick
 * up daemon restarts, fallback ports, and API key rotation without disk churn.
 */
export class ArenaOmlxDescriptorCache {
  readonly #assertLoopback: (rawUrl: string) => URL;
  readonly #nowMs: () => number;
  readonly #refreshIntervalMs: number;
  #lastPath = "";
  #lastCheckAt = -1;
  #lastDev = -1;
  #lastIno = -1;
  #lastMtimeMs = -1;
  #lastCtimeMs = -1;
  #lastSize = -1;
  #lastRaw: string | undefined;
  #lastApiKeyFile: string | undefined;
  #lastApiKeyFileIdentity: KeyFileStatIdentity = EMPTY_KEY_FILE_IDENTITY;
  #state: LocalArenaOmlxDescriptorState = { kind: "absent" };
  #generation = 0;

  constructor(options: {
    readonly assertLoopback: (rawUrl: string) => URL;
    readonly nowMs?: () => number;
    readonly refreshIntervalMs?: number;
  }) {
    this.#assertLoopback = options.assertLoopback;
    this.#nowMs = options.nowMs ?? (() => Date.now());
    this.#refreshIntervalMs =
      options.refreshIntervalMs ?? DEFAULT_OMLX_DESCRIPTOR_REFRESH_MS;
  }

  get generation(): number {
    return this.#generation;
  }

  readState(
    descriptorPath: string | undefined,
    options?: { readonly forceRevalidate?: boolean },
  ): LocalArenaOmlxDescriptorState {
    const trimmed = descriptorPath?.trim() ?? "";
    if (!trimmed || hasControlChars(trimmed)) {
      if (this.#lastPath !== "" || this.#state.kind !== "absent") {
        this.#generation += 1;
      }
      this.#clear();
      return { kind: "absent" };
    }
    if (trimmed !== this.#lastPath) {
      this.#clear();
      this.#lastPath = trimmed;
      this.#generation += 1;
    }
    const now = this.#nowMs();

    let stat;
    try {
      stat = lstatSync(trimmed);
    } catch {
      if (this.#state.kind !== "absent") {
        this.#generation += 1;
      }
      this.#lastCheckAt = now;
      this.#resetCachedDescriptor();
      return { kind: "absent" };
    }
    if (
      stat.isSymbolicLink() ||
      !stat.isFile() ||
      stat.size <= 0 ||
      stat.size > MAX_OMLX_DESCRIPTOR_BYTES
    ) {
      if (this.#state.kind !== "absent") {
        this.#generation += 1;
      }
      this.#lastCheckAt = now;
      this.#resetCachedDescriptor();
      return { kind: "absent" };
    }

    const sameDescriptorStat =
      stat.dev === this.#lastDev &&
      stat.ino === this.#lastIno &&
      stat.mtimeMs === this.#lastMtimeMs &&
      stat.ctimeMs === this.#lastCtimeMs &&
      stat.size === this.#lastSize;
    const withinRefreshWindow =
      this.#lastCheckAt >= 0 &&
      now - this.#lastCheckAt < this.#refreshIntervalMs;

    if (sameDescriptorStat) {
      const keyFileUnchanged =
        !this.#lastApiKeyFile ||
        this.#state.kind !== "omlx" ||
        sameKeyFileIdentity(
          readKeyFileIdentity(this.#lastApiKeyFile),
          this.#lastApiKeyFileIdentity,
        );
      if (
        keyFileUnchanged &&
        withinRefreshWindow &&
        !options?.forceRevalidate
      ) {
        return this.#state;
      }
      if (keyFileUnchanged && this.#lastRaw !== undefined) {
        try {
          const raw = readFileSync(trimmed, "utf8");
          if (raw === this.#lastRaw) {
            this.#lastCheckAt = now;
            return this.#state;
          }
          return this.#commitParsedDescriptor(raw, stat, now);
        } catch {
          if (this.#state.kind !== "absent") {
            this.#generation += 1;
          }
          this.#lastCheckAt = now;
          this.#resetCachedDescriptor();
          return { kind: "absent" };
        }
      }
    }

    try {
      const raw = readFileSync(trimmed, "utf8");
      return this.#commitParsedDescriptor(raw, stat, now);
    } catch {
      if (this.#state.kind !== "absent") {
        this.#generation += 1;
      }
      this.#lastCheckAt = now;
      this.#resetCachedDescriptor();
      return { kind: "absent" };
    }
  }

  read(
    descriptorPath: string | undefined,
  ): LocalArenaOmlxDescriptor | undefined {
    const state = this.readState(descriptorPath);
    return state.kind === "omlx" ? state.descriptor : undefined;
  }

  #commitParsedDescriptor(
    raw: string,
    stat: {
      readonly dev: number;
      readonly ino: number;
      readonly mtimeMs: number;
      readonly ctimeMs: number;
      readonly size: number;
    },
    now: number,
  ): LocalArenaOmlxDescriptorState {
    const parsed = parseDescriptorContent(raw, this.#assertLoopback);
    this.#state = parsed.state;
    this.#lastCheckAt = now;
    this.#lastDev = stat.dev;
    this.#lastIno = stat.ino;
    this.#lastMtimeMs = stat.mtimeMs;
    this.#lastCtimeMs = stat.ctimeMs;
    this.#lastSize = stat.size;
    this.#lastRaw = raw;
    this.#lastApiKeyFile = parsed.apiKeyFile;
    this.#lastApiKeyFileIdentity = parsed.apiKeyFileIdentity;
    this.#generation += 1;
    return this.#state;
  }

  #resetCachedDescriptor(): void {
    this.#state = { kind: "absent" };
    this.#lastDev = -1;
    this.#lastIno = -1;
    this.#lastMtimeMs = -1;
    this.#lastCtimeMs = -1;
    this.#lastSize = -1;
    this.#lastRaw = undefined;
    this.#lastApiKeyFile = undefined;
    this.#lastApiKeyFileIdentity = EMPTY_KEY_FILE_IDENTITY;
  }

  #clear(): void {
    this.#lastPath = "";
    this.#lastCheckAt = -1;
    this.#resetCachedDescriptor();
  }
}

function hasValidLoopbackEnvUrlOverride(
  env: NodeJS.ProcessEnv,
  descriptorPath: string | undefined,
  assertLoopback: (rawUrl: string) => URL,
  normalizeChatUrl: (rawUrl: string) => URL,
): boolean {
  const voiceUrl = env.VOICE_LOCAL_LLM_URL?.trim() ?? "";
  const labUrl = env.LOCAL_AI_LAB_LLM_URL?.trim() ?? "";
  const inferUrl = env.LINGER_LOCAL_INFERENCE_URL?.trim() ?? "";
  const omlxUrl = env.OMLX_BASE_URL?.trim() ?? "";
  if (
    Boolean(descriptorPath) &&
    voiceUrl !== "" &&
    omlxUrl === voiceUrl &&
    labUrl === "" &&
    inferUrl === ""
  ) {
    try {
      if (normalizeChatUrl(voiceUrl).toString() === voiceUrl) {
        return false;
      }
    } catch {
      return false;
    }
  }
  for (const candidate of [labUrl, inferUrl, omlxUrl]) {
    if (!candidate) continue;
    try {
      assertLoopback(candidate);
      return true;
    } catch {
      // Ignore non-loopback or malformed env candidates and continue.
    }
  }
  return false;
}

export function resolveLoopbackOmlxTarget(options: {
  readonly configuredUrl: URL;
  readonly defaultUrl: string;
  readonly urlSource?: "managed" | "explicit";
  readonly hasExplicitUrlOverride?: boolean;
  readonly forceRevalidate?: boolean;
  readonly explicitApiKey?: string;
  readonly descriptorFile?: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly cache: ArenaOmlxDescriptorCache;
  readonly assertLoopback: (rawUrl: string) => URL;
  readonly normalizeChatUrl: (rawUrl: string) => URL;
}): ResolvedLoopbackOmlxTarget {
  const env = options.environment ?? process.env;
  const descriptorPath = resolveArenaOmlxDescriptorPath({
    descriptorFile: options.descriptorFile,
    environment: env,
  });
  const descriptorState = options.cache.readState(descriptorPath, {
    forceRevalidate: options.forceRevalidate,
  });
  const descriptorGeneration = options.cache.generation;
  const hasEnvUrlOverride = hasValidLoopbackEnvUrlOverride(
    env,
    descriptorPath,
    options.assertLoopback,
    options.normalizeChatUrl,
  );
  const isDefaultTarget =
    options.urlSource === "managed"
      ? true
      : options.urlSource === "explicit" ||
          options.hasExplicitUrlOverride === true ||
          hasEnvUrlOverride
        ? false
        : options.configuredUrl.toString() === options.defaultUrl;

  if (descriptorState.kind === "non_chat_provider") {
    let matchesNonChatOrigin = false;
    if (descriptorState.baseUrl) {
      try {
        const nonChatUrl = options.assertLoopback(descriptorState.baseUrl);
        matchesNonChatOrigin = sameLoopbackOrigin(
          options.configuredUrl,
          nonChatUrl,
        );
      } catch {
        matchesNonChatOrigin = false;
      }
    }
    if (isDefaultTarget || matchesNonChatOrigin) {
      return {
        endpointUrl: options.configuredUrl,
        nonChatDescriptorProvider: descriptorState.provider,
        descriptorState,
        descriptorGeneration,
      };
    }
    const explicitKey = normalizeOptionalString(options.explicitApiKey);
    const envKey = resolveEnvApiKey(env);
    const apiKey = explicitKey ?? envKey;
    return {
      endpointUrl: options.configuredUrl,
      ...(apiKey ? { apiKey } : {}),
      descriptorState,
      descriptorGeneration,
    };
  }

  const descriptor =
    descriptorState.kind === "omlx" ? descriptorState.descriptor : undefined;
  let endpointUrl = isDefaultTarget
    ? options.normalizeChatUrl(options.defaultUrl)
    : options.configuredUrl;
  let descriptorOriginUrl: URL | undefined;
  if (descriptor?.baseUrl) {
    try {
      descriptorOriginUrl = options.assertLoopback(descriptor.baseUrl);
      if (isDefaultTarget) {
        endpointUrl = options.normalizeChatUrl(descriptor.baseUrl);
      }
    } catch {
      descriptorOriginUrl = undefined;
    }
  }

  const originMatchesDescriptor =
    descriptorOriginUrl !== undefined &&
    sameLoopbackOrigin(endpointUrl, descriptorOriginUrl);

  const explicitKey = normalizeOptionalString(options.explicitApiKey);
  const envKey = resolveEnvApiKey(env);
  const apiKey =
    explicitKey ??
    envKey ??
    (originMatchesDescriptor ? descriptor?.apiKey : undefined);

  return {
    endpointUrl,
    ...(apiKey ? { apiKey } : {}),
    ...(originMatchesDescriptor && descriptor?.chatModel
      ? { chatModel: descriptor.chatModel }
      : {}),
    ...(originMatchesDescriptor && descriptor?.decisionModel
      ? { decisionModel: descriptor.decisionModel }
      : {}),
    descriptorState,
    descriptorGeneration,
  };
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

function selectPreferredChatModel(
  models: readonly string[],
): string | undefined {
  for (const id of models) {
    if (!NON_CHAT_MODEL_RE.test(id)) return id;
  }
  return models[0];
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
  }): Promise<string> {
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
  }): Promise<string> {
    const candidate = stripPiProviderPrefix(options.baseModelId);
    const lower = candidate.toLowerCase();
    const isSentinel =
      candidate === "" ||
      lower === "auto" ||
      lower === "default" ||
      lower === "local-default";

    if (options.descriptorChatModel && !options.forceProbe) {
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
      return candidate;
    }
    if (isSentinel) {
      return selectPreferredChatModel(models) ?? candidate;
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
