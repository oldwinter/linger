import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { truncateUtf16 } from "../text-truncate.js";
import { memoryLogger } from "./run-telemetry.js";

export const DEFAULT_LOCAL_EMBEDDING_MODEL = "Qwen3-Embedding-0.6B";
export const DEFAULT_LOCAL_RERANK_MODEL = "Qwen3-Reranker-0.6B";
export const DEFAULT_LOCAL_EMBEDDING_DIMENSIONS = 1024;
/** Default timeout for batch embedding writes (e.g. indexing / backfill). */
export const DEFAULT_LOCAL_EMBED_TIMEOUT_MS = 10_000;
/** Default timeout for interactive single-query embeddings. */
export const DEFAULT_LOCAL_QUERY_EMBED_TIMEOUT_MS = 4_000;
/** Default timeout for interactive `/v1/rerank` calls. */
export const DEFAULT_LOCAL_RERANK_TIMEOUT_MS = 4_000;
/** Minimum interval between lazy `mtime` checks on `omlx-runtime.json`. */
export const DEFAULT_OMLX_DESCRIPTOR_REFRESH_INTERVAL_MS = 5_000;
const MAX_OMLX_DESCRIPTOR_BYTES = 64 * 1024;
const MAX_OMLX_API_KEY_FILE_BYTES = 8 * 1024;
/**
 * Tuned for 24 GB Apple Silicon unified memory Macs running an active chat LLM
 * alongside pinned 0.6B retrieval models (~1.3 GiB combined): capping batch size
 * at 16 keeps peak transient Metal activation memory low and single-batch
 * latency well within interactive budgets.
 */
export const DEFAULT_LOCAL_EMBED_BATCH_SIZE = 16;
export const DEFAULT_LOCAL_EMBED_MAX_INPUT_CHARS = 2_000;
export const DEFAULT_LOCAL_RERANK_MAX_DOC_CHARS = 1_200;
export const DEFAULT_LOCAL_RERANK_CANDIDATE_LIMIT = 24;
export const DEFAULT_WIKI_RERANK_CANDIDATE_LIMIT = 12;
export const DEFAULT_WIKI_INTERACTIVE_TIMEOUT_MS = 1_200;
export const DEFAULT_LOCAL_MAX_CONCURRENT_REQUESTS = 2;
export const DEFAULT_CIRCUIT_BREAKER_THRESHOLD = 3;
export const DEFAULT_CIRCUIT_BREAKER_COOLDOWN_MS = 30_000;
export const MAX_LOCAL_RETRIEVAL_RESPONSE_BYTES = 8 * 1024 * 1024;

const IPV4_LOOPBACK_RE =
  /^127\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/u;
const IPV4_LINK_LOCAL_RE =
  /^169\.254\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/u;
const IPV6_LINK_LOCAL_RE = /^fe[89ab][0-9a-f]:/iu;

class ResponseTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`Local retrieval response exceeded ${maxBytes} byte limit`);
    this.name = "ResponseTooLargeError";
  }
}

const OMLX_CACHE_STORE_HEADER = "X-oMLX-Cache-Store";
const OMLX_CACHE_STORE_OFF = "off";

export interface OMLXRuntimeDescriptor {
  version: 1;
  baseUrl: string;
  apiKey?: string;
  chatModel?: string;
  embeddingModel?: string;
  rerankModel?: string;
  decisionModel?: string;
  updatedAt?: string;
}

export interface LocalRetrievalConfig {
  enabled: boolean;
  baseUrl?: string;
  apiKey?: string;
  embeddingModel?: string;
  rerankModel?: string | null;
  embeddingDimensions?: number;
  embedTimeoutMs?: number;
  queryEmbedTimeoutMs?: number;
  rerankTimeoutMs?: number;
  maxBatchSize?: number;
  maxInputChars?: number;
  maxRerankDocChars?: number;
  rerankCandidateLimit?: number;
  maxConcurrentRequests?: number;
  circuitBreakerThreshold?: number;
  circuitBreakerCooldownMs?: number;
  allowRemoteHost?: boolean;
  /** Optional path to the daemon-written `omlx-runtime.json` v1 descriptor. */
  descriptorFile?: string;
  /** Minimum cooldown (ms) between lazy `mtime` stat checks on `descriptorFile`. */
  descriptorRefreshIntervalMs?: number;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
}

export interface LocalRetrievalCallOptions {
  /** Overrides the client default request timeout for this call. */
  timeoutMs?: number;
  /** Optional caller abort signal; caller aborts never trip the breaker. */
  signal?: AbortSignal;
  /** Optional stricter batch size ceiling for this call. */
  maxBatchSize?: number;
  /**
   * Background work (such as incremental Wiki embedding backfill) yields
   * immediately when another local retrieval call is already in flight so it
   * never contends with interactive search or chat inference on 24 GB Macs.
   */
  priority?: "interactive" | "background";
}

export interface LocalRetrievalStats {
  enabled: boolean;
  embeddingEnabled: boolean;
  rerankEnabled: boolean;
  circuitOpen: boolean;
  consecutiveFailures: number;
  inFlight: number;
  maxBatchSize: number;
  maxInputChars: number;
  maxRerankDocChars: number;
  embedTimeoutMs: number;
  queryEmbedTimeoutMs: number;
  rerankTimeoutMs: number;
}

