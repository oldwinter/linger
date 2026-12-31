import { randomBytes, timingSafeEqual } from "node:crypto";
import path from "node:path";

import { isRecord } from "@linger/service-kit";
import { hasBearerToken, type JsonLogger } from "@linger/service-kit/node";

import {
  readConfinedRegularFileSync,
  type PinnedParentDir,
} from "../confined-file-io.js";

import {
  assertLoopbackUrl,
  OMLX_CACHE_STORE_HEADER,
} from "../local-arena/types.js";
import { sanitizeErrorForLog } from "./sanitize-error.js";
import {
  awaitWithAbortSignal,
  clampTimeoutMs,
  hasAsciiControlChars,
  isMultipartFormDataContentType,
  isRedirectResponse,
  isSelfRelayPathname,
  normalizeLoopbackAsrEndpointUrl,
  readRequestBodyBounded,
  readResponseTextBounded,
  sanitizeAudioMimeType,
  sanitizeHttpErrorMessage,
} from "./voice-hardening-lingerx.js";

/**
 * Internal loopback prefix exposed by node-services so the supervised Voice
 * Companion worker can relay PTT audio transcription (`POST
 * /v1/voice-companion/audio/transcribe`) to the live local ASR endpoint
 * instead of defaulting to an unwired static `127.0.0.1:18771` port.
 */
export const COMPANION_LOCAL_ASR_PREFIX =
  "/internal/v1/voice-companion/local-asr";
export const COMPANION_LOCAL_ASR_TRANSCRIPTIONS_SUFFIX =
  "/v1/audio/transcriptions";
export const COMPANION_LOCAL_ASR_PATH = `${COMPANION_LOCAL_ASR_PREFIX}${COMPANION_LOCAL_ASR_TRANSCRIPTIONS_SUFFIX}`;

/** Bounds multipart WAV upload size for a single 60-second PTT clip. */
export const MAX_COMPANION_ASR_REQUEST_BYTES = 16 * 1024 * 1024;
const MAX_ASR_RESPONSE_BYTES = 512 * 1024;
const MAX_SIDECAR_DESCRIPTOR_BYTES = 64 * 1024;
const MAX_SIDECAR_API_KEY_BYTES = 4 * 1024;
const DEFAULT_ASR_RELAY_TIMEOUT_MS = 60_000;
const MAX_LANGUAGE_CHARS = 32;
const MAX_MODEL_CHARS = 128;

export interface CompanionLocalAsrRequest {
  readonly audioWavBase64: string;
  readonly modelId?: string;
  readonly language?: string;
  readonly signal?: AbortSignal;
}

export interface CompanionLocalAsrResult {
  readonly text: string;
  readonly language?: string;
}

export type CompanionLocalAsrTranscriber = (
  request: CompanionLocalAsrRequest,
) => Promise<CompanionLocalAsrResult>;

export class CompanionLocalAsrUnavailableError extends Error {
  constructor(
    message: string,
    readonly code: string = "local_asr_not_ready",
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "CompanionLocalAsrUnavailableError";
  }
}

export interface CompanionLocalAsrRelayOptions {
  readonly request: Request;
  readonly token: string;
  readonly transcribe?: () => CompanionLocalAsrTranscriber | undefined;
  readonly getReconciledLocalAsrUrl?: () => string | undefined;
  readonly environment?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly logger: JsonLogger;
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function constantTimeTokenMatch(provided: string, expected: string): boolean {
  if (!provided || !expected) return false;
  const left = Buffer.from(provided, "utf8");
  const right = Buffer.from(expected, "utf8");
  if (left.byteLength !== right.byteLength) return false;
  return timingSafeEqual(left, right);
}

function errorJson(
  status: number,
  code: string,
  message: string,
  extraHeaders?: Record<string, string>,
): Response {
  return Response.json(
    {
      error: {
        code,
        message,
        request_id: `request_${randomBytes(16).toString("hex")}`,
      },
    },
    {
      status,
      ...(extraHeaders ? { headers: extraHeaders } : {}),
    },
  );
}

function optionalTrimmedString(
  value: unknown,
  maxLength: number,
): string | undefined | null {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > maxLength || hasControlChars(trimmed)) return null;
  return trimmed;
}

/**
 * Builds the capability-authenticated loopback ASR relay URL passed to the
 * Voice Companion worker in `VOICE_LOCAL_ASR_URL`. Ends with
 * `/v1/audio/transcriptions` and embeds no query parameters or URL userinfo,
 * matching `voice-runtime`'s strict `assertLoopbackEndpoint` contract.
 */
