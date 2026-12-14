import { isIP } from "node:net";

import { createJsonLogger, type JsonLogger } from "@linger/service-kit/node";

export type VoiceCompanionErrorCode =
  | "invalid_input"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "resource_exhausted"
  | "path_traversal_rejected"
  | "privacy_non_loopback_endpoint"
  | "reference_audio_invalid_wav"
  | "reference_audio_duration_out_of_range"
  | "reference_audio_too_quiet"
  | "reference_audio_clipped"
  | "reference_audio_low_snr"
  | "reference_audio_unavailable"
  | "local_asr_failed"
  | "local_tts_failed"
  | "local_llm_failed"
  | "invalid_playback_transition";

export interface VoiceCompanionErrorOptions {
  readonly code: VoiceCompanionErrorCode;
  readonly message: string;
  readonly statusCode?: number;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly cause?: unknown;
}

const defaultStatusByCode: Readonly<Record<VoiceCompanionErrorCode, number>> = {
  invalid_input: 400,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  resource_exhausted: 429,
  path_traversal_rejected: 400,
  privacy_non_loopback_endpoint: 403,
  reference_audio_invalid_wav: 400,
  reference_audio_duration_out_of_range: 400,
  reference_audio_too_quiet: 400,
  reference_audio_clipped: 400,
  reference_audio_low_snr: 400,
  reference_audio_unavailable: 422,
  local_asr_failed: 503,
  local_tts_failed: 502,
  local_llm_failed: 502,
  invalid_playback_transition: 409,
};

/**
 * Structured domain error raised by local voice companion modules.
 * Codes are lower snake_case so HTTP facades can emit Linger's standard error envelope.
 */
export class VoiceCompanionError extends Error {
  readonly code: VoiceCompanionErrorCode;
  readonly statusCode: number;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(options: VoiceCompanionErrorOptions) {
    super(
      options.message,
      options.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.name = "VoiceCompanionError";
    this.code = options.code;
    this.statusCode = options.statusCode ?? defaultStatusByCode[options.code];
    this.details = options.details;
  }
}

export interface LoopbackValidationOptions {
  readonly label?: string;
  readonly allowedProtocols?: readonly string[];
}

const DEFAULT_HTTP_PROTOCOLS: readonly string[] = ["http:", "https:"];
const RAW_PORT_PATTERN = /^[1-9]\d{0,4}$/u;
const DANGEROUS_JSON_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);
const BEARER_SECRET_PATTERN = /\bBearer\s+[^\s"',;)]+/giu;
const JWT_TOKEN_PATTERN =
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/gu;
const SENSITIVE_QUERY_PARAM_PATTERN =
  /([?&](?:access_token|token|api_key|apikey|secret|password|key)=)[^&#\s"']+/giu;

/** Reports whether a string contains ASCII control characters (0x00-0x1F or 0x7F). */
export function hasAsciiControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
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
  if (parts.length !== 4) return false;
  return Number(parts[0]) === 127;
}

function isIpv6Loopback(host: string): boolean {
  const unbracketed = stripIpv6Brackets(host).toLowerCase();
  if (isIP(unbracketed) !== 6) return false;
  // Standard loopback ::1 or its fully expanded 0:...:1 form.
  if (unbracketed === "::1") return true;
  const normalizedGroups = expandIpv6(unbracketed);
  if (!normalizedGroups) return false;
  for (let i = 0; i < 7; i += 1) {
    if (normalizedGroups[i] !== 0) return false;
  }
  return normalizedGroups[7] === 1;
}

function expandIpv6(address: string): number[] | null {
  if (address.includes(".")) {
    // Reject IPv4-mapped IPv6 variants like ::ffff:192.168.1.1; callers
    // should address loopback directly as 127.0.0.1 or ::1.
    return null;
  }
  const halves = address.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 0) return null;
  const full = [
    ...left,
    ...Array.from({ length: Math.max(0, missing) }, () => "0"),
    ...right,
  ];
  if (full.length !== 8) return null;
  const parsed: number[] = [];
  for (const group of full) {
    if (!/^[0-9a-f]{1,4}$/u.test(group)) return null;
    parsed.push(Number.parseInt(group, 16));
  }
  return parsed;
}