export interface RerankResultItem {
  index: number;
  score: number;
}

interface OpenAIEmbeddingItem {
  index?: unknown;
  embedding?: unknown;
}

interface OpenAIEmbeddingResponse {
  data?: OpenAIEmbeddingItem[];
}

interface RerankResponse {
  results?: Array<{
    index?: unknown;
    relevance_score?: unknown;
    score?: unknown;
  }>;
  data?: Array<{
    index?: unknown;
    relevance_score?: unknown;
    score?: unknown;
  }>;
}

function isBlockedMetadataOrLinkLocalHost(hostname: string): boolean {
  const bare = hostname
    .toLowerCase()
    .replace(/^\[|\]$/gu, "")
    .replace(/\.+$/u, "");
  if (!bare) return true;
  if (
    bare === "0.0.0.0" ||
    bare === "::" ||
    bare === "0:0:0:0:0:0:0:0" ||
    bare === "metadata.google.internal" ||
    bare === "metadata.goog" ||
    bare.endsWith(".metadata.google.internal") ||
    bare === "instance-data" ||
    bare === "fd00:ec2::254" ||
    bare === "100.100.100.200" ||
    bare === "::ffff:6464:64c8" ||
    bare === "::ffff:100.100.100.200" ||
    bare.startsWith("::ffff:a9fe:") ||
    bare.startsWith("::ffff:169.254.")
  ) {
    return true;
  }
  return IPV4_LINK_LOCAL_RE.test(bare) || IPV6_LINK_LOCAL_RE.test(bare);
}

function normalizeLoopbackBaseUrl(
  rawUrl: string,
  allowRemoteHost: boolean,
): string | undefined {
  const trimmed = rawUrl.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return undefined;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return undefined;
  }
  const host = parsed.hostname.toLowerCase();
  if (isBlockedMetadataOrLinkLocalHost(host)) {
    return undefined;
  }
  if (!allowRemoteHost) {
    if (parsed.protocol !== "http:") return undefined;
    const isLoopback =
      host === "localhost" ||
      host === "::1" ||
      host === "[::1]" ||
      IPV4_LOOPBACK_RE.test(host);
    if (!isLoopback) return undefined;
  }
  const cleanPath = parsed.pathname.replace(/\/+$/u, "").replace(/\/v1$/u, "");
  return `${parsed.origin}${cleanPath}`;
}

async function readBoundedJson<T>(
  response: Response,
  maxBytes: number,
): Promise<T> {
  const contentLength = response.headers?.get("content-length");
  if (contentLength) {
    const declared = Number.parseInt(contentLength, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel?.().catch(() => {});
      throw new ResponseTooLargeError(maxBytes);
    }
  }
  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new ResponseTooLargeError(maxBytes);
        }
        chunks.push(
          Buffer.from(value.buffer, value.byteOffset, value.byteLength),
        );
      }
    } finally {
      reader.releaseLock();
    }
    return JSON.parse(Buffer.concat(chunks, totalBytes).toString("utf8")) as T;
  }
  if (typeof response.text === "function") {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new ResponseTooLargeError(maxBytes);
    }
    return JSON.parse(text) as T;
  }
  return (await response.json()) as T;
}

function parseOptionalPositiveInt(
  raw: string | undefined,
  min = 1,
  max = 120_000,
): number | undefined {
  if (!raw?.trim()) return undefined;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed < min) return undefined;
  return Math.min(parsed, max);
}

function parseEnabledFlag(raw: string | undefined): boolean {
  if (!raw) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

/** Returns true when an env toggle explicitly disables a local oMLX client. */
export function isExplicitlyDisabledFlag(raw: string | undefined): boolean {
  if (!raw) return false;
  const normalized = raw.trim().toLowerCase();
  return (
    normalized === "0" ||
    normalized === "false" ||
    normalized === "no" ||
    normalized === "off"
  );
}

function normalizeOptionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeRerankModel(
  value: string | null | undefined,
): string | undefined {
  const trimmed = (value ?? "").trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  if (lower === "none" || lower === "off") return undefined;
  return trimmed;
}

function readSafeApiKeyFile(keyFilePath: string): {
  apiKey?: string;
  mtimeMs: number;
  size: number;
} {
  if (!path.isAbsolute(keyFilePath)) {
    return { mtimeMs: -1, size: -1 };
  }
  try {
    const stat = lstatSync(keyFilePath);
    if (
      stat.isSymbolicLink() ||
      !stat.isFile() ||
      stat.size <= 0 ||
      stat.size > MAX_OMLX_API_KEY_FILE_BYTES
    ) {
      return { mtimeMs: -1, size: -1 };
    }
    const apiKey = readFileSync(keyFilePath, "utf8").trim() || undefined;
    return { apiKey, mtimeMs: stat.mtimeMs, size: stat.size };
  } catch {
    return { mtimeMs: -1, size: -1 };
  }
}

function sameDescriptor(
  left: OMLXRuntimeDescriptor | undefined,
  right: OMLXRuntimeDescriptor | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.version === right.version &&
    left.baseUrl === right.baseUrl &&
    left.apiKey === right.apiKey &&
    left.chatModel === right.chatModel &&
    left.embeddingModel === right.embeddingModel &&
    left.rerankModel === right.rerankModel &&
    left.decisionModel === right.decisionModel
  );
}