export function buildCompanionLocalAsrRelayUrl(
  httpBaseUrl: string,
  token: string,
): string {
  const validated = assertLoopbackUrl(httpBaseUrl);
  if (!token || hasControlChars(token) || token.includes("/")) {
    throw new Error("Companion local ASR relay token is invalid");
  }
  const base = validated.toString().replace(/\/+$/u, "");
  return `${base}${COMPANION_LOCAL_ASR_PREFIX}/${token}${COMPANION_LOCAL_ASR_TRANSCRIPTIONS_SUFFIX}`;
}

/**
 * Resolves `VOICE_LOCAL_ASR_URL` for the supervised Voice Companion worker.
 * Preserves an explicit loopback `VOICE_LOCAL_ASR_URL` override; ignores
 * non-loopback overrides and injects the authenticated node-services loopback
 * relay endpoint so PTT transcription never falls through to an unwired static
 * port.
 */
export function resolveCompanionLocalAsrEnv(options: {
  readonly httpUrl?: string;
  readonly token: string;
  readonly environment: NodeJS.ProcessEnv;
}): Record<string, string> {
  const explicit = options.environment.VOICE_LOCAL_ASR_URL?.trim();
  if (explicit && !hasControlChars(explicit)) {
    try {
      const validated = assertLoopbackUrl(explicit);
      if (
        !isSelfRelayPathname(validated.pathname, [COMPANION_LOCAL_ASR_PREFIX])
      ) {
        return { VOICE_LOCAL_ASR_URL: validated.toString() };
      }
    } catch {
      // Ignore non-loopback or malformed overrides and fall back to the safe loopback relay.
    }
  }
  if (options.httpUrl?.trim()) {
    try {
      return {
        VOICE_LOCAL_ASR_URL: buildCompanionLocalAsrRelayUrl(
          options.httpUrl.trim(),
          options.token,
        ),
      };
    } catch {
      // Fall through if host URL is not a valid loopback endpoint.
    }
  }
  return explicit ? { VOICE_LOCAL_ASR_URL: "" } : {};
}

interface ResolvedAsrUpstream {
  readonly endpointUrl: string;
  readonly apiKey?: string;
}

function normalizeUpstreamAsrUrl(rawUrl: string): string | null {
  return normalizeLoopbackAsrEndpointUrl(
    rawUrl,
    COMPANION_LOCAL_ASR_PREFIX,
    COMPANION_LOCAL_ASR_TRANSCRIPTIONS_SUFFIX,
  );
}

function readBoundedPrivateTextFile(
  filePath: string,
  maxBytes: number,
  label: string,
  confinedRoot?: PinnedParentDir,
):
  | { readonly content: string; readonly pinnedParent: PinnedParentDir }
  | undefined {
  const trimmed = filePath.trim();
  if (!trimmed || hasControlChars(trimmed) || !path.isAbsolute(trimmed)) {
    return undefined;
  }
  try {
    const read = readConfinedRegularFileSync(trimmed, {
      maxBytes,
      allowEmpty: false,
      label,
      ...(confinedRoot ? { confinedRoot } : {}),
    });
    return { content: read.content, pinnedParent: read.pinnedParent };
  } catch {
    return undefined;
  }
}

function readSidecarKey(
  explicitKeyFile: string | undefined,
  defaultKeyFile: string,
  confinedRoot: PinnedParentDir,
): string | undefined {
  const candidate =
    explicitKeyFile !== undefined && explicitKeyFile.trim().length > 0
      ? explicitKeyFile
      : defaultKeyFile;
  const raw = readBoundedPrivateTextFile(
    candidate,
    MAX_SIDECAR_API_KEY_BYTES,
    "Speech sidecar key file",
    confinedRoot,
  )?.content.trim();
  return raw && !hasControlChars(raw) ? raw : undefined;
}

