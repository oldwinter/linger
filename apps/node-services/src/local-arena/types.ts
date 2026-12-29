import { isIP } from "node:net";

import { errorMessage, isRecord } from "@linger/service-kit";

import { redactSensitiveText } from "../sensitive-text.js";
import {
  ArenaOmlxDescriptorCache,
  LoopbackServedModelResolver,
  resolveLoopbackOmlxTarget,
  type ResolvedLoopbackOmlxTarget,
} from "./omlx-runtime.js";

export type LocalLlmRole = "system" | "user" | "assistant";

export interface LocalLlmMessage {
  readonly role: LocalLlmRole;
  readonly content: string;
}

export type LocalLlmCacheStoreMode = "off" | "allow";

export const DEFAULT_LOCAL_OMLX_CHAT_COMPLETIONS_URL =
  "http://127.0.0.1:8000/v1/chat/completions";

export const OMLX_CACHE_STORE_HEADER = "X-oMLX-Cache-Store";

export interface LocalLlmRequest {
  readonly modelId: string;
  readonly messages: readonly LocalLlmMessage[];
  readonly maxTokens: number;
  readonly temperature?: number;
  readonly responseFormat?: "text" | "json_object";
  /**
   * Controls whether oMLX may store this request's KV prefix in cache.
   * Defaults to `"off"` so auxiliary local workloads do not evict primary
   * conversation prefixes; `"allow"` omits the header for shared-prefix reuse.
   */
  readonly cacheStore?: LocalLlmCacheStoreMode;
}

export interface LocalLlmResponse {
  readonly content: string;
  readonly modelId: string;
  readonly promptTokens?: number;
  readonly completionTokens?: number;
  readonly latencyMs: number;
}

export type LocalLlmCaller = (
  request: LocalLlmRequest,
  signal?: AbortSignal,
) => Promise<LocalLlmResponse>;

export interface LoopbackLlmCallerOptions {
  /** Base URL of the local OpenAI-compatible runtime (loopback only; defaults to managed `:8000`). */
  readonly baseUrl?: string;
  /** Optional explicit loopback chat URL override (mirrors `OmlxAvailabilitySyncOptions.loopbackLlmUrl`). */
  readonly loopbackLlmUrl?: string;
  /** Explicit URL provenance override (`"managed"` follows `omlx-runtime.json`; `"explicit"` pins the configured URL). */
  readonly urlSource?: "managed" | "explicit";
  /** Marks `baseUrl` as an explicit user-selected endpoint even when it targets default port `:8000`. */
  readonly hasExplicitUrlOverride?: boolean;
  /** Optional bearer API key for authenticated loopback runtimes (e.g. managed oMLX). */
  readonly apiKey?: string;
  /** Optional path to the daemon-managed `omlx-runtime.json` v1 descriptor. */
  readonly descriptorFile?: string;
  /** Optional environment map override (defaults to `process.env`). */
  readonly environment?: NodeJS.ProcessEnv;
  /** Optional custom fetch implementation for testing. */
  readonly fetchImpl?: typeof fetch;
  /** Optional clock override in ms for deterministic latency measurement. */
  readonly nowMs?: () => number;
  /** Per-request timeout in ms (default 120s). */
  readonly timeoutMs?: number;
  /** Maximum permitted response payload size in bytes (default 2 MiB). */
  readonly maxResponseBytes?: number;
}

const DEFAULT_LLM_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_LLM_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_JSON_EXTRACT_CHARS = 512 * 1024;
export const MAX_ARENA_HTTP_BODY_BYTES = 256 * 1024;
const MAX_ARENA_ERROR_LENGTH = 400;
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** Reports whether a string is a prototype-pollution property key. */
export function isDangerousKey(value: string): boolean {
  return DANGEROUS_KEYS.has(value);
}

/** Reports whether a string contains ASCII control characters (`0x00-0x1F` or `0x7F`). */
export function hasAsciiControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** Reports whether a string contains disallowed control bytes (allowing `\n` and `\t` for multiline prose). */
export function hasDisallowedMultilineControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (
      (code <= 0x1f && code !== 0x09 && code !== 0x0a && code !== 0x0d) ||
      code === 0x7f
    ) {
      return true;
    }
  }
  return false;
}