function parseOMLXDescriptorContent(
  rawText: string,
  allowRemoteHost: boolean,
): {
  descriptor?: OMLXRuntimeDescriptor;
  apiKeyFile?: string;
  apiKeyFileMtimeMs: number;
  apiKeyFileSize: number;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { apiKeyFileMtimeMs: -1, apiKeyFileSize: -1 };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { apiKeyFileMtimeMs: -1, apiKeyFileSize: -1 };
  }
  const record = parsed as Record<string, unknown>;
  if (record.version !== 1) {
    return { apiKeyFileMtimeMs: -1, apiKeyFileSize: -1 };
  }
  const rawBaseUrl = normalizeOptionalString(record.base_url);
  if (!rawBaseUrl) {
    return { apiKeyFileMtimeMs: -1, apiKeyFileSize: -1 };
  }
  const baseUrl = normalizeLoopbackBaseUrl(rawBaseUrl, allowRemoteHost);
  if (!baseUrl) {
    return { apiKeyFileMtimeMs: -1, apiKeyFileSize: -1 };
  }

  let apiKey = normalizeOptionalString(record.api_key);
  let apiKeyFile: string | undefined;
  let apiKeyFileMtimeMs = -1;
  let apiKeyFileSize = -1;
  if (!apiKey) {
    const candidateKeyFile = normalizeOptionalString(record.api_key_file);
    if (candidateKeyFile) {
      apiKeyFile = candidateKeyFile;
      const keyResult = readSafeApiKeyFile(candidateKeyFile);
      apiKey = keyResult.apiKey;
      apiKeyFileMtimeMs = keyResult.mtimeMs;
      apiKeyFileSize = keyResult.size;
    }
  }

  const chatModel = normalizeOptionalString(record.chat_model);
  const embeddingModel = normalizeOptionalString(record.embedding_model);
  const rerankModel = normalizeOptionalString(record.rerank_model);
  const decisionModel = normalizeOptionalString(record.decision_model);
  const updatedAt = normalizeOptionalString(record.updated_at);

  return {
    descriptor: {
      version: 1,
      baseUrl,
      ...(apiKey ? { apiKey } : {}),
      ...(chatModel ? { chatModel } : {}),
      ...(embeddingModel ? { embeddingModel } : {}),
      ...(rerankModel ? { rerankModel } : {}),
      ...(decisionModel ? { decisionModel } : {}),
      ...(updatedAt ? { updatedAt } : {}),
    },
    apiKeyFile,
    apiKeyFileMtimeMs,
    apiKeyFileSize,
  };
}

/**
 * Reads and validates the shared v1 `omlx-runtime.json` descriptor written by
 * `local-daemon`. Returns `undefined` silently when missing, invalid, or non-loopback.
 */
export function readOMLXRuntimeDescriptor(
  descriptorPath: string,
  allowRemoteHost = false,
): OMLXRuntimeDescriptor | undefined {
  const trimmed = descriptorPath.trim();
  if (!trimmed) return undefined;
  try {
    const stat = lstatSync(trimmed);
    if (
      stat.isSymbolicLink() ||
      !stat.isFile() ||
      stat.size <= 0 ||
      stat.size > MAX_OMLX_DESCRIPTOR_BYTES
    ) {
      return undefined;
    }
    const raw = readFileSync(trimmed, "utf8");
    return parseOMLXDescriptorContent(raw, allowRemoteHost).descriptor;
  } catch {
    return undefined;
  }
}

/**
 * Lightweight cooldown-gated `mtime` watcher for `omlx-runtime.json` so both
 * `LocalRetrievalClient` and `LocalDecisionClient` pick up late daemon startup,
 * port/key rotation, or shutdown without per-query disk churn.
 */
export class OMLXDescriptorWatcher {
  readonly #descriptorPath: string;
  readonly #allowRemoteHost: boolean;
  readonly #refreshIntervalMs: number;
  readonly #now: () => number;

  #lastCheckAt = -1;
  #lastMtimeMs = -1;
  #lastSize = -1;
  #lastApiKeyFile: string | undefined;
  #lastApiKeyFileMtimeMs = -1;
  #lastApiKeyFileSize = -1;
  #descriptor: OMLXRuntimeDescriptor | undefined;