function discoverSpeechSidecarUpstream(
  env: NodeJS.ProcessEnv,
): ResolvedAsrUpstream | null {
  const stateDirs: string[] = [];
  const pushStateDir = (dir: string | undefined): void => {
    const trimmed = dir?.trim();
    if (!trimmed || hasControlChars(trimmed)) return;
    const resolved = path.resolve(trimmed);
    if (!stateDirs.includes(resolved)) stateDirs.push(resolved);
  };

  pushStateDir(env.LOCALMODELS_STATE_DIR);
  const computerStateDir = env.LINGER_COMPUTER_STATE_DIR?.trim();
  if (computerStateDir && !hasControlChars(computerStateDir)) {
    pushStateDir(path.join(path.resolve(computerStateDir), "local-models"));
  }
  for (const descKey of [
    "LINGER_OMLX_DESCRIPTOR_FILE",
    "MEMORY_LOCAL_OMLX_DESCRIPTOR_FILE",
    "OMLX_RUNTIME_DESCRIPTOR_FILE",
  ] as const) {
    const descPath = env[descKey]?.trim();
    if (descPath && !hasControlChars(descPath)) {
      pushStateDir(path.dirname(path.resolve(descPath)));
    }
  }

  for (const stateDir of stateDirs) {
    const defaultKeyFile = path.join(stateDir, "speech", "api-key");

    // 1. Prefer runtime-index.json (localmodels.runtime-index/v1).
    const runtimeIndexPath = path.join(stateDir, "runtime-index.json");
    const indexFile = readBoundedPrivateTextFile(
      runtimeIndexPath,
      MAX_SIDECAR_DESCRIPTOR_BYTES,
      "Speech runtime index",
    );
    if (indexFile) {
      try {
        const parsed: unknown = JSON.parse(indexFile.content);
        if (isRecord(parsed)) {
          const speech = isRecord(parsed.speech)
            ? parsed.speech
            : isRecord(parsed.sidecars) && isRecord(parsed.sidecars.speech)
              ? parsed.sidecars.speech
              : undefined;
          if (
            speech &&
            speech.running !== false &&
            speech.state !== "stopped" &&
            typeof speech.base_url === "string"
          ) {
            const endpointUrl = normalizeUpstreamAsrUrl(speech.base_url);
            if (endpointUrl) {
              const keyFile =
                typeof speech.api_key_file === "string"
                  ? speech.api_key_file
                  : typeof speech.key_file === "string"
                    ? speech.key_file
                    : undefined;
              const apiKey = readSidecarKey(
                keyFile,
                defaultKeyFile,
                indexFile.pinnedParent,
              );
              return { endpointUrl, ...(apiKey ? { apiKey } : {}) };
            }
          }
        }
      } catch {
        // Ignore malformed runtime-index.json and check legacy speech/runtime.json.
      }
    }

    // 2. Fallback to speech/runtime.json.
    const speechRuntimePath = path.join(stateDir, "speech", "runtime.json");
    const speechFile = readBoundedPrivateTextFile(
      speechRuntimePath,
      MAX_SIDECAR_DESCRIPTOR_BYTES,
      "Speech runtime descriptor",
    );
    if (speechFile) {
      try {
        const parsed: unknown = JSON.parse(speechFile.content);
        if (
          isRecord(parsed) &&
          parsed.running !== false &&
          parsed.state !== "stopped" &&
          typeof parsed.base_url === "string"
        ) {
          const endpointUrl = normalizeUpstreamAsrUrl(parsed.base_url);
          if (endpointUrl) {
            const keyFile =
              typeof parsed.key_file === "string"
                ? parsed.key_file
                : typeof parsed.api_key_file === "string"
                  ? parsed.api_key_file
                  : undefined;
            const apiKey = readSidecarKey(
              keyFile,
              defaultKeyFile,
              speechFile.pinnedParent,
            );
            return { endpointUrl, ...(apiKey ? { apiKey } : {}) };
          }
        }
      } catch {
        // Ignore malformed runtime.json.
      }
    }
  }

  return null;
}

function resolveUpstreamAsrTarget(options: {
  readonly getReconciledLocalAsrUrl?: () => string | undefined;
  readonly environment: NodeJS.ProcessEnv;
}): ResolvedAsrUpstream | null {
  const candidates = [
    options.getReconciledLocalAsrUrl?.(),
    options.environment.LINGER_LOCAL_ASR_URL,
    options.environment.LOCAL_ASR_URL,
    options.environment.VOICE_LOCAL_ASR_URL,
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const normalized = normalizeUpstreamAsrUrl(candidate);
    if (normalized) {
      return { endpointUrl: normalized };
    }
  }
  return discoverSpeechSidecarUpstream(options.environment);
}