/**
 * Returns true strictly when `hostname` addresses the local loopback interface
 * (`localhost`, `127.0.0.0/8`, or `::1`). Wildcard binds (`0.0.0.0`), RFC1918
 * LAN addresses, link-local hosts, and public domains all return false.
 */
export function isLoopbackHostname(hostname: string): boolean {
  const lowered = hostname.trim().toLowerCase();
  if (!lowered) return false;
  if (lowered === "localhost") return true;
  return isIpv4Loopback(lowered) || isIpv6Loopback(lowered);
}

/**
 * Validates that an endpoint URL targets a loopback address over an allowed
 * protocol, rejecting any remote, LAN, credentialed, query/fragment-injected,
 * or malformed destination before network I/O occurs.
 */
export function assertLoopbackEndpoint(
  endpointUrl: string,
  options: LoopbackValidationOptions = {},
): URL {
  const label = options.label ?? "local endpoint";
  const allowedProtocols = options.allowedProtocols ?? DEFAULT_HTTP_PROTOCOLS;
  if (
    typeof endpointUrl !== "string" ||
    endpointUrl.trim() === "" ||
    endpointUrl.includes("\\") ||
    hasAsciiControlChars(endpointUrl)
  ) {
    throw new VoiceCompanionError({
      code: "privacy_non_loopback_endpoint",
      message: `${label} must be a valid loopback URL.`,
      details: { label },
    });
  }
  let parsed: URL;
  try {
    parsed = new URL(endpointUrl);
  } catch (cause) {
    throw new VoiceCompanionError({
      code: "privacy_non_loopback_endpoint",
      message: `${label} must be a valid loopback URL.`,
      details: { label },
      cause,
    });
  }

  if (!allowedProtocols.includes(parsed.protocol)) {
    throw new VoiceCompanionError({
      code: "privacy_non_loopback_endpoint",
      message: `${label} protocol "${parsed.protocol}" is not permitted for local companion traffic.`,
      details: { label, protocol: parsed.protocol },
    });
  }

  if (parsed.username !== "" || parsed.password !== "") {
    throw new VoiceCompanionError({
      code: "privacy_non_loopback_endpoint",
      message: `${label} must not embed credentials in the URL.`,
      details: { label },
    });
  }

  if (parsed.search !== "" || parsed.hash !== "") {
    throw new VoiceCompanionError({
      code: "privacy_non_loopback_endpoint",
      message: `${label} must not include query parameters or fragments.`,
      details: { label },
    });
  }

  if (parsed.port !== "") {
    const portNum = Number(parsed.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      throw new VoiceCompanionError({
        code: "privacy_non_loopback_endpoint",
        message: `${label} specifies an invalid port.`,
        details: { label },
      });
    }
  }

  if (!isLoopbackHostname(parsed.hostname)) {
    throw new VoiceCompanionError({
      code: "privacy_non_loopback_endpoint",
      message: `${label} must target a loopback address (localhost, 127.0.0.1, or ::1); remote host "${parsed.hostname}" is blocked.`,
      details: { label, hostname: parsed.hostname },
    });
  }

  return parsed;
}

/**
 * Validates that an OpenAI-compatible local LLM endpoint targets loopback and
 * normalizes base URLs (`http://127.0.0.1:8000` or `http://127.0.0.1:8000/v1`)
 * cleanly to `/v1/chat/completions` while leaving URLs already ending in
 * `/chat/completions` unchanged.
 */
export function normalizeLoopbackChatCompletionsUrl(
  endpointUrl: string,
  options: LoopbackValidationOptions = {},
): string {
  const validated = assertLoopbackEndpoint(endpointUrl, options);
  const trimmedPath = validated.pathname.replace(/\/+$/u, "");
  const normalizedPath = trimmedPath.endsWith("/chat/completions")
    ? trimmedPath
    : trimmedPath.endsWith("/v1")
      ? `${trimmedPath}/chat/completions`
      : `${trimmedPath}/v1/chat/completions`;
  return `${validated.origin}${normalizedPath}`;
}

/**
 * Validates that an OpenAI-compatible local LLM endpoint targets loopback and
 * derives its sibling `/v1/models` discovery URL from a base URL, `/v1` path,
 * or `/v1/chat/completions` endpoint.
 */