  constructor(options: {
    descriptorPath: string;
    allowRemoteHost?: boolean;
    refreshIntervalMs?: number;
    now?: () => number;
  }) {
    this.#descriptorPath = options.descriptorPath.trim();
    this.#allowRemoteHost = options.allowRemoteHost === true;
    this.#refreshIntervalMs = Math.max(
      0,
      Math.trunc(
        options.refreshIntervalMs ??
          DEFAULT_OMLX_DESCRIPTOR_REFRESH_INTERVAL_MS,
      ),
    );
    this.#now = options.now ?? Date.now;
  }

  refresh(force = false): {
    changed: boolean;
    descriptor: OMLXRuntimeDescriptor | undefined;
  } {
    const now = this.#now();
    if (
      !force &&
      this.#lastCheckAt >= 0 &&
      now - this.#lastCheckAt < this.#refreshIntervalMs
    ) {
      return { changed: false, descriptor: this.#descriptor };
    }
    this.#lastCheckAt = now;

    const previous = this.#descriptor;
    let stat;
    try {
      stat = lstatSync(this.#descriptorPath);
    } catch {
      this.#clear();
      return { changed: previous !== undefined, descriptor: undefined };
    }
    if (
      stat.isSymbolicLink() ||
      !stat.isFile() ||
      stat.size <= 0 ||
      stat.size > MAX_OMLX_DESCRIPTOR_BYTES
    ) {
      this.#clear();
      return { changed: previous !== undefined, descriptor: undefined };
    }

    if (stat.mtimeMs === this.#lastMtimeMs && stat.size === this.#lastSize) {
      if (this.#lastApiKeyFile && this.#descriptor) {
        let keyMtimeMs = -1;
        let keySize = -1;
        try {
          const keyStat = lstatSync(this.#lastApiKeyFile);
          if (
            !keyStat.isSymbolicLink() &&
            keyStat.isFile() &&
            keyStat.size > 0 &&
            keyStat.size <= MAX_OMLX_API_KEY_FILE_BYTES
          ) {
            keyMtimeMs = keyStat.mtimeMs;
            keySize = keyStat.size;
          }
        } catch {
          keyMtimeMs = -1;
          keySize = -1;
        }
        if (
          keyMtimeMs === this.#lastApiKeyFileMtimeMs &&
          keySize === this.#lastApiKeyFileSize
        ) {
          return { changed: false, descriptor: this.#descriptor };
        }
      } else {
        return { changed: false, descriptor: this.#descriptor };
      }
    }

    let raw: string;
    try {
      raw = readFileSync(this.#descriptorPath, "utf8");
    } catch {
      this.#clear();
      return { changed: previous !== undefined, descriptor: undefined };
    }
    this.#lastMtimeMs = stat.mtimeMs;
    this.#lastSize = stat.size;
    const parsed = parseOMLXDescriptorContent(raw, this.#allowRemoteHost);
    this.#descriptor = parsed.descriptor;
    this.#lastApiKeyFile = parsed.apiKeyFile;
    this.#lastApiKeyFileMtimeMs = parsed.apiKeyFileMtimeMs;
    this.#lastApiKeyFileSize = parsed.apiKeyFileSize;
    return {
      changed: !sameDescriptor(previous, this.#descriptor),
      descriptor: this.#descriptor,
    };
  }

  #clear(): void {
    this.#lastMtimeMs = -1;
    this.#lastSize = -1;
    this.#lastApiKeyFile = undefined;
    this.#lastApiKeyFileMtimeMs = -1;
    this.#lastApiKeyFileSize = -1;
    this.#descriptor = undefined;
  }
}

/** Formats a validated float vector into a PostgreSQL halfvec/vector literal. */
export function formatHalfvecLiteral(vector: readonly number[]): string {
  if (vector.length === 0) {
    throw new Error("Embedding vector must not be empty");
  }
  const parts = new Array<string>(vector.length);
  for (let i = 0; i < vector.length; i += 1) {
    const value = vector[i]!;
    if (!Number.isFinite(value)) {
      throw new Error("Embedding vector contains a non-finite number");
    }
    parts[i] = String(value);
  }
  return `[${parts.join(",")}]`;
}

/**
 * HTTP client for local oMLX OpenAI-compatible `/v1/embeddings` and
 * `/v1/rerank` endpoints. Built for graceful fallback: network errors,
 * timeouts, and malformed responses never throw to callers and trip a
 * short-lived circuit breaker so keyword retrieval stays instantaneous.
 */
export class LocalRetrievalClient {
  readonly embeddingDimensions: number;
  readonly rerankCandidateLimit: number;
  readonly #configEnabled: boolean;
  readonly #hasStaticBaseUrl: boolean;
  readonly #staticBaseUrl: string | undefined;
  readonly #staticApiKey: string | undefined;
  readonly #staticEmbeddingModel: string | undefined;
  readonly #hasStaticRerankOverride: boolean;
  readonly #staticRerankModel: string | undefined;
  readonly #descriptorWatcher: OMLXDescriptorWatcher | undefined;
  readonly #embedTimeoutMs: number;
  readonly #queryEmbedTimeoutMs: number;
  readonly #rerankTimeoutMs: number;
  readonly #maxBatchSize: number;
  readonly #maxInputChars: number;
  readonly #maxRerankDocChars: number;
  readonly #maxConcurrentRequests: number;
  readonly #breakerThreshold: number;
  readonly #breakerCooldownMs: number;
  readonly #fetch: typeof globalThis.fetch;
  readonly #now: () => number;

  #enabled = false;
  #baseUrl: string | undefined;
  #apiKey: string | undefined;
  #embeddingModel: string = DEFAULT_LOCAL_EMBEDDING_MODEL;
  #hasEmbeddingModel = false;
  #rerankModel: string | undefined;
  #consecutiveFailures = 0;
  #circuitOpenUntil = 0;
  #inFlight = 0;

  constructor(config: LocalRetrievalConfig) {
    this.#now = config.now ?? Date.now;
    this.#fetch = config.fetch ?? globalThis.fetch;
    this.#configEnabled = Boolean(config.enabled);
    const allowRemoteHost = config.allowRemoteHost === true;
    this.#hasStaticBaseUrl = Boolean(config.baseUrl?.trim());
    this.#staticBaseUrl = config.baseUrl
      ? normalizeLoopbackBaseUrl(config.baseUrl, allowRemoteHost)
      : undefined;
    this.#staticApiKey = config.apiKey?.trim() || undefined;
    this.#staticEmbeddingModel = config.embeddingModel?.trim() || undefined;
    this.#hasStaticRerankOverride = config.rerankModel !== undefined;
    this.#staticRerankModel = normalizeRerankModel(config.rerankModel);

    const descriptorPath = config.descriptorFile?.trim();
    this.#descriptorWatcher = descriptorPath
      ? new OMLXDescriptorWatcher({
          descriptorPath,
          allowRemoteHost,
          refreshIntervalMs: config.descriptorRefreshIntervalMs,
          now: this.#now,
        })
      : undefined;

    this.embeddingDimensions = Math.max(
      1,
      Math.trunc(
        config.embeddingDimensions ?? DEFAULT_LOCAL_EMBEDDING_DIMENSIONS,
      ),
    );
    this.rerankCandidateLimit = Math.max(
      2,
      Math.trunc(
        config.rerankCandidateLimit ?? DEFAULT_LOCAL_RERANK_CANDIDATE_LIMIT,
      ),
    );
    this.#embedTimeoutMs = Math.max(
      50,
      Math.trunc(config.embedTimeoutMs ?? DEFAULT_LOCAL_EMBED_TIMEOUT_MS),
    );
    this.#queryEmbedTimeoutMs = Math.max(
      50,
      Math.trunc(
        config.queryEmbedTimeoutMs ??
          (config.embedTimeoutMs !== undefined
            ? config.embedTimeoutMs
            : DEFAULT_LOCAL_QUERY_EMBED_TIMEOUT_MS),
      ),
    );
    this.#rerankTimeoutMs = Math.max(
      50,
      Math.trunc(config.rerankTimeoutMs ?? DEFAULT_LOCAL_RERANK_TIMEOUT_MS),
    );
    this.#maxBatchSize = Math.max(
      1,
      Math.trunc(config.maxBatchSize ?? DEFAULT_LOCAL_EMBED_BATCH_SIZE),
    );
    this.#maxInputChars = Math.max(
      64,
      Math.trunc(config.maxInputChars ?? DEFAULT_LOCAL_EMBED_MAX_INPUT_CHARS),
    );
    this.#maxRerankDocChars = Math.max(
      64,
      Math.trunc(
        config.maxRerankDocChars ?? DEFAULT_LOCAL_RERANK_MAX_DOC_CHARS,
      ),
    );
    this.#maxConcurrentRequests = Math.max(
      1,
      Math.trunc(
        config.maxConcurrentRequests ?? DEFAULT_LOCAL_MAX_CONCURRENT_REQUESTS,
      ),
    );
    this.#breakerThreshold = Math.max(
      1,
      Math.trunc(
        config.circuitBreakerThreshold ?? DEFAULT_CIRCUIT_BREAKER_THRESHOLD,
      ),
    );
    this.#breakerCooldownMs = Math.max(
      100,
      Math.trunc(
        config.circuitBreakerCooldownMs ?? DEFAULT_CIRCUIT_BREAKER_COOLDOWN_MS,
      ),
    );

    if (this.#descriptorWatcher) {
      this.#applyDescriptor(this.#descriptorWatcher.refresh(true).descriptor);
    } else {
      this.#baseUrl = this.#staticBaseUrl;
      this.#apiKey = this.#staticApiKey;
      this.#embeddingModel =
        this.#staticEmbeddingModel || DEFAULT_LOCAL_EMBEDDING_MODEL;
      this.#hasEmbeddingModel = Boolean(this.#embeddingModel);
      this.#rerankModel = this.#hasStaticRerankOverride
        ? this.#staticRerankModel
        : DEFAULT_LOCAL_RERANK_MODEL;
      this.#enabled = Boolean(this.#configEnabled && this.#baseUrl);
    }
  }

  #maybeRefreshDescriptor(): void {
    if (!this.#descriptorWatcher) return;
    const { changed, descriptor } = this.#descriptorWatcher.refresh(false);
    if (changed) {
      this.#applyDescriptor(descriptor);
      this.resetCircuit();
    }
  }

  #applyDescriptor(descriptor: OMLXRuntimeDescriptor | undefined): void {
    if (!descriptor) {
      if (this.#staticBaseUrl) {
        this.#baseUrl = this.#staticBaseUrl;
        this.#apiKey = this.#staticApiKey;
        this.#embeddingModel =
          this.#staticEmbeddingModel || DEFAULT_LOCAL_EMBEDDING_MODEL;
        this.#hasEmbeddingModel = Boolean(this.#staticEmbeddingModel);
        this.#rerankModel = this.#hasStaticRerankOverride
          ? this.#staticRerankModel
          : undefined;
        this.#enabled = Boolean(
          this.#configEnabled &&
          this.#baseUrl &&
          (this.#hasEmbeddingModel || this.#rerankModel),
        );
      } else {
        this.#baseUrl = undefined;
        this.#apiKey = undefined;
        this.#embeddingModel =
          this.#staticEmbeddingModel || DEFAULT_LOCAL_EMBEDDING_MODEL;
        this.#hasEmbeddingModel = false;
        this.#rerankModel = undefined;
        this.#enabled = false;
      }
      return;
    }

    this.#baseUrl = this.#hasStaticBaseUrl
      ? this.#staticBaseUrl
      : descriptor.baseUrl;
    this.#apiKey = this.#staticApiKey ?? descriptor.apiKey;
    const resolvedEmbedding =
      this.#staticEmbeddingModel ?? descriptor.embeddingModel;
    this.#hasEmbeddingModel = Boolean(resolvedEmbedding);
    this.#embeddingModel = resolvedEmbedding ?? DEFAULT_LOCAL_EMBEDDING_MODEL;
    this.#rerankModel = this.#hasStaticRerankOverride
      ? this.#staticRerankModel
      : normalizeRerankModel(descriptor.rerankModel);
    this.#enabled = Boolean(
      this.#configEnabled &&
      this.#baseUrl &&
      (this.#hasEmbeddingModel || this.#rerankModel),
    );
  }

  get enabled(): boolean {
    this.#maybeRefreshDescriptor();
    return this.#enabled;
  }

  get baseUrl(): string | undefined {
    this.#maybeRefreshDescriptor();
    return this.#baseUrl;
  }

  get embeddingModel(): string {
    this.#maybeRefreshDescriptor();
    return this.#embeddingModel;
  }

  get rerankModel(): string | undefined {
    this.#maybeRefreshDescriptor();
    return this.#rerankModel;
  }

  get embeddingEnabled(): boolean {
    this.#maybeRefreshDescriptor();
    return this.#enabled && this.#hasEmbeddingModel;
  }

  get rerankEnabled(): boolean {
    this.#maybeRefreshDescriptor();
    return this.#enabled && Boolean(this.#rerankModel);
  }

  get maxBatchSize(): number {
    return this.#maxBatchSize;
  }

  getStats(): LocalRetrievalStats {
    this.#maybeRefreshDescriptor();
    return {
      enabled: this.#enabled,
      embeddingEnabled: this.#enabled && this.#hasEmbeddingModel,
      rerankEnabled: this.#enabled && Boolean(this.#rerankModel),
      circuitOpen: this.isCircuitOpen(),
      consecutiveFailures: this.#consecutiveFailures,
      inFlight: this.#inFlight,
      maxBatchSize: this.#maxBatchSize,
      maxInputChars: this.#maxInputChars,
      maxRerankDocChars: this.#maxRerankDocChars,
      embedTimeoutMs: this.#embedTimeoutMs,
      queryEmbedTimeoutMs: this.#queryEmbedTimeoutMs,
      rerankTimeoutMs: this.#rerankTimeoutMs,
    };
  }

  isCircuitOpen(): boolean {
    if (this.#circuitOpenUntil === 0) return false;
    if (this.#now() < this.#circuitOpenUntil) return true;
    // Cooldown expired: allow a half-open probe.
    this.#circuitOpenUntil = 0;
    this.#consecutiveFailures = 0;
    return false;
  }

  resetCircuit(): void {
    this.#consecutiveFailures = 0;
    this.#circuitOpenUntil = 0;
  }

  /** Embeds a list of texts in bounded batches; returns null on fallback. */
  async embedTexts(
    texts: readonly string[],
    options?: LocalRetrievalCallOptions,
  ): Promise<number[][] | null> {
    if (texts.length === 0) return [];
    this.#maybeRefreshDescriptor();
    const baseUrl = this.#baseUrl;
    const embeddingModel = this.#embeddingModel;
    const apiKey = this.#apiKey;
    if (
      !this.#enabled ||
      !this.#hasEmbeddingModel ||
      !baseUrl ||
      this.isCircuitOpen() ||
      options?.signal?.aborted
    ) {
      return null;
    }

    const batchSize =
      options?.maxBatchSize !== undefined && options.maxBatchSize >= 1
        ? Math.min(this.#maxBatchSize, Math.trunc(options.maxBatchSize))
        : this.#maxBatchSize;
    const bounded = texts.map((text) =>
      truncateUtf16(text, this.#maxInputChars),
    );
    const results: number[][] = [];
    for (let offset = 0; offset < bounded.length; offset += batchSize) {
      if (options?.signal?.aborted || this.isCircuitOpen()) return null;
      const batch = bounded.slice(offset, offset + batchSize);
      const vectors = await this.#embedBatch(
        batch,
        baseUrl,
        embeddingModel,
        apiKey,
        options,
      );
      if (!vectors) return null;
      results.push(...vectors);
    }
    return results;
  }

  /** Embeds a single search query; returns null when unavailable or timed out. */
  async embedQuery(
    query: string,
    options?: LocalRetrievalCallOptions,
  ): Promise<number[] | null> {
    const trimmed = query.trim();
    if (!trimmed) return null;
    const timeoutMs =
      options?.timeoutMs !== undefined && options.timeoutMs >= 50
        ? Math.min(this.#queryEmbedTimeoutMs, Math.trunc(options.timeoutMs))
        : this.#queryEmbedTimeoutMs;
    const vectors = await this.embedTexts([trimmed], {
      ...options,
      timeoutMs,
    });
    return vectors?.[0] ?? null;
  }

  /** Reranks candidate document passages via `/v1/rerank`; returns null on fallback. */
  async rerank(
    query: string,
    documents: readonly string[],
    topN?: number,
    options?: LocalRetrievalCallOptions,
  ): Promise<RerankResultItem[] | null> {
    if (documents.length === 0) return [];
    this.#maybeRefreshDescriptor();
    const baseUrl = this.#baseUrl;
    const rerankModel = this.#rerankModel;
    const apiKey = this.#apiKey;
    const trimmedQuery = truncateUtf16(query.trim(), this.#maxInputChars);
    if (
      !trimmedQuery ||
      !this.#enabled ||
      !baseUrl ||
      !rerankModel ||
      this.isCircuitOpen() ||
      options?.signal?.aborted
    ) {
      return null;
    }

    const effectiveTopN =
      topN !== undefined && topN > 0
        ? Math.min(Math.trunc(topN), documents.length)
        : documents.length;
    const timeoutMs =
      options?.timeoutMs !== undefined && options.timeoutMs >= 50
        ? Math.min(this.#rerankTimeoutMs, Math.trunc(options.timeoutMs))
        : this.#rerankTimeoutMs;
    const boundedDocs = documents.map((doc) =>
      truncateUtf16(doc, this.#maxRerankDocChars),
    );

    const payload = await this.#postJson<RerankResponse>(
      `${baseUrl}/v1/rerank`,
      {
        model: rerankModel,
        query: trimmedQuery,
        documents: boundedDocs,
        top_n: effectiveTopN,
      },
      timeoutMs,
      "rerank",
      apiKey,
      options,
    );
    if (!payload) return null;

    const rawItems = Array.isArray(payload.results)
      ? payload.results
      : Array.isArray(payload.data)
        ? payload.data
        : undefined;
    if (!rawItems) {
      this.#recordFailure("rerank", "invalid_response_shape");
      return null;
    }

    const seen = new Set<number>();
    const ranked: RerankResultItem[] = [];
    for (const item of rawItems) {
      const index =
        typeof item.index === "number" && Number.isInteger(item.index)
          ? item.index
          : -1;
      const rawScore =
        typeof item.relevance_score === "number"
          ? item.relevance_score
          : typeof item.score === "number"
            ? item.score
            : Number.NaN;
      if (
        index < 0 ||
        index >= documents.length ||
        seen.has(index) ||
        !Number.isFinite(rawScore)
      ) {
        continue;
      }
      seen.add(index);
      ranked.push({ index, score: rawScore });
    }
    if (ranked.length === 0) {
      this.#recordFailure("rerank", "empty_valid_results");
      return null;
    }
    ranked.sort((a, b) => b.score - a.score || a.index - b.index);
    this.#recordSuccess();
    return ranked.slice(0, effectiveTopN);
  }

  async #embedBatch(
    batch: readonly string[],
    baseUrl: string,
    embeddingModel: string,
    apiKey: string | undefined,
    options?: LocalRetrievalCallOptions,
  ): Promise<number[][] | null> {
    const timeoutMs =
      options?.timeoutMs !== undefined && options.timeoutMs >= 50
        ? Math.min(this.#embedTimeoutMs, Math.trunc(options.timeoutMs))
        : this.#embedTimeoutMs;
    const payload = await this.#postJson<OpenAIEmbeddingResponse>(
      `${baseUrl}/v1/embeddings`,
      {
        model: embeddingModel,
        input: [...batch],
        encoding_format: "float",
        dimensions: this.embeddingDimensions,
      },
      timeoutMs,
      "embeddings",
      apiKey,
      options,
    );
    if (!payload || !Array.isArray(payload.data)) {
      if (payload) this.#recordFailure("embeddings", "invalid_response_shape");
      return null;
    }
    if (payload.data.length !== batch.length) {
      this.#recordFailure("embeddings", "batch_length_mismatch");
      return null;
    }

    const ordered = new Array<number[] | undefined>(batch.length);
    for (
      let fallbackIdx = 0;
      fallbackIdx < payload.data.length;
      fallbackIdx += 1
    ) {
      const item: OpenAIEmbeddingItem = payload.data[fallbackIdx]!;
      const targetIdx =
        typeof item.index === "number" &&
        Number.isInteger(item.index) &&
        item.index >= 0 &&
        item.index < batch.length
          ? item.index
          : fallbackIdx;
      const rawEmbedding: unknown = item.embedding;
      if (!Array.isArray(rawEmbedding)) {
        this.#recordFailure("embeddings", "missing_embedding_array");
        return null;
      }
      if (rawEmbedding.length !== this.embeddingDimensions) {
        this.#recordFailure("embeddings", "embedding_dimension_mismatch");
        return null;
      }
      const vector = new Array<number>(this.embeddingDimensions);
      for (let d = 0; d < this.embeddingDimensions; d += 1) {
        const value: unknown = rawEmbedding[d];
        if (typeof value !== "number" || !Number.isFinite(value)) {
          this.#recordFailure("embeddings", "non_finite_embedding_value");
          return null;
        }
        vector[d] = value;
      }
      ordered[targetIdx] = vector;
    }
    if (ordered.some((vec) => vec === undefined)) {
      this.#recordFailure("embeddings", "incomplete_batch_indices");
      return null;
    }
    this.#recordSuccess();
    return ordered as number[][];
  }

  async #postJson<T>(
    url: string,
    body: Record<string, unknown>,
    timeoutMs: number,
    operation: "embeddings" | "rerank",
    apiKey: string | undefined,
    options?: LocalRetrievalCallOptions,
  ): Promise<T | null> {
    if (options?.signal?.aborted) return null;
    if (options?.priority === "background" && this.#inFlight > 0) {
      // Yield to any active request without penalizing the circuit breaker.
      return null;
    }
    if (this.#inFlight >= this.#maxConcurrentRequests) {
      // Protect unified memory from concurrent embedding/rerank pileups.
      return null;
    }
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      [OMLX_CACHE_STORE_HEADER]: OMLX_CACHE_STORE_OFF,
    };
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = options?.signal
      ? AbortSignal.any([options.signal, timeoutSignal])
      : timeoutSignal;
    this.#inFlight += 1;
    try {
      const response = await this.#fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        redirect: "error",
        signal,
      });
      if (!response.ok) {
        this.#recordFailure(operation, `http_${response.status}`);
        return null;
      }
      return await readBoundedJson<T>(
        response,
        MAX_LOCAL_RETRIEVAL_RESPONSE_BYTES,
      );
    } catch (error) {
      if (options?.signal?.aborted && !timeoutSignal.aborted) {
        return null;
      }
      const reason =
        error instanceof ResponseTooLargeError
          ? "response_too_large"
          : timeoutSignal.aborted ||
              (error instanceof Error && error.name === "TimeoutError")
            ? "timeout"
            : "request_failed";
      this.#recordFailure(operation, reason);
      return null;
    } finally {
      this.#inFlight = Math.max(0, this.#inFlight - 1);
    }
  }

  #recordSuccess(): void {
    this.#consecutiveFailures = 0;
    this.#circuitOpenUntil = 0;
  }

  #recordFailure(operation: "embeddings" | "rerank", reason: string): void {
    this.#consecutiveFailures += 1;
    const tripped = this.#consecutiveFailures >= this.#breakerThreshold;
    if (tripped) {
      this.#circuitOpenUntil = this.#now() + this.#breakerCooldownMs;
    }
    memoryLogger().log("warn", "memory.local_retrieval_degraded", {
      operation,
      reason,
      consecutive_failures: this.#consecutiveFailures,
      circuit_open: tripped,
    });
  }
}