/** Sanitizes a short single-line label by replacing control bytes and newlines with spaces. */
export function sanitizeSingleLine(value: string, maxLength: number): string {
  let out = "";
  const trimmed = value.trim();
  for (let i = 0; i < trimmed.length && out.length < maxLength; i += 1) {
    const code = trimmed.charCodeAt(i);
    out += code <= 0x1f || code === 0x7f ? " " : trimmed[i]!;
  }
  return out.replaceAll(/\s+/gu, " ").trim();
}

const UNTRUSTED_DATA_TAG_PATTERN = /<\/?\s*untrusted_[a-z0-9_]*/giu;

/**
 * Wraps untrusted text inside explicit XML data delimiters while neutralizing
 * any embedded delimiter tags (including whitespace and cross-tag breakouts
 * across all `untrusted_*` fences) so user content cannot escape data fences.
 */
export function wrapUntrustedData(tagName: string, raw: string): string {
  const escapedTagName = tagName.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const specificTagPattern = new RegExp(`<\\/?\\s*${escapedTagName}\\b`, "giu");
  const escaped = raw
    .replaceAll(UNTRUSTED_DATA_TAG_PATTERN, (match) =>
      match.replace("<", "&lt;"),
    )
    .replaceAll(specificTagPattern, (match) => match.replace("<", "&lt;"))
    .trim();
  return `<${tagName}>\n${escaped}\n</${tagName}>`;
}

/** Validates a local model identifier (non-empty, bounded, safe chars, not a dangerous key). */
export function validateLocalModelId(raw: string, label = "modelId"): string {
  if (typeof raw !== "string") {
    throw new Error(`${label} must be a string`);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new Error(`${label} must not be empty`);
  }
  if (trimmed.length > 200) {
    throw new Error(`${label} exceeds maximum length of 200 characters`);
  }
  if (hasAsciiControlChars(trimmed)) {
    throw new Error(`${label} must not contain control characters`);
  }
  if (isDangerousKey(trimmed)) {
    throw new Error(`${label} must not use a reserved property name`);
  }
  if (trimmed.startsWith("-")) {
    throw new Error(`${label} must not start with "-"`);
  }
  return trimmed;
}

/** Validates an arena identifier (battleId, proposalId, personaId, variantId). */
export function validateArenaIdentifier(
  raw: string,
  label: string,
  maxLength = 128,
): string {
  if (typeof raw !== "string") {
    throw new Error(`${label} must be a string`);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new Error(`${label} must not be empty`);
  }
  if (trimmed.length > maxLength) {
    throw new Error(
      `${label} exceeds maximum length of ${String(maxLength)} characters`,
    );
  }
  if (hasAsciiControlChars(trimmed)) {
    throw new Error(`${label} must not contain control characters`);
  }
  if (isDangerousKey(trimmed)) {
    throw new Error(`${label} must not use a reserved property name`);
  }
  if (
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("..")
  ) {
    throw new Error(`${label} contains illegal path characters`);
  }
  return trimmed;
}

/** Sanitizes an error message before returning it over HTTP. */
export function sanitizeArenaErrorMessage(error: unknown): string {
  const redacted = redactSensitiveText(errorMessage(error));
  const cleaned = sanitizeSingleLine(redacted, MAX_ARENA_ERROR_LENGTH);
  return cleaned || "Local arena request failed";
}

export class ArenaPayloadTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(
      `Request body exceeds maximum allowed size of ${String(maxBytes)} bytes`,
    );
    this.name = "ArenaPayloadTooLargeError";
  }
}

export class LocalChatRuntimeUnavailableError extends Error {
  readonly code = "local_chat_runtime_unavailable";
  readonly descriptorProvider: string;

  constructor(descriptorProvider: string) {
    super(
      `Local chat model runtime is unavailable while runtime descriptor provider is "${descriptorProvider}"`,
    );
    this.name = "LocalChatRuntimeUnavailableError";
    this.descriptorProvider = descriptorProvider;
  }
}

/** Reads an HTTP request body as UTF-8 text while enforcing a hard byte limit. */
export async function readBoundedArenaText(
  request: Request,
  maxBytes: number = MAX_ARENA_HTTP_BODY_BYTES,
): Promise<string> {
  const declared = request.headers.get("content-length");
  if (declared !== null) {
    const parsedLen = Number(declared);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      throw new ArenaPayloadTooLargeError(maxBytes);
    }
  }
  if (!request.body) {
    return "";
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new ArenaPayloadTooLargeError(maxBytes);
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, totalBytes).toString("utf8");
}