function authenticateAsrRequest(
  pathname: string,
  authorization: string | undefined,
  expectedToken: string,
): "ok" | "unauthorized" | "not_found" {
  if (pathname === COMPANION_LOCAL_ASR_PATH) {
    return expectedToken && hasBearerToken(authorization, expectedToken)
      ? "ok"
      : "unauthorized";
  }
  const tokenPrefix = `${COMPANION_LOCAL_ASR_PREFIX}/`;
  if (
    pathname.startsWith(tokenPrefix) &&
    pathname.endsWith(COMPANION_LOCAL_ASR_TRANSCRIPTIONS_SUFFIX)
  ) {
    const tokenPart = pathname.slice(
      tokenPrefix.length,
      pathname.length - COMPANION_LOCAL_ASR_TRANSCRIPTIONS_SUFFIX.length,
    );
    if (!tokenPart || tokenPart.includes("/")) {
      return "not_found";
    }
    return constantTimeTokenMatch(tokenPart, expectedToken)
      ? "ok"
      : "unauthorized";
  }
  return "not_found";
}

/**
 * Authenticates an internal loopback ASR transcription request from the Voice
 * Companion worker (`multipart/form-data` WAV clip) and relays it either via
 * an injected local ASR callback or to the configured/discovered loopback
 * local ASR upstream endpoint.
 */