/**
 * Builds a LocalRetrievalClient from environment settings or auto-discovers the
 * daemon-managed `omlx-runtime.json` v1 descriptor at
 * `MEMORY_LOCAL_OMLX_DESCRIPTOR_FILE` unless `MEMORY_LOCAL_RETRIEVAL_ENABLED`
 * is explicitly set to false/0. Returns undefined otherwise.
 */
export function createLocalRetrievalClientFromEnvironment(
  environment: NodeJS.ProcessEnv = process.env,
): LocalRetrievalClient | undefined {
  if (isExplicitlyDisabledFlag(environment.MEMORY_LOCAL_RETRIEVAL_ENABLED)) {
    return undefined;
  }
  const explicitEnabled = parseEnabledFlag(
    environment.MEMORY_LOCAL_RETRIEVAL_ENABLED,
  );
  const baseUrl = environment.MEMORY_LOCAL_RETRIEVAL_BASE_URL?.trim() ?? "";
  const descriptorFile =
    environment.MEMORY_LOCAL_OMLX_DESCRIPTOR_FILE?.trim() ?? "";
  const timeoutOverride = parseOptionalPositiveInt(
    environment.MEMORY_LOCAL_RETRIEVAL_TIMEOUT_MS,
  );
  const timeoutConfig =
    timeoutOverride !== undefined
      ? {
          embedTimeoutMs: timeoutOverride,
          queryEmbedTimeoutMs: timeoutOverride,
          rerankTimeoutMs: timeoutOverride,
        }
      : {};

  if (explicitEnabled && baseUrl) {
    const client = new LocalRetrievalClient({
      enabled: true,
      baseUrl,
      apiKey: environment.MEMORY_LOCAL_RETRIEVAL_API_KEY,
      embeddingModel: environment.MEMORY_LOCAL_EMBEDDING_MODEL,
      rerankModel: environment.MEMORY_LOCAL_RERANK_MODEL,
      ...timeoutConfig,
    });
    return client.enabled ? client : undefined;
  }

  if (descriptorFile) {
    return new LocalRetrievalClient({
      enabled: true,
      ...(baseUrl ? { baseUrl } : {}),
      descriptorFile,
      apiKey: environment.MEMORY_LOCAL_RETRIEVAL_API_KEY,
      embeddingModel: environment.MEMORY_LOCAL_EMBEDDING_MODEL,
      rerankModel: environment.MEMORY_LOCAL_RERANK_MODEL,
      ...timeoutConfig,
    });
  }

  return undefined;
}