export function normalizeLoopbackModelsUrl(
  endpointUrl: string,
  options: LoopbackValidationOptions = {},
): string {
  const validated = assertLoopbackEndpoint(endpointUrl, options);
  const trimmedPath = validated.pathname.replace(/\/+$/u, "");
  const normalizedPath = trimmedPath.endsWith("/chat/completions")
    ? `${trimmedPath.slice(0, -"/chat/completions".length)}/models`
    : trimmedPath.endsWith("/models")
      ? trimmedPath
      : trimmedPath.endsWith("/v1")
        ? `${trimmedPath}/models`
        : `${trimmedPath}/v1/models`;
  return `${validated.origin}${normalizedPath}`;
}

/**
 * Validates an incoming HTTP `Host` header against strict loopback hostnames
 * (`localhost`, `127.0.0.0/8`, or `[::1]`) with an optional valid port to
 * block browser DNS rebinding attacks.
 */
export function isLoopbackHostHeader(
  hostHeader: string | readonly string[] | undefined,
): boolean {
  if (typeof hostHeader !== "string") return false;
  if (
    hostHeader.length === 0 ||
    hostHeader.length > 256 ||
    hostHeader !== hostHeader.trim() ||
    hasAsciiControlChars(hostHeader) ||
    /[\s/@?#,\\]/u.test(hostHeader)
  ) {
    return false;
  }

  let rawHost: string;
  let rawPort: string | undefined;
  if (hostHeader.startsWith("[")) {
    const closingBracket = hostHeader.indexOf("]");
    if (closingBracket < 2) return false;
    rawHost = hostHeader.slice(0, closingBracket + 1);
    const remainder = hostHeader.slice(closingBracket + 1);
    if (remainder.length > 0) {
      if (!remainder.startsWith(":")) return false;
      rawPort = remainder.slice(1);
    }
  } else {
    const colonIdx = hostHeader.indexOf(":");
    if (colonIdx >= 0) {
      if (hostHeader.indexOf(":", colonIdx + 1) >= 0) return false;
      rawHost = hostHeader.slice(0, colonIdx);
      rawPort = hostHeader.slice(colonIdx + 1);
    } else {
      rawHost = hostHeader;
    }
  }

  if (rawPort !== undefined) {
    if (!RAW_PORT_PATTERN.test(rawPort)) return false;
    const portNum = Number(rawPort);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      return false;
    }
  }

  if (!isLoopbackHostname(rawHost)) return false;

  let parsed: URL;
  try {
    parsed = new URL(`http://${hostHeader}`);
  } catch {
    return false;
  }
  if (
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.pathname !== "/" ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    return false;
  }
  return isLoopbackHostname(parsed.hostname);
}

/**
 * Validates an incoming HTTP `Origin` header as a strict loopback HTTP(S)
 * origin, rejecting `null`, remote origins, and malformed values.
 */
export function isLoopbackOriginHeader(
  originHeader: string | readonly string[] | undefined,
): boolean {
  if (typeof originHeader !== "string") return false;
  const raw = originHeader.trim();
  if (
    !raw ||
    raw !== originHeader ||
    raw.toLowerCase() === "null" ||
    raw.includes("\\") ||
    hasAsciiControlChars(raw)
  ) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }
  if (
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.pathname !== "/" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    parsed.origin !== raw
  ) {
    return false;
  }
  if (parsed.port !== "") {
    const portNum = Number(parsed.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      return false;
    }
  }
  return isLoopbackHostname(parsed.hostname);
}

/**
 * Parses JSON while rejecting prototype-pollution keys (`__proto__`,
 * `constructor`, `prototype`) at any object nesting depth.
 */
export function parseSafeJson(
  raw: string,
  errorOptions?: {
    readonly code?: VoiceCompanionErrorCode;
    readonly message?: string;
    readonly statusCode?: number;
  },
): unknown {
  try {
    return JSON.parse(raw, (key, value: unknown) => {
      if (DANGEROUS_JSON_KEYS.has(key)) {
        throw new VoiceCompanionError({
          code: errorOptions?.code ?? "invalid_input",
          statusCode: errorOptions?.statusCode,
          message: `Disallowed property name "${key}" in JSON payload.`,
        });
      }
      return value;
    });
  } catch (cause) {
    if (cause instanceof VoiceCompanionError) {
      throw cause;
    }
    throw new VoiceCompanionError({
      code: errorOptions?.code ?? "invalid_input",
      statusCode: errorOptions?.statusCode,
      message: errorOptions?.message ?? "Payload must be valid JSON.",
      cause,
    });
  }
}