export async function handleCompanionLocalAsrRequest(
  options: CompanionLocalAsrRelayOptions,
): Promise<Response> {
  const pathname = new URL(options.request.url).pathname;
  const authResult = authenticateAsrRequest(
    pathname,
    options.request.headers.get("authorization") ?? undefined,
    options.token,
  );
  if (authResult === "not_found") {
    return new Response(null, { status: 404 });
  }
  if (authResult === "unauthorized") {
    return errorJson(
      401,
      "UNAUTHENTICATED",
      "Companion local ASR authentication token is required",
    );
  }

  if (options.request.method.toUpperCase() !== "POST") {
    return new Response(null, { status: 405, headers: { allow: "POST" } });
  }

  const contentType = options.request.headers.get("content-type") ?? "";
  if (!isMultipartFormDataContentType(contentType)) {
    await options.request.body?.cancel().catch(() => undefined);
    return errorJson(
      400,
      "INVALID_INPUT",
      "Companion local ASR request must use multipart/form-data",
    );
  }

  const readResult = await readRequestBodyBounded(
    options.request,
    MAX_COMPANION_ASR_REQUEST_BYTES,
  );
  if (readResult.kind === "too_large") {
    return errorJson(
      413,
      "PAYLOAD_TOO_LARGE",
      "Companion local ASR request body exceeds maximum size",
    );
  }
  if (readResult.kind === "aborted") {
    return errorJson(499, "request_cancelled", "Request was cancelled", {
      "x-asr-error-code": "request_cancelled",
    });
  }
  if (readResult.kind === "error") {
    options.logger.log("warn", "voice_companion.local_asr_body_read_failed", {
      error: sanitizeErrorForLog(readResult.error, [options.token]),
    });
    return errorJson(
      400,
      "INVALID_REQUEST_BODY",
      "Could not read local ASR request body",
    );
  }
  const bodyBuffer = readResult.buffer;

  let formData: FormData;
  try {
    formData = await new Response(new Uint8Array(bodyBuffer), {
      headers: { "content-type": contentType },
    }).formData();
  } catch {
    return errorJson(
      400,
      "INVALID_INPUT",
      "Companion local ASR request contains invalid multipart form data",
    );
  }

  const fileEntry = formData.get("file");
  if (!(fileEntry instanceof Blob) || fileEntry.size <= 0) {
    return errorJson(
      400,
      "INVALID_INPUT",
      "file must be a non-empty audio blob",
    );
  }
  const language = optionalTrimmedString(
    formData.get("language"),
    MAX_LANGUAGE_CHARS,
  );
  if (language === null) {
    return errorJson(400, "INVALID_INPUT", "language must be a short string");
  }
  const modelId = optionalTrimmedString(formData.get("model"), MAX_MODEL_CHARS);
  if (modelId === null) {
    return errorJson(400, "INVALID_INPUT", "model must be a short string");
  }

  const wavBytes = Buffer.from(await fileEntry.arrayBuffer());
  if (wavBytes.byteLength === 0) {
    return errorJson(
      400,
      "INVALID_INPUT",
      "file must be a non-empty audio blob",
    );
  }

  const timeoutMs = clampTimeoutMs(
    options.timeoutMs,
    DEFAULT_ASR_RELAY_TIMEOUT_MS,
    100,
    120_000,
  );
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = options.request.signal
    ? AbortSignal.any([options.request.signal, timeoutSignal])
    : timeoutSignal;

  // 1. Direct local ASR callback seam (if wired).
  const transcribe = options.transcribe?.();
  if (transcribe) {
    if (options.request.signal?.aborted) {
      return errorJson(499, "request_cancelled", "Request was cancelled", {
        "x-asr-error-code": "request_cancelled",
      });
    }
    try {
      const raced = await awaitWithAbortSignal(
        () =>
          transcribe({
            audioWavBase64: wavBytes.toString("base64"),
            ...(language ? { language } : {}),
            ...(modelId ? { modelId } : {}),
            signal,
          }),
        signal,
      );
      if (
        raced.kind === "aborted" ||
        options.request.signal?.aborted ||
        timeoutSignal.aborted
      ) {
        if (options.request.signal?.aborted) {
          return errorJson(499, "request_cancelled", "Request was cancelled", {
            "x-asr-error-code": "request_cancelled",
          });
        }
        options.logger.log("warn", "voice_companion.local_asr_timeout", {
          reason: "transcribe_callback_timeout",
        });
        return errorJson(
          504,
          "local_asr_timeout",
          "Local ASR transcription timed out",
          { "x-asr-error-code": "local_asr_timeout" },
        );
      }
      const result = raced.value;
      return Response.json(
        {
          text: result.text,
          ...(result.language ? { language: result.language } : {}),
        },
        {
          status: 200,
          headers: { "cache-control": "no-store" },
        },
      );
    } catch (error) {
      if (options.request.signal?.aborted) {
        return errorJson(499, "request_cancelled", "Request was cancelled", {
          "x-asr-error-code": "request_cancelled",
        });
      }
      if (timeoutSignal.aborted) {
        options.logger.log("warn", "voice_companion.local_asr_timeout", {
          error: sanitizeErrorForLog(error, [options.token]),
        });
        return errorJson(
          504,
          "local_asr_timeout",
          "Local ASR transcription timed out",
          { "x-asr-error-code": "local_asr_timeout" },
        );
      }
      if (error instanceof CompanionLocalAsrUnavailableError) {
        options.logger.log("warn", "voice_companion.local_asr_unavailable", {
          code: error.code,
          error: sanitizeErrorForLog(error, [options.token]),
        });
        return errorJson(
          503,
          "local_asr_not_ready",
          sanitizeHttpErrorMessage(error.message, "Local ASR is unavailable", [
            options.token,
          ]),
          {
            "x-asr-error-code": "local_asr_not_ready",
          },
        );
      }
      options.logger.log("warn", "voice_companion.local_asr_failed", {
        error: sanitizeErrorForLog(error, [options.token]),
      });
      return errorJson(
        502,
        "local_asr_failed",
        "Local ASR transcription failed",
        { "x-asr-error-code": "local_asr_failed" },
      );
    }
  }

  // 2. Configured or auto-discovered loopback local ASR upstream.
  const env = options.environment ?? process.env;
  const upstream = resolveUpstreamAsrTarget({
    getReconciledLocalAsrUrl: options.getReconciledLocalAsrUrl,
    environment: env,
  });
  if (!upstream) {
    return errorJson(
      503,
      "local_asr_not_ready",
      "Local ASR bridge is unavailable in this node-services process",
      { "x-asr-error-code": "local_asr_not_ready" },
    );
  }

  const outForm = new FormData();
  outForm.append(
    "file",
    new Blob([new Uint8Array(wavBytes)], {
      type: sanitizeAudioMimeType(fileEntry.type),
    }),
    "clip.wav",
  );
  outForm.append("model", modelId || "default");
  if (language && language.toLowerCase() !== "auto") {
    outForm.append("language", language);
  }
  outForm.append("response_format", "json");

  const headers: Record<string, string> = {
    accept: "application/json",
    [OMLX_CACHE_STORE_HEADER]: "off",
  };
  if (upstream.apiKey) {
    headers.authorization = `Bearer ${upstream.apiKey}`;
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const secrets = upstream.apiKey
    ? [options.token, upstream.apiKey]
    : [options.token];

  let upstreamRes: Response;
  try {
    upstreamRes = await fetchImpl(upstream.endpointUrl, {
      method: "POST",
      headers,
      body: outForm,
      redirect: "error",
      signal,
    });
  } catch (error) {
    if (options.request.signal?.aborted) {
      return errorJson(499, "request_cancelled", "Request was cancelled", {
        "x-asr-error-code": "request_cancelled",
      });
    }
    if (timeoutSignal.aborted) {
      options.logger.log("warn", "voice_companion.local_asr_upstream_timeout", {
        error: sanitizeErrorForLog(error, secrets),
      });
      return errorJson(
        504,
        "local_asr_timeout",
        "Local ASR upstream timed out",
        { "x-asr-error-code": "local_asr_timeout" },
      );
    }
    options.logger.log(
      "warn",
      "voice_companion.local_asr_upstream_unreachable",
      {
        error: sanitizeErrorForLog(error, secrets),
      },
    );
    return errorJson(
      503,
      "local_asr_not_ready",
      "Configured local ASR endpoint is unreachable",
      { "x-asr-error-code": "local_asr_not_ready" },
    );
  }

  if (isRedirectResponse(upstreamRes) || !upstreamRes.ok) {
    await upstreamRes.body?.cancel().catch(() => undefined);
    const status =
      upstreamRes.status === 503 ? 503 : upstreamRes.status === 504 ? 504 : 502;
    const code =
      status === 503
        ? "local_asr_not_ready"
        : status === 504
          ? "local_asr_timeout"
          : "local_asr_failed";
    options.logger.log("warn", "voice_companion.local_asr_upstream_error", {
      upstream_status: upstreamRes.status,
    });
    return errorJson(
      status,
      code,
      `Local ASR upstream returned HTTP ${String(upstreamRes.status)}`,
      { "x-asr-error-code": code },
    );
  }

  const bodyResult = await readResponseTextBounded(
    upstreamRes,
    MAX_ASR_RESPONSE_BYTES,
    signal,
  );
  if (bodyResult.kind === "aborted") {
    if (options.request.signal?.aborted) {
      return errorJson(499, "request_cancelled", "Request was cancelled", {
        "x-asr-error-code": "request_cancelled",
      });
    }
    options.logger.log("warn", "voice_companion.local_asr_upstream_timeout", {
      reason: "response_body_timeout",
    });
    return errorJson(
      504,
      "local_asr_timeout",
      "Local ASR upstream timed out while reading response",
      { "x-asr-error-code": "local_asr_timeout" },
    );
  }
  if (bodyResult.kind === "too_large") {
    return errorJson(
      502,
      "local_asr_failed",
      "Local ASR upstream response exceeded maximum size",
      { "x-asr-error-code": "local_asr_failed" },
    );
  }
  if (bodyResult.kind === "invalid_utf8") {
    return errorJson(
      502,
      "local_asr_failed",
      "Local ASR upstream returned invalid UTF-8",
      { "x-asr-error-code": "local_asr_failed" },
    );
  }
  if (bodyResult.kind === "error") {
    options.logger.log(
      "warn",
      "voice_companion.local_asr_upstream_read_failed",
      {
        error: sanitizeErrorForLog(bodyResult.error, secrets),
      },
    );
    return errorJson(
      502,
      "local_asr_failed",
      "Local ASR upstream response stream failed",
      { "x-asr-error-code": "local_asr_failed" },
    );
  }
  const rawText = bodyResult.text;

  let payload: unknown;
  try {
    payload = JSON.parse(rawText);
  } catch {
    return errorJson(
      502,
      "local_asr_failed",
      "Local ASR upstream returned invalid JSON",
      { "x-asr-error-code": "local_asr_failed" },
    );
  }
  if (!isRecord(payload)) {
    return errorJson(
      502,
      "local_asr_failed",
      "Local ASR upstream returned an unexpected payload",
      { "x-asr-error-code": "local_asr_failed" },
    );
  }

  const text =
    typeof payload.text === "string"
      ? payload.text
      : typeof payload.transcript === "string"
        ? payload.transcript
        : undefined;
  if (text === undefined) {
    return errorJson(
      502,
      "local_asr_failed",
      "Local ASR upstream response omitted transcript text",
      { "x-asr-error-code": "local_asr_failed" },
    );
  }
  const rawDetectedLanguage =
    typeof payload.language === "string" ? payload.language.trim() : "";
  const detectedLanguage =
    rawDetectedLanguage && !hasAsciiControlChars(rawDetectedLanguage)
      ? rawDetectedLanguage.slice(0, MAX_LANGUAGE_CHARS)
      : language;

  return Response.json(
    {
      text,
      ...(detectedLanguage ? { language: detectedLanguage } : {}),
    },
    {
      status: 200,
      headers: { "cache-control": "no-store" },
    },
  );
}
