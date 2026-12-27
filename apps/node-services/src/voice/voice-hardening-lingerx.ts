import path from "node:path";

import { assertLoopbackUrl } from "../local-arena/types.js";

export const MAX_SANITIZED_ERROR_CHARS = 512;
export const MAX_COMPANION_TTS_RESPONSE_BYTES = 32 * 1024 * 1024;

const BRIDGE_PHONE_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;
const SAFE_AUDIO_MIME_PATTERN = /^audio\/[a-z0-9.+-]{1,64}$/u;
const STRICT_BASE64_PATTERN =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;
const ENCODED_CONTROL_OR_SLASH_PATTERN = /%(?:0[0-9a-f]|1[0-9a-f]|7f|2f|5c)/iu;
const MAX_PERCENT_DECODE_ROUNDS = 4;

const BEARER_PATTERN = /\bBearer\s+[^\s"',;)]+/giu;
const BASIC_AUTH_PATTERN = /\bBasic\s+[^\s"',;)]+/giu;
const AUTH_HEADER_PATTERN =
  /(\b(?:proxy-)?authorization\s*[:=]\s*)(?!Bearer\s+\[REDACTED\]|Basic\s+\[REDACTED\])[^\r\n,;"]+/giu;
const COOKIE_HEADER_PATTERN =
  /(\b(?:set-)?cookie\s*[:=]\s*)(?:[A-Za-z0-9_.-]+=[^\s"',;]+(?:\s*;\s*[A-Za-z0-9_.-]+=[^\s"',;]+)*|[^\s"',;]+)/giu;
const API_KEY_HEADER_PATTERN = /(\bx-api-key\s*[:=]\s*)[^\s"',;)]+/giu;
const SECRET_PREFIX_PATTERNS: readonly RegExp[] = [
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/gu,
  /\bsk-[A-Za-z0-9_-]{8,}\b/gu,
  /\b(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/gu,
  /\bglpat-[A-Za-z0-9_-]{16,}\b/gu,
  /\bAIza[0-9A-Za-z_-]{35}\b/gu,
  /\b(?:hf_|npm_)[A-Za-z0-9]{24,}\b/gu,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/gu,
];
const ASR_CAPABILITY_PATH_PATTERN =
  /(\/internal\/v1\/voice-companion\/local-asr\/)[^/\s"'?#]+(\/v1\/audio\/transcriptions)/giu;
const URL_CREDENTIALS_PATTERN =
  /([a-z][a-z0-9+.-]*:\/\/)[^\s/:@"'<>]*:[^\s/@"'<>]+@/giu;
const SENSITIVE_QUERY_PATTERN =
  /([?&#](?:access[_-]?token|api[_-]?key|apikey|client[_-]?secret|refresh[_-]?token|id[_-]?token|auth[_-]?token|private[_-]?token|x-amz-signature|x-amz-security-token|signature|password|passwd|secret|token|key)=)[^&#\s"'<>)]*/giu;
const LOOPBACK_URL_PATTERN =
  /\b(?:https?|wss?):\/\/(?:[^\s/@"'<>]+@)?(?:127(?:\.\d{1,3}){3}|localhost|\[::1\])(?::\d{1,5})?(?:\/[^\s"'<>)]*)?/giu;
const LOOPBACK_ADDR_PATTERN = /\b(?:127(?:\.\d{1,3}){3}|\[::1\]):\d{1,5}\b/gu;
const WINDOWS_ABS_PATH_PATTERN =
  /\b[A-Za-z]:\\(?:[^\s"'<>|*?]+\\)*[^\s"'<>|*?]+/gu;
const POSIX_HOST_PATH_PATTERN =
  /(?<![A-Za-z0-9_.-])\/(?:Users|home|root|var|tmp|private|etc|opt|Volumes|Library|mnt|srv)\/[^\s"'<>)]+/gu;

const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

/** Reports whether `value` contains any ASCII control character (`0x00..0x1F` or `0x7F`). */
export function hasAsciiControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** Reports whether spoken TTS input contains disallowed control bytes (allowing `\t`, `\n`, `\r`). */
export function hasDisallowedTtsInputControlChars(value: string): boolean {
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

/** Validates an optional `x-linger-phone-id` header forwarded to the Voice Bridge worker. */
export function isSafeBridgePhoneId(value: unknown): value is string {
  return typeof value === "string" && BRIDGE_PHONE_ID_PATTERN.test(value);
}

/** Reports whether `port` is a valid TCP port number (`1..65535`). */
export function isValidLoopbackPort(port: unknown): port is number {
  return (
    typeof port === "number" &&
    Number.isInteger(port) &&
    port >= 1 &&
    port <= 65535
  );
}

/** Clamps a timeout option to a safe finite integer range. */
export function clampTimeoutMs(
  value: number | undefined,
  fallbackMs: number,
  minMs: number,
  maxMs: number,
): number {
  if (value === undefined || !Number.isFinite(value)) return fallbackMs;
  return Math.max(minMs, Math.min(maxMs, Math.trunc(value)));
}

/** Reports whether an HTTP status code forbids a response body in Fetch. */
export function isNullBodyStatus(status: number): boolean {
  return status === 101 || status === 204 || status === 205 || status === 304;
}

/** Reports whether an upstream Fetch `Response` is an HTTP redirect (excluding `304 Not Modified`). */
export function isRedirectResponse(response: Response): boolean {
  return (
    response.type === "opaqueredirect" ||
    (response.status >= 300 && response.status < 400 && response.status !== 304)
  );
}

const PERCENT_HEX_RUN_PATTERN = /(?:%[0-9a-fA-F]{2})+/gu;

/**
 * Decodes every nested hex percent-escape run (`%[0-9a-fA-F]{2}+`) as strict
 * UTF-8 via `decodeURIComponent`, returning `undefined` if any run contains
 * invalid or overlong UTF-8 byte sequences (e.g. `%C0%AE`, `%E0%A4%A`,
 * `%E0%2f`), while leaving literal `%` characters not followed by two hex
 * digits untouched.
 */
function decodeNestedPercentRunsStrictUtf8(value: string): string | undefined {
  let invalid = false;
  const decoded = value.replace(PERCENT_HEX_RUN_PATTERN, (match) => {
    if (invalid) return match;
    try {
      return decodeURIComponent(match);
    } catch {
      invalid = true;
      return match;
    }
  });
  return invalid ? undefined : decoded;
}

/**
 * Iteratively percent-decodes `input` up to `maxRounds` until a fixed point
 * under explicit RFC 3986 semantics:
 * - Round 0 strictly validates wire percent-encoding (`decodeURIComponent`),
 *   rejecting any malformed wire escape (`%ZZ`, `%E0%A4%A`, `%C0%AE`, bare `%`).
 * - Rounds >= 1 strictly decode every nested hex percent-escape run
 *   (`%[0-9a-fA-F]{2}+`) as valid UTF-8, rejecting nested invalid/overlong
 *   UTF-8 escapes (`%25C0%25AE`, `%25E0%25A4%25A`) and nesting deeper than
 *   `maxRounds`, while preserving literal `%` characters produced by valid wire
 *   `%25` when not followed by two hex digits (e.g. `100%25`, `discount-50%25-off`,
 *   `a%25b`).
 */
function iterativePercentDecode(
  input: string,
  maxRounds = MAX_PERCENT_DECODE_ROUNDS,
): readonly string[] | undefined {
  const forms: string[] = [input];
  let current = input;
  for (let round = 0; round < maxRounds; round += 1) {
    if (!current.includes("%")) {
      return forms;
    }
    let next: string | undefined;
    if (round === 0) {
      try {
        next = decodeURIComponent(current);
      } catch {
        return undefined;
      }
    } else {
      next = decodeNestedPercentRunsStrictUtf8(current);
      if (next === undefined) {
        return undefined;
      }
    }
    if (next === current) {
      return forms;
    }
    forms.push(next);
    current = next;
  }
  if (current.includes("%")) {
    const probe = decodeNestedPercentRunsStrictUtf8(current);
    if (probe === undefined || probe !== current) {
      return undefined;
    }
  }
  return forms;
}

/**
 * Validates that a Companion proxy request path stays strictly within `prefix`
 * without dot-segments, single/multi-encoded slashes/backslashes/traversal,
 * malformed percent escapes, NUL/control bytes, or duplicate slashes, and
 * resolves within `expectedOrigin`.
 */
export function validateCompanionProxyPath(
  incoming: URL,
  expectedOrigin: string,
  prefix: string,
): URL | undefined {
  const rawPathname = incoming.pathname;
  if (
    rawPathname.includes("\\") ||
    rawPathname.includes("//") ||
    hasAsciiControlChars(rawPathname) ||
    ENCODED_CONTROL_OR_SLASH_PATTERN.test(rawPathname)
  ) {
    return undefined;
  }
  for (const segment of rawPathname.split("/")) {
    if (!segment) continue;
    const forms = iterativePercentDecode(segment);
    if (!forms) return undefined;
    for (const form of forms) {
      if (
        form === "." ||
        form === ".." ||
        form.includes("/") ||
        form.includes("\\") ||
        hasAsciiControlChars(form) ||
        ENCODED_CONTROL_OR_SLASH_PATTERN.test(form)
      ) {
        return undefined;
      }
    }
  }
  let upstreamUrl: URL;
  try {
    upstreamUrl = new URL(`${rawPathname}${incoming.search}`, expectedOrigin);
  } catch {
    return undefined;
  }
  if (upstreamUrl.origin !== expectedOrigin) {
    return undefined;
  }
  if (
    upstreamUrl.pathname !== prefix &&
    !upstreamUrl.pathname.startsWith(`${prefix}/`)
  ) {
    return undefined;
  }
  return upstreamUrl;
}

export type AbortedRaceResult<T> =
  | { readonly kind: "ok"; readonly value: T }
  | { readonly kind: "aborted" };

/**
 * Races an async callback against an `AbortSignal` with `{ once: true }`
 * listener cleanup and late-rejection suppression so callbacks that ignore
 * `signal` still respect cancellation/timeout without leaking listeners or
 * emitting unhandled rejections.
 */
export async function awaitWithAbortSignal<T>(
  operation: () => Promise<T>,
  signal?: AbortSignal,
): Promise<AbortedRaceResult<T>> {
  if (signal?.aborted) {
    return { kind: "aborted" };
  }
  const opPromise = Promise.resolve().then(operation);
  // Suppress unhandled rejection if the underlying callback rejects after abort/timeout wins.
  opPromise.catch(() => undefined);

  if (!signal) {
    const value = await opPromise;
    return { kind: "ok", value };
  }

  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<{ readonly kind: "aborted" }>((resolve) => {
    onAbort = () => resolve({ kind: "aborted" });
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });

  try {
    const winner = await Promise.race([
      opPromise.then((value) => ({ kind: "ok" as const, value })),
      abortPromise,
    ]);
    if (signal.aborted || winner.kind === "aborted") {
      return { kind: "aborted" };
    }
    return winner;
  } finally {
    if (onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

export type BoundedStreamResult =
  | { readonly kind: "ok"; readonly buffer: Buffer }
  | { readonly kind: "too_large" }
  | { readonly kind: "aborted" }
  | { readonly kind: "error"; readonly error: unknown };

async function readStreamBounded(
  body: ReadableStream<Uint8Array> | null,
  declaredLengthHeader: string | null,
  maxBytes: number,
  signal?: AbortSignal,
  fallbackBuffer?: () => Promise<Buffer>,
): Promise<BoundedStreamResult> {
  if (signal?.aborted) {
    await body?.cancel().catch(() => undefined);
    return { kind: "aborted" };
  }
  if (declaredLengthHeader !== null) {
    const trimmed = declaredLengthHeader.trim();
    if (trimmed.length > 0) {
      const declared = Number(trimmed);
      if (Number.isFinite(declared) && declared > maxBytes) {
        await body?.cancel().catch(() => undefined);
        return { kind: "too_large" };
      }
    }
  }
  if (!body) {
    if (!fallbackBuffer) {
      return { kind: "ok", buffer: Buffer.alloc(0) };
    }
    try {
      const buffer = await fallbackBuffer();
      if (signal?.aborted) return { kind: "aborted" };
      return buffer.byteLength <= maxBytes
        ? { kind: "ok", buffer }
        : { kind: "too_large" };
    } catch (error) {
      return signal?.aborted ? { kind: "aborted" } : { kind: "error", error };
    }
  }

  const reader = body.getReader();
  let aborted = false;
  let rejectAbort: ((reason?: unknown) => void) | undefined;
  const abortPromise = signal
    ? new Promise<never>((_resolve, reject) => {
        rejectAbort = reject;
      })
    : undefined;
  abortPromise?.catch(() => undefined);

  const onAbort = () => {
    aborted = true;
    rejectAbort?.(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    void reader.cancel().catch(() => undefined);
  };
  if (signal) {
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      if (aborted || signal?.aborted) {
        await reader.cancel().catch(() => undefined);
        return { kind: "aborted" };
      }
      const readPromise = reader.read();
      const { done, value } = abortPromise
        ? await Promise.race([readPromise, abortPromise])
        : await readPromise;
      if (aborted || signal?.aborted) {
        await reader.cancel().catch(() => undefined);
        return { kind: "aborted" };
      }
      if (done) {
        return { kind: "ok", buffer: Buffer.concat(chunks, totalBytes) };
      }
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { kind: "too_large" };
      }
      // Retain a private copy per chunk because stream producers may reuse backing buffers.
      chunks.push(Buffer.from(value));
    }
  } catch (error) {
    if (aborted || signal?.aborted) {
      await reader.cancel().catch(() => undefined);
      return { kind: "aborted" };
    }
    return { kind: "error", error };
  } finally {
    if (signal) {
      signal.removeEventListener("abort", onAbort);
    }
    try {
      reader.releaseLock();
    } catch {
      // Ignore if reader is already released.
    }
  }
}

/** Reads an incoming `Request` body with hard byte bounds and `request.signal` cancellation. */
export function readRequestBodyBounded(
  request: Request,
  maxBytes: number,
): Promise<BoundedStreamResult> {
  return readStreamBounded(
    request.body,
    request.headers.get("content-length"),
    maxBytes,
    request.signal,
  );
}

/** Decodes a buffer as strict UTF-8, returning `undefined` on invalid byte sequences. */
export function decodeStrictUtf8(buffer: Buffer): string | undefined {
  try {
    return STRICT_UTF8_DECODER.decode(buffer);
  } catch {
    return undefined;
  }
}

export type BoundedTextResult =
  | { readonly kind: "ok"; readonly text: string }
  | { readonly kind: "too_large" }
  | { readonly kind: "aborted" }
  | { readonly kind: "invalid_utf8" }
  | { readonly kind: "error"; readonly error: unknown };

/** Reads an upstream `Response` body as strict UTF-8 with byte limit and abort/timeout cancellation. */
export async function readResponseTextBounded(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<BoundedTextResult> {
  const result = await readStreamBounded(
    response.body,
    response.headers.get("content-length"),
    maxBytes,
    signal,
    async () => Buffer.from(await response.arrayBuffer()),
  );
  if (result.kind !== "ok") return result;
  const text = decodeStrictUtf8(result.buffer);
  if (text === undefined) {
    return { kind: "invalid_utf8" };
  }
  return { kind: "ok", text };
}

/** Strictly validates and decodes a base64 audio payload within `maxDecodedBytes`. */
export function decodeStrictBase64Bounded(
  raw: unknown,
  maxDecodedBytes: number,
): Buffer | "empty" | "invalid" | "too_large" {
  if (typeof raw !== "string") return "invalid";
  const cleaned = raw.replace(/\s+/gu, "");
  if (cleaned.length === 0) return "empty";
  if (cleaned.length % 4 !== 0 || !STRICT_BASE64_PATTERN.test(cleaned)) {
    return "invalid";
  }
  const padding = cleaned.endsWith("==") ? 2 : cleaned.endsWith("=") ? 1 : 0;
  const expectedBytes = (cleaned.length / 4) * 3 - padding;
  if (expectedBytes <= 0) return "empty";
  if (expectedBytes > maxDecodedBytes) return "too_large";
  const decoded = Buffer.from(cleaned, "base64");
  if (decoded.byteLength !== expectedBytes) return "invalid";
  return decoded;
}

/** Restricts an audio MIME string to a safe `audio/*` type, defaulting to `audio/wav`. */
export function sanitizeAudioMimeType(raw: string | undefined): string {
  if (typeof raw !== "string") return "audio/wav";
  const mediaType = raw.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return SAFE_AUDIO_MIME_PATTERN.test(mediaType) ? mediaType : "audio/wav";
}

/** Returns true strictly when a `Content-Type` header's media type is `multipart/form-data`. */
export function isMultipartFormDataContentType(
  contentType: string | null,
): boolean {
  if (!contentType) return false;
  return (
    contentType.split(";", 1)[0]?.trim().toLowerCase() === "multipart/form-data"
  );
}

/**
 * Normalizes a metadata string for HTTP response headers: leaves printable
 * ASCII unchanged, strips control characters, percent-encodes non-ASCII bytes
 * so Fetch `Headers` never throws `TypeError`, and bounds length.
 */
export function sanitizeAsciiHeaderValue(
  raw: string | undefined,
  maxLength = 256,
): string | undefined {
  if (typeof raw !== "string") return undefined;
  let out = "";
  for (const ch of raw.trim()) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 0x1f || code === 0x7f) continue;
    const piece =
      code <= 0x7e
        ? ch
        : code >= 0xd800 && code <= 0xdfff
          ? encodeURIComponent("\uFFFD")
          : encodeURIComponent(ch);
    if (out.length + piece.length > maxLength) break;
    out += piece;
  }
  const trimmed = out.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Reports whether `rawPathname` resolves to (or underneath) any internal
 * self-relay prefix after multi-round percent-decoding, backslash-to-slash
 * normalization, consecutive slash collapsing, and POSIX dot-segment
 * resolution. Returns `true` (fail closed) on malformed percent-encoding.
 */
export function isSelfRelayPathname(
  rawPathname: string,
  selfPrefixes: readonly string[],
): boolean {
  const decodedForms = iterativePercentDecode(rawPathname);
  if (!decodedForms) return true;
  const normalizedPrefixes = selfPrefixes
    .map((prefix) => prefix.replace(/\/+$/u, "").toLowerCase())
    .filter((prefix) => prefix.length > 0);
  for (const form of decodedForms) {
    const slashNormalized = form.replaceAll("\\", "/").replace(/\/+/gu, "/");
    const candidates = [slashNormalized, path.posix.normalize(slashNormalized)];
    for (const candidate of candidates) {
      const trimmed = candidate.replace(/\/+$/u, "").toLowerCase();
      for (const prefix of normalizedPrefixes) {
        if (trimmed === prefix || trimmed.startsWith(`${prefix}/`)) {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * Validates and normalizes a loopback ASR upstream endpoint URL:
 * handles base URLs, `/v1` roots without doubling `/v1`, trailing slashes on
 * `/v1/audio/transcriptions/`, and blocks raw, double-slash, or percent-encoded
 * self-recursion.
 */
export function normalizeLoopbackAsrEndpointUrl(
  rawUrl: string,
  selfRelayPrefix: string,
  suffix: string,
): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || hasAsciiControlChars(trimmed)) return null;
  let validated: URL;
  try {
    validated = assertLoopbackUrl(trimmed);
  } catch {
    return null;
  }
  if (isSelfRelayPathname(validated.pathname, [selfRelayPrefix])) {
    return null;
  }
  const trimmedPath = validated.pathname.replace(/\/+$/u, "");
  if (trimmedPath.endsWith(suffix)) {
    return `${validated.origin}${trimmedPath}`;
  }
  if (trimmedPath.endsWith("/v1") && suffix.startsWith("/v1/")) {
    return `${validated.origin}${trimmedPath}${suffix.slice("/v1".length)}`;
  }
  return `${validated.origin}${trimmedPath}${suffix}`;
}

/**
 * Resolves loopback-only `VOICE_LOCAL_TTS_URL` / `VOICE_LOCAL_TTS_TOKEN` for
 * the offline Voice Companion worker. Rejects non-loopback, malformed, or
 * self-recursive `VOICE_LOCAL_TTS_URL` overrides and falls back to the
 * authenticated loopback TTS relay (or clears the invalid inherited variable
 * when no host URL exists).
 */
export function resolveCompanionLocalTtsEnv(options: {
  readonly httpUrl?: string;
  readonly token: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly relayPath: string;
}): Record<string, string> {
  const explicit = options.environment.VOICE_LOCAL_TTS_URL?.trim();
  if (explicit && !hasAsciiControlChars(explicit)) {
    try {
      const validated = assertLoopbackUrl(explicit);
      const selfPrefixes = [options.relayPath];
      if (options.relayPath.endsWith("/v1/audio/speech")) {
        selfPrefixes.push(
          options.relayPath.slice(0, -"/v1/audio/speech".length),
        );
      }
      if (!isSelfRelayPathname(validated.pathname, selfPrefixes)) {
        return { VOICE_LOCAL_TTS_URL: validated.toString() };
      }
    } catch {
      // Reject non-loopback or malformed overrides and fall back to loopback relay.
    }
  }
  if (options.httpUrl?.trim()) {
    try {
      const base = assertLoopbackUrl(options.httpUrl.trim())
        .toString()
        .replace(/\/+$/u, "");
      return {
        VOICE_LOCAL_TTS_URL: `${base}${options.relayPath}`,
        VOICE_LOCAL_TTS_TOKEN: options.token,
      };
    } catch {
      // Fall through if host URL is not a valid loopback endpoint.
    }
  }
  return explicit ? { VOICE_LOCAL_TTS_URL: "" } : {};
}

/**
 * Redacts credentials, tokens, headers, internal loopback URLs/ports, host
 * filesystem paths, URL-encoded secrets, and CRLF control characters from
 * free-form error text, bounding output length for safe logging.
 */
export function redactSensitiveVoiceText(
  input: string,
  secrets: readonly (string | undefined)[] = [],
  maxLength = MAX_SANITIZED_ERROR_CHARS,
): string {
  let output = input
    .replace(BEARER_PATTERN, "Bearer [REDACTED]")
    .replace(BASIC_AUTH_PATTERN, "Basic [REDACTED]")
    .replace(AUTH_HEADER_PATTERN, "$1[REDACTED]")
    .replace(COOKIE_HEADER_PATTERN, "$1[REDACTED]")
    .replace(API_KEY_HEADER_PATTERN, "$1[REDACTED]")
    .replace(ASR_CAPABILITY_PATH_PATTERN, "$1[REDACTED]$2")
    .replace(URL_CREDENTIALS_PATTERN, "$1[REDACTED]@")
    .replace(SENSITIVE_QUERY_PATTERN, "$1[REDACTED]");

  for (const pattern of SECRET_PREFIX_PATTERNS) {
    output = output.replace(pattern, "[REDACTED]");
  }

  output = output
    .replace(LOOPBACK_URL_PATTERN, "[REDACTED_URL]")
    .replace(LOOPBACK_ADDR_PATTERN, "[REDACTED_ADDR]")
    .replace(WINDOWS_ABS_PATH_PATTERN, "[REDACTED_PATH]")
    .replace(POSIX_HOST_PATH_PATTERN, "[REDACTED_PATH]");

  const uniqueSecrets = [
    ...new Set(
      secrets.filter((s): s is string => typeof s === "string" && s.length > 0),
    ),
  ].sort((a, b) => b.length - a.length);

  for (const secret of uniqueSecrets) {
    output = output.split(secret).join("[REDACTED]");
    try {
      const encoded = encodeURIComponent(secret);
      if (encoded !== secret && encoded.length > 0) {
        output = output.split(encoded).join("[REDACTED]");
      }
    } catch {
      // Ignore malformed surrogate secrets.
    }
  }

  let singleLine = "";
  let prevWasSpace = false;
  for (let i = 0; i < output.length; i += 1) {
    const code = output.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      if (!prevWasSpace && singleLine.length > 0) {
        singleLine += " ";
        prevWasSpace = true;
      }
      continue;
    }
    singleLine += output[i]!;
    prevWasSpace = false;
  }
  const trimmed = singleLine.trim();
  if (trimmed.length <= maxLength) return trimmed;
  return `${trimmed.slice(0, Math.max(0, maxLength - 3))}...`;
}

/** Sanitizes an error message before returning it in an HTTP JSON error body. */
export function sanitizeHttpErrorMessage(
  message: string,
  fallback: string,
  secrets: readonly (string | undefined)[] = [],
): string {
  const cleaned = redactSensitiveVoiceText(message, secrets, 256);
  return cleaned.length > 0 ? cleaned : fallback;
}

/**
 * Coalesces concurrent async health probes for the same key onto one in-flight
 * call while allowing each caller to abort its own wait via `waitSignal`
 * without cancelling the shared probe for non-aborted waiters.
 */
export function createSingleFlightProbe<K>(
  probe: (key: K) => Promise<boolean>,
): (key: K, waitSignal?: AbortSignal) => Promise<boolean> {
  const inFlight = new Map<K, Promise<boolean>>();
  return (key: K, waitSignal?: AbortSignal): Promise<boolean> => {
    if (waitSignal?.aborted) {
      return Promise.resolve(false);
    }
    let shared = inFlight.get(key);
    if (!shared) {
      let pending: Promise<boolean>;
      try {
        pending = Promise.resolve(probe(key));
      } catch (error) {
        return Promise.reject(error);
      }
      const tracked = pending.finally(() => {
        if (inFlight.get(key) === tracked) {
          inFlight.delete(key);
        }
      });
      tracked.catch(() => undefined);
      inFlight.set(key, tracked);
      shared = tracked;
    }
    if (!waitSignal) {
      return shared;
    }
    return new Promise<boolean>((resolve, reject) => {
      const onAbort = () => {
        resolve(false);
      };
      if (waitSignal.aborted) {
        resolve(false);
        return;
      }
      waitSignal.addEventListener("abort", onAbort, { once: true });
      shared.then(
        (result) => {
          waitSignal.removeEventListener("abort", onAbort);
          resolve(waitSignal.aborted ? false : result);
        },
        (error) => {
          waitSignal.removeEventListener("abort", onAbort);
          if (waitSignal.aborted) {
            resolve(false);
          } else {
            reject(error);
          }
        },
      );
    });
  };
}