/** Reads and parses a JSON HTTP request body while enforcing a hard byte limit. */
export async function readBoundedArenaJson(
  request: Request,
  maxBytes: number = MAX_ARENA_HTTP_BODY_BYTES,
): Promise<unknown> {
  const text = await readBoundedArenaText(request, maxBytes);
  if (text.trim().length === 0) {
    throw new SyntaxError("Empty JSON request body");
  }
  return JSON.parse(text) as unknown;
}

function stripIpv6Brackets(hostname: string): string {
  if (hostname.startsWith("[") && hostname.endsWith("]")) {
    return hostname.slice(1, -1);
  }
  return hostname;
}

function isIpv4Loopback(host: string): boolean {
  if (isIP(host) !== 4) return false;
  const parts = host.split(".");
  return parts.length === 4 && Number(parts[0]) === 127;
}

function isIpv6Loopback(host: string): boolean {
  const unbracketed = stripIpv6Brackets(host).toLowerCase();
  if (isIP(unbracketed) !== 6 || unbracketed.includes(".")) return false;
  if (unbracketed === "::1") return true;
  const halves = unbracketed.split("::");
  if (halves.length > 2) return false;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return false;
  if (halves.length === 2 && missing < 0) return false;
  const full = [
    ...left,
    ...Array.from({ length: Math.max(0, missing) }, () => "0"),
    ...right,
  ];
  if (full.length !== 8) return false;
  for (let i = 0; i < 7; i += 1) {
    if (Number.parseInt(full[i] ?? "", 16) !== 0) return false;
  }
  return Number.parseInt(full[7] ?? "", 16) === 1;
}

/**
 * Ensures a model endpoint points strictly to loopback so local arena workloads
 * never accidentally incur paid remote API calls or leak private notes.
 */