/**
 * Redacts Bearer credentials, JWT tokens, sensitive query parameters, and
 * explicit secret strings from error objects before logging.
 */
export function sanitizeErrorForLog(
  error: unknown,
  secrets: readonly (string | undefined)[] = [],
): Record<string, unknown> {
  const redact = (input: string): string => {
    let output = input
      .replace(BEARER_SECRET_PATTERN, "Bearer [REDACTED]")
      .replace(JWT_TOKEN_PATTERN, "[REDACTED_JWT]")
      .replace(SENSITIVE_QUERY_PARAM_PATTERN, "$1[REDACTED]");
    for (const secret of secrets) {
      if (secret && secret.length > 0) {
        output = output.split(secret).join("[REDACTED]");
      }
    }
    return output.length > 512 ? `${output.slice(0, 509)}...` : output;
  };
  if (error instanceof Error) {
    const record: Record<string, unknown> = {
      name: error.name,
      message: redact(error.message),
    };
    const code = (error as NodeJS.ErrnoException).code;
    if (typeof code === "string" && code.length > 0) {
      record.code = code;
    }
    return record;
  }
  if (typeof error === "string") {
    return { message: redact(error) };
  }
  if (error && typeof error === "object") {
    const source = error as Record<string, unknown>;
    const record: Record<string, unknown> = {};
    if (typeof source.code === "string" || typeof source.code === "number") {
      record.code = source.code;
    }
    if (typeof source.message === "string") {
      record.message = redact(source.message);
    }
    if (Object.keys(record).length > 0) {
      return record;
    }
  }
  return { message: redact(String(error)) };
}

export interface LoopbackFetchOptions {
  readonly url: string;
  readonly label: string;
  readonly errorCode:
    | "local_asr_failed"
    | "local_tts_failed"
    | "local_llm_failed";
  readonly failureStatusCode?: number;
  readonly init: Omit<RequestInit, "redirect" | "signal">;
  readonly fetchImpl: typeof fetch;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
  readonly callerSignal?: AbortSignal;
  readonly onUnreachable?: (endpointHost: string, cause: unknown) => void;
}

export interface LoopbackFetchBufferResult {
  readonly response: Response;
  readonly body: Buffer;
}

/**
 * Reads a `Response` body into a `Buffer` while enforcing a strict maximum
 * decoded byte limit both from `Content-Length` and while streaming chunks.
 */
export async function readResponseBufferWithLimit(
  response: Response,
  maxBytes: number,
  options: {
    readonly errorCode: VoiceCompanionErrorCode;
    readonly statusCode?: number;
    readonly label: string;
    readonly signal?: AbortSignal;
  },
): Promise<Buffer> {
  options.signal?.throwIfAborted();
  const declaredLengthHeader = response.headers.get("content-length");
  if (declaredLengthHeader !== null) {
    const declaredLength = Number(declaredLengthHeader.trim());
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new VoiceCompanionError({
        code: options.errorCode,
        statusCode: options.statusCode,
        message: `${options.label} response exceeded the ${maxBytes} byte limit.`,
      });
    }
  }

  if (response.body) {
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const readChunk = async (): Promise<
      ReadableStreamReadResult<Uint8Array>
    > => {
      if (!options.signal) {
        return reader.read();
      }
      options.signal.throwIfAborted();
      let onAbort: (() => void) | undefined;
      const abortPromise = new Promise<never>((_resolve, reject) => {
        onAbort = () => {
          void reader.cancel().catch(() => undefined);
          reject(options.signal?.reason ?? new Error("Request aborted"));
        };
        options.signal?.addEventListener("abort", onAbort, { once: true });
      });
      try {
        return await Promise.race([reader.read(), abortPromise]);
      } finally {
        if (onAbort) {
          options.signal.removeEventListener("abort", onAbort);
        }
      }
    };
    try {
      while (true) {
        const { done, value } = await readChunk();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new VoiceCompanionError({
            code: options.errorCode,
            statusCode: options.statusCode,
            message: `${options.label} response exceeded the ${maxBytes} byte limit.`,
          });
        }
        chunks.push(
          Buffer.from(value.buffer, value.byteOffset, value.byteLength),
        );
      }
      return Buffer.concat(chunks, totalBytes);
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Ignore if reader already released.
      }
    }
  }

  const raw = Buffer.from(await response.arrayBuffer());
  options.signal?.throwIfAborted();
  if (raw.byteLength > maxBytes) {
    throw new VoiceCompanionError({
      code: options.errorCode,
      statusCode: options.statusCode,
      message: `${options.label} response exceeded the ${maxBytes} byte limit.`,
    });
  }
  return raw;
}