export function assertLoopbackUrl(rawUrl: string): URL {
  if (
    typeof rawUrl !== "string" ||
    rawUrl.trim().length === 0 ||
    rawUrl.includes("\\") ||
    hasAsciiControlChars(rawUrl)
  ) {
    throw new Error("Invalid local model endpoint URL");
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid local model endpoint URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Local model endpoint must use http or https protocol, got ${parsed.protocol}`,
    );
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error("Local model endpoint must not embed credentials");
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    throw new Error(
      "Local model endpoint must not include query parameters or fragments",
    );
  }
  if (parsed.port !== "") {
    const portNum = Number(parsed.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      throw new Error("Local model endpoint specifies an invalid port");
    }
  }
  const hostname = parsed.hostname.toLowerCase();
  const isLoopback =
    hostname === "localhost" ||
    isIpv4Loopback(hostname) ||
    isIpv6Loopback(hostname);
  if (!isLoopback) {
    throw new Error(
      `Local arena refuses non-loopback endpoint host "${parsed.hostname}"`,
    );
  }
  return parsed;
}

/**
 * Validates that a local LLM endpoint is strictly loopback and normalizes base
 * URLs (`http://127.0.0.1:8000`, `http://127.0.0.1:8000/v1`) to an explicit
 * OpenAI-compatible `/v1/chat/completions` URL while keeping URLs that already
 * end in `/chat/completions` intact.
 */
export function normalizeLoopbackChatCompletionsUrl(rawUrl: string): URL {
  const parsed = assertLoopbackUrl(rawUrl);
  const trimmedPath = parsed.pathname.replace(/\/+$/u, "");
  const normalizedPath = trimmedPath.endsWith("/chat/completions")
    ? trimmedPath
    : trimmedPath.endsWith("/v1")
      ? `${trimmedPath}/chat/completions`
      : `${trimmedPath}/v1/chat/completions`;
  return new URL(`${parsed.origin}${normalizedPath}`);
}

/**
 * Rough token estimator used when a local runtime omits token usage fields,
 * keeping budget enforcement deterministic without external tokenizer deps.
 */
export function estimateTokenCount(text: string): number {
  const trimmed = text.trim();
  if (trimmed.length === 0) return 0;
  return Math.max(1, Math.ceil(trimmed.length / 4));
}

function readOptionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

async function readBoundedResponseJson(
  response: Response,
  maxBytes: number,
): Promise<unknown> {
  const declared = response.headers.get("content-length");
  if (declared !== null) {
    const parsedLen = Number(declared);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(
        `Local model runtime response exceeds maximum size of ${String(maxBytes)} bytes`,
      );
    }
  }
  if (!response.body) {
    const raw = await response.text();
    if (Buffer.byteLength(raw, "utf8") > maxBytes) {
      throw new Error(
        `Local model runtime response exceeds maximum size of ${String(maxBytes)} bytes`,
      );
    }
    return JSON.parse(raw) as unknown;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new Error(
            `Local model runtime response exceeds maximum size of ${String(maxBytes)} bytes`,
          );
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  const text = Buffer.concat(chunks, totalBytes).toString("utf8");
  return JSON.parse(text) as unknown;
}

function resolveCallerEndpointConfig(
  options: LoopbackLlmCallerOptions,
  env: NodeJS.ProcessEnv,
): {
  readonly configuredEndpointUrl: URL;
  readonly hasExplicitUrlOverride: boolean;
} {
  if (options.loopbackLlmUrl !== undefined) {
    return {
      configuredEndpointUrl: normalizeLoopbackChatCompletionsUrl(
        options.loopbackLlmUrl,
      ),
      hasExplicitUrlOverride:
        options.hasExplicitUrlOverride ??
        Boolean(options.loopbackLlmUrl.trim()),
    };
  }
  if (options.baseUrl !== undefined) {
    return {
      configuredEndpointUrl: normalizeLoopbackChatCompletionsUrl(
        options.baseUrl,
      ),
      hasExplicitUrlOverride: options.hasExplicitUrlOverride ?? false,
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
        configuredEndpointUrl: normalizeLoopbackChatCompletionsUrl(candidate),
        hasExplicitUrlOverride: options.hasExplicitUrlOverride ?? true,
      };
    } catch {
      // Ignore non-loopback env values and continue fallback chain.
    }
  }
  return {
    configuredEndpointUrl: normalizeLoopbackChatCompletionsUrl(
      DEFAULT_LOCAL_OMLX_CHAT_COMPLETIONS_URL,
    ),
    hasExplicitUrlOverride: options.hasExplicitUrlOverride ?? false,
  };
}

/**
 * Creates a pluggable OpenAI-compatible local LLM caller locked to loopback,
 * with redirects disabled, per-request timeout, and bounded response reading.
 */
export function createLoopbackLlmCaller(
  options: LoopbackLlmCallerOptions,
): LocalLlmCaller {
  const env = options.environment ?? process.env;
  const { configuredEndpointUrl, hasExplicitUrlOverride } =
    resolveCallerEndpointConfig(options, env);
  const fetchImpl = options.fetchImpl ?? fetch;
  const nowMs = options.nowMs ?? (() => Date.now());
  const descriptorCache = new ArenaOmlxDescriptorCache({
    assertLoopback: assertLoopbackUrl,
    nowMs,
  });
  const modelResolver = new LoopbackServedModelResolver(nowMs);
  let lastDescriptorGeneration = descriptorCache.generation;
  const timeoutMs =
    options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs)
      ? Math.min(10 * 60 * 1000, Math.max(50, Math.trunc(options.timeoutMs)))
      : DEFAULT_LLM_TIMEOUT_MS;
  const maxResponseBytes =
    options.maxResponseBytes !== undefined &&
    Number.isFinite(options.maxResponseBytes)
      ? Math.min(
          16 * 1024 * 1024,
          Math.max(1024, Math.trunc(options.maxResponseBytes)),
        )
      : DEFAULT_MAX_LLM_RESPONSE_BYTES;

  return async function callLoopbackLlm(
    request: LocalLlmRequest,
    signal?: AbortSignal,
  ): Promise<LocalLlmResponse> {
    throwIfAborted(signal);

    const requestController = new AbortController();
    const onExternalAbort = (): void => {
      requestController.abort(
        signal?.reason ?? new DOMException("Aborted", "AbortError"),
      );
    };
    if (signal) {
      signal.addEventListener("abort", onExternalAbort, { once: true });
    }
    const timer = setTimeout(() => {
      requestController.abort(
        new Error(`Local model runtime timed out after ${String(timeoutMs)}ms`),
      );
    }, timeoutMs);
    timer.unref?.();

    const startedAt = nowMs();

    try {
      const readTarget = (
        forceRevalidate: boolean,
      ): ResolvedLoopbackOmlxTarget => {
        const target = resolveLoopbackOmlxTarget({
          configuredUrl: configuredEndpointUrl,
          defaultUrl: DEFAULT_LOCAL_OMLX_CHAT_COMPLETIONS_URL,
          urlSource: options.urlSource,
          hasExplicitUrlOverride,
          forceRevalidate,
          explicitApiKey: options.apiKey,
          descriptorFile: options.descriptorFile,
          environment: options.environment,
          cache: descriptorCache,
          assertLoopback: assertLoopbackUrl,
          normalizeChatUrl: normalizeLoopbackChatCompletionsUrl,
        });
        if (target.descriptorGeneration !== lastDescriptorGeneration) {
          lastDescriptorGeneration = target.descriptorGeneration;
          modelResolver.clear();
        }
        return target;
      };

      const revalidateRuntime = (
        forceRevalidate: boolean,
      ): ResolvedLoopbackOmlxTarget => {
        const target = readTarget(forceRevalidate);
        if (target.nonChatDescriptorProvider) {
          modelResolver.clear();
          throw new LocalChatRuntimeUnavailableError(
            target.nonChatDescriptorProvider,
          );
        }
        return target;
      };

      const isGenerationCurrent = (generation: number): boolean => {
        const latest = readTarget(true);
        return (
          !latest.nonChatDescriptorProvider &&
          latest.descriptorGeneration === generation
        );
      };

      let runtime = revalidateRuntime(false);

      let resolvedModelId = await modelResolver.resolveModelId({
        requestedModelId: request.modelId,
        endpointUrl: runtime.endpointUrl,
        apiKey: runtime.apiKey,
        descriptorChatModel: runtime.chatModel,
        descriptorGeneration: runtime.descriptorGeneration,
        fetchImpl,
        cacheStoreHeader: OMLX_CACHE_STORE_HEADER,
        beforeProbe: () => {
          revalidateRuntime(true);
        },
        isGenerationCurrent,
        signal: requestController.signal,
      });

      const postDiscoveryRuntime = revalidateRuntime(true);
      if (
        postDiscoveryRuntime.descriptorGeneration !==
        runtime.descriptorGeneration
      ) {
        runtime = postDiscoveryRuntime;
        resolvedModelId = await modelResolver.resolveModelId({
          requestedModelId: request.modelId,
          endpointUrl: runtime.endpointUrl,
          apiKey: runtime.apiKey,
          descriptorChatModel: runtime.chatModel,
          descriptorGeneration: runtime.descriptorGeneration,
          fetchImpl,
          cacheStoreHeader: OMLX_CACHE_STORE_HEADER,
          beforeProbe: () => {
            revalidateRuntime(true);
          },
          isGenerationCurrent,
          signal: requestController.signal,
        });
        runtime = revalidateRuntime(true);
      } else {
        runtime = postDiscoveryRuntime;
      }

      const buildHeaders = (
        activeRuntime: ResolvedLoopbackOmlxTarget,
      ): Record<string, string> => {
        const headers: Record<string, string> = {
          "content-type": "application/json",
        };
        if (activeRuntime.apiKey) {
          headers.authorization = `Bearer ${activeRuntime.apiKey}`;
        }
        if (request.cacheStore !== "allow") {
          headers[OMLX_CACHE_STORE_HEADER] = "off";
        }
        return headers;
      };

      const sendRequest = async (
        modelToSend: string,
        activeRuntime: ResolvedLoopbackOmlxTarget,
      ): Promise<Response> => {
        const body: Record<string, unknown> = {
          model: modelToSend,
          messages: request.messages,
          max_tokens: request.maxTokens,
          stream: false,
        };
        if (request.temperature !== undefined) {
          body.temperature = request.temperature;
        }
        if (request.responseFormat === "json_object") {
          body.response_format = { type: "json_object" };
        }
        return fetchImpl(activeRuntime.endpointUrl, {
          method: "POST",
          headers: buildHeaders(activeRuntime),
          body: JSON.stringify(body),
          redirect: "error",
          signal: requestController.signal,
        });
      };

      let effectiveModelId = resolvedModelId;
      let response = await sendRequest(effectiveModelId, runtime);

      // Self-heal once if oMLX rejects a wire/alias model ID with 400/404 by
      // probing /v1/models with Bearer auth to locate its exact servedID.
      if (response.status === 400 || response.status === 404) {
        try {
          runtime = revalidateRuntime(true);
        } catch (error) {
          await response.body?.cancel().catch(() => undefined);
          throw error;
        }
        modelResolver.invalidate(
          runtime.endpointUrl,
          runtime.descriptorGeneration,
        );
        const retriedModelId = await modelResolver.resolveModelId({
          requestedModelId: request.modelId,
          endpointUrl: runtime.endpointUrl,
          apiKey: runtime.apiKey,
          descriptorChatModel: runtime.chatModel,
          descriptorGeneration: runtime.descriptorGeneration,
          fetchImpl,
          cacheStoreHeader: OMLX_CACHE_STORE_HEADER,
          forceProbe: true,
          beforeProbe: () => {
            revalidateRuntime(true);
          },
          isGenerationCurrent,
          signal: requestController.signal,
        });
        try {
          runtime = revalidateRuntime(true);
        } catch (error) {
          await response.body?.cancel().catch(() => undefined);
          throw error;
        }
        if (retriedModelId !== effectiveModelId) {
          await response.body?.cancel().catch(() => undefined);
          effectiveModelId = retriedModelId;
          response = await sendRequest(effectiveModelId, runtime);
        }
      }

      if (
        response.type === "opaqueredirect" ||
        (response.status >= 300 && response.status < 400)
      ) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(
          `Local model runtime attempted an HTTP redirect (${String(response.status)}), which is blocked for loopback-only traffic`,
        );
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(
          `Local model runtime returned HTTP ${String(response.status)} for model ${effectiveModelId}`,
        );
      }

      const payload: unknown = await readBoundedResponseJson(
        response,
        maxResponseBytes,
      );
      if (!isRecord(payload) || !Array.isArray(payload.choices)) {
        throw new Error(
          "Local model runtime returned malformed chat completion",
        );
      }
      const firstChoice = payload.choices[0];
      if (!isRecord(firstChoice) || !isRecord(firstChoice.message)) {
        throw new Error(
          "Local model runtime returned empty completion choices",
        );
      }
      const rawContent = firstChoice.message.content;
      const content = typeof rawContent === "string" ? rawContent : "";
      const usage = isRecord(payload.usage) ? payload.usage : undefined;
      const latencyMs = Math.max(0, nowMs() - startedAt);

      return {
        content,
        modelId:
          typeof payload.model === "string" && payload.model.length > 0
            ? payload.model
            : effectiveModelId,
        promptTokens: readOptionalNumber(usage?.prompt_tokens),
        completionTokens: readOptionalNumber(usage?.completion_tokens),
        latencyMs,
      };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onExternalAbort);
    }
  };
}

/**
 * Extracts a JSON object from raw model output, tolerating markdown code fences
 * using linear scanning to prevent regex backtracking on large outputs.
 */
export function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.slice(0, MAX_JSON_EXTRACT_CHARS).trim();
  if (trimmed.length === 0) return null;

  const candidates: string[] = [trimmed];
  const fenceStart = trimmed.indexOf("```");
  if (fenceStart >= 0) {
    const afterStart = trimmed.indexOf("\n", fenceStart + 3);
    const bodyStart = afterStart >= 0 ? afterStart + 1 : fenceStart + 3;
    const fenceEnd = trimmed.indexOf("```", bodyStart);
    if (fenceEnd > bodyStart) {
      const inside = trimmed.slice(bodyStart, fenceEnd).trim();
      if (inside.length > 0) {
        candidates.unshift(inside);
      }
    }
  }
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }

  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (isRecord(parsed)) {
        return parsed;
      }
    } catch {
      // Try next extraction candidate.
    }
  }
  return null;
}

/**
 * Normalizes an AbortSignal check into a standard Error throw.
 */
export function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error) {
    throw signal.reason;
  }
  const error = new Error("Operation aborted");
  error.name = "AbortError";
  throw error;
}