function isRedirectFetchError(error: unknown): boolean {
  let cursor: unknown = error;
  for (let depth = 0; depth < 4 && cursor !== undefined; depth += 1) {
    if (cursor instanceof Error) {
      const msg = cursor.message.toLowerCase();
      if (msg.includes("redirect")) {
        return true;
      }
      cursor = cursor.cause;
      continue;
    }
    break;
  }
  return false;
}

/**
 * Executes a loopback-only HTTP request with `redirect: "error"`, explicit
 * 3xx redirect blocking (anti-SSRF), a full-lifecycle timeout covering both
 * headers and response body streaming, and a hard response byte cap.
 */
export async function fetchLoopbackWithLimit(
  options: LoopbackFetchOptions,
): Promise<LoopbackFetchBufferResult> {
  const validated = assertLoopbackEndpoint(options.url, {
    label: options.label,
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);
  timer.unref?.();
  const onCallerAbort = (): void => controller.abort();
  if (options.callerSignal?.aborted) {
    controller.abort();
  } else {
    options.callerSignal?.addEventListener("abort", onCallerAbort, {
      once: true,
    });
  }

  try {
    let response: Response;
    try {
      response = await options.fetchImpl(options.url, {
        ...options.init,
        redirect: "error",
        signal: controller.signal,
      });
    } catch (cause) {
      if (isRedirectFetchError(cause)) {
        throw new VoiceCompanionError({
          code: "privacy_non_loopback_endpoint",
          message: `${options.label} attempted an HTTP redirect, which is blocked for loopback-only traffic.`,
          details: { label: options.label },
          cause,
        });
      }
      options.onUnreachable?.(validated.host, cause);
      throw new VoiceCompanionError({
        code: options.errorCode,
        statusCode: options.failureStatusCode,
        message: `Failed to reach loopback ${options.label}.`,
        cause,
      });
    }

    if (
      response.type === "opaqueredirect" ||
      (response.status >= 300 && response.status < 400)
    ) {
      await response.body?.cancel().catch(() => undefined);
      throw new VoiceCompanionError({
        code: "privacy_non_loopback_endpoint",
        message: `${options.label} attempted an HTTP redirect (${response.status}), which is blocked for loopback-only traffic.`,
        details: { label: options.label, status: response.status },
      });
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { response, body: Buffer.alloc(0) };
    }

    const body = await readResponseBufferWithLimit(
      response,
      options.maxResponseBytes,
      {
        errorCode: options.errorCode,
        statusCode: options.failureStatusCode,
        label: options.label,
        signal: controller.signal,
      },
    );
    return { response, body };
  } catch (error) {
    if (error instanceof VoiceCompanionError) {
      throw error;
    }
    throw new VoiceCompanionError({
      code: options.errorCode,
      statusCode: options.failureStatusCode,
      message: `Failed while reading response from loopback ${options.label}.`,
      cause: error,
    });
  } finally {
    clearTimeout(timer);
    options.callerSignal?.removeEventListener("abort", onCallerAbort);
  }
}

/** Reports whether `endpointUrl` passes loopback-only endpoint validation. */
export function isLoopbackEndpoint(
  endpointUrl: string,
  options?: LoopbackValidationOptions,
): boolean {
  try {
    assertLoopbackEndpoint(endpointUrl, options);
    return true;
  } catch {
    return false;
  }
}

/** Creates the default silent/structured logger used when callers omit one. */
export function createVoiceCompanionLogger(
  service = "voice-companion",
): JsonLogger {
  return createJsonLogger({ service });
}
