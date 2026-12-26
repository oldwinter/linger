import { randomBytes } from "node:crypto";

import { isRecord } from "@linger/service-kit";
import { hasBearerToken, type JsonLogger } from "@linger/service-kit/node";

import {
  CompanionLocalTtsReferenceError,
  CompanionLocalTtsUnavailableError,
  type CompanionLocalTtsSpeakerRole,
  type CompanionLocalTtsSynthesizer,
} from "../companion-local-tts.js";
import {
  isClonedVoiceProfileId,
  MAX_REFERENCE_AUDIO_PATH_LENGTH,
  verifyReadableReferenceAudioFile,
} from "../companion-tts-reference.js";
import { sanitizeErrorForLog } from "./sanitize-error.js";
import {
  awaitWithAbortSignal,
  clampTimeoutMs,
  decodeStrictBase64Bounded,
  decodeStrictUtf8,
  hasAsciiControlChars,
  hasDisallowedTtsInputControlChars,
  MAX_COMPANION_TTS_RESPONSE_BYTES,
  readRequestBodyBounded,
  sanitizeAsciiHeaderValue,
  sanitizeAudioMimeType,
  sanitizeHttpErrorMessage,
} from "./voice-hardening-lingerx.js";

/**
 * Internal loopback endpoint exposed by node-services so the supervised
 * Voice Companion worker can synthesize audio through the connected Computer's
 * local TTS runtime instead of an unwired static port. Ends with
 * `/v1/audio/speech` so `HttpLoopbackTtsAdapter` posts to it directly.
 */
export const COMPANION_LOCAL_TTS_PATH =
  "/internal/v1/voice-companion/local-tts/v1/audio/speech";

/** Bounds JSON request size for a single spoken chapter or DJ drop. */
export const MAX_COMPANION_TTS_REQUEST_BYTES = 64 * 1024;
const MAX_TTS_INPUT_CHARS = 16_000;
const DEFAULT_TTS_RELAY_TIMEOUT_MS = 120_000;
const MIN_TTS_SPEED = 0.5;
const MAX_TTS_SPEED = 2.0;

const SPEAKER_ROLES: ReadonlySet<string> = new Set([
  "another_me",
  "podcast_host",
  "co_host",
]);

export interface CompanionLocalTtsRelayOptions {
  readonly request: Request;
  readonly token: string;
  readonly synthesize?: () => CompanionLocalTtsSynthesizer | undefined;
  readonly referenceAudioRootDir?: string;
  readonly timeoutMs?: number;
  readonly logger: JsonLogger;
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
  allowControlChars = false,
): string | undefined | null {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (
    trimmed.length > maxLength ||
    (!allowControlChars && hasAsciiControlChars(trimmed))
  ) {
    return null;
  }
  return trimmed;
}

/**
 * Authenticates an internal loopback TTS request from the Voice Companion
 * worker and relays synthesis to the connected Computer's local TTS runtime.
 */
export async function handleCompanionLocalTtsRequest(
  options: CompanionLocalTtsRelayOptions,
): Promise<Response> {
  if (
    !options.token ||
    !hasBearerToken(
      options.request.headers.get("authorization") ?? undefined,
      options.token,
    )
  ) {
    return errorJson(
      401,
      "UNAUTHENTICATED",
      "Companion local TTS bearer token is required",
    );
  }

  if (options.request.method.toUpperCase() !== "POST") {
    return new Response(null, { status: 405, headers: { allow: "POST" } });
  }

  const readResult = await readRequestBodyBounded(
    options.request,
    MAX_COMPANION_TTS_REQUEST_BYTES,
  );
  if (readResult.kind === "too_large") {
    return errorJson(
      413,
      "PAYLOAD_TOO_LARGE",
      "Companion local TTS request body exceeds maximum size",
    );
  }
  if (readResult.kind === "aborted") {
    return errorJson(499, "request_cancelled", "Request was cancelled", {
      "x-tts-error-code": "request_cancelled",
    });
  }
  if (readResult.kind === "error") {
    options.logger.log("warn", "voice_companion.local_tts_body_read_failed", {
      error: sanitizeErrorForLog(readResult.error, [options.token]),
    });
    return errorJson(
      400,
      "INVALID_REQUEST_BODY",
      "Could not read local TTS request body",
    );
  }
  const rawBodyText = decodeStrictUtf8(readResult.buffer);
  if (rawBodyText === undefined) {
    return errorJson(
      400,
      "INVALID_JSON",
      "Companion local TTS request body must be valid UTF-8 JSON",
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBodyText);
  } catch {
    return errorJson(
      400,
      "INVALID_JSON",
      "Companion local TTS request body must be valid JSON",
    );
  }
  if (!isRecord(parsed)) {
    return errorJson(
      400,
      "INVALID_INPUT",
      "Companion local TTS request body must be a JSON object",
    );
  }

  const rawInput = parsed.input;
  if (typeof rawInput !== "string") {
    return errorJson(400, "INVALID_INPUT", "input must be a non-empty string");
  }
  const input = rawInput.trim();
  if (
    !input ||
    input.length > MAX_TTS_INPUT_CHARS ||
    hasDisallowedTtsInputControlChars(input)
  ) {
    return errorJson(
      400,
      "INVALID_INPUT",
      `input must be 1 to ${MAX_TTS_INPUT_CHARS} valid characters`,
    );
  }

  const modelId = optionalTrimmedString(parsed.model, 128);
  if (modelId === null) {
    return errorJson(400, "INVALID_INPUT", "model must be a short string");
  }
  const voice = optionalTrimmedString(parsed.voice, 128);
  if (voice === null) {
    return errorJson(400, "INVALID_INPUT", "voice must be a short string");
  }
  const language = optionalTrimmedString(parsed.language, 32);
  if (language === null) {
    return errorJson(400, "INVALID_INPUT", "language must be a short string");
  }
  const rawReferenceAudioPath = optionalTrimmedString(
    parsed.reference_audio_path,
    MAX_REFERENCE_AUDIO_PATH_LENGTH,
    true,
  );
  if (rawReferenceAudioPath === null) {
    return errorJson(
      400,
      "INVALID_REFERENCE_AUDIO_PATH",
      "reference_audio_path must be a valid local path string",
      { "x-tts-error-code": "invalid_reference_audio_path" },
    );
  }

  let referenceAudioPath: string | undefined;
  if (rawReferenceAudioPath) {
    try {
      referenceAudioPath = await verifyReadableReferenceAudioFile(
        rawReferenceAudioPath,
        options.referenceAudioRootDir,
      );
    } catch (error) {
      if (error instanceof CompanionLocalTtsReferenceError) {
        options.logger.log(
          "warn",
          "voice_companion.local_tts_reference_rejected",
          {
            code: error.code,
            status: error.statusCode,
          },
        );
        return errorJson(
          error.statusCode,
          error.code.toUpperCase(),
          sanitizeHttpErrorMessage(
            error.message,
            "Reference audio path was rejected",
            [options.token],
          ),
          { "x-tts-error-code": error.code },
        );
      }
      options.logger.log(
        "warn",
        "voice_companion.local_tts_reference_check_failed",
        {
          error: sanitizeErrorForLog(error, [options.token]),
        },
      );
      return errorJson(
        422,
        "REFERENCE_AUDIO_UNAVAILABLE",
        "Reference audio file could not be verified",
        { "x-tts-error-code": "reference_audio_unavailable" },
      );
    }
  } else if (isClonedVoiceProfileId(voice)) {
    return errorJson(
      422,
      "REFERENCE_AUDIO_MISSING",
      `Cloned voice profile "${voice}" requires a valid reference_audio_path`,
      { "x-tts-error-code": "reference_audio_missing" },
    );
  }

  let speakerRole: CompanionLocalTtsSpeakerRole | undefined;
  if (parsed.speaker_role !== undefined && parsed.speaker_role !== null) {
    if (
      typeof parsed.speaker_role !== "string" ||
      !SPEAKER_ROLES.has(parsed.speaker_role)
    ) {
      return errorJson(
        400,
        "INVALID_INPUT",
        "speaker_role must be another_me, podcast_host, or co_host",
      );
    }
    speakerRole = parsed.speaker_role as CompanionLocalTtsSpeakerRole;
  }

  let speed: number | undefined;
  if (parsed.speed !== undefined && parsed.speed !== null) {
    if (
      typeof parsed.speed !== "number" ||
      !Number.isFinite(parsed.speed) ||
      parsed.speed < MIN_TTS_SPEED ||
      parsed.speed > MAX_TTS_SPEED
    ) {
      return errorJson(
        400,
        "INVALID_INPUT",
        `speed must be between ${MIN_TTS_SPEED} and ${MAX_TTS_SPEED}`,
      );
    }
    speed = parsed.speed;
  }

  const synthesize = options.synthesize?.();
  if (!synthesize) {
    return errorJson(
      503,
      "local_tts_not_ready",
      "Local TTS bridge is unavailable in this node-services process",
      { "x-tts-error-code": "local_tts_not_ready" },
    );
  }

  if (options.request.signal?.aborted) {
    return errorJson(499, "request_cancelled", "Request was cancelled", {
      "x-tts-error-code": "request_cancelled",
    });
  }

  const timeoutMs = clampTimeoutMs(
    options.timeoutMs,
    DEFAULT_TTS_RELAY_TIMEOUT_MS,
    100,
    300_000,
  );
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = options.request.signal
    ? AbortSignal.any([options.request.signal, timeoutSignal])
    : timeoutSignal;

  try {
    const raced = await awaitWithAbortSignal(
      () =>
        synthesize({
          input,
          ...(modelId ? { modelId } : {}),
          ...(voice ? { voice } : {}),
          ...(referenceAudioPath ? { referenceAudioPath } : {}),
          ...(speakerRole ? { speakerRole } : {}),
          ...(speed !== undefined ? { speed } : {}),
          ...(language ? { language } : {}),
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
          "x-tts-error-code": "request_cancelled",
        });
      }
      options.logger.log("warn", "voice_companion.local_tts_timeout", {
        reason: "synthesize_callback_timeout",
      });
      return errorJson(
        504,
        "local_tts_timeout",
        "Local TTS synthesis timed out",
        { "x-tts-error-code": "local_tts_timeout" },
      );
    }
    const result = raced.value;
    const wavBytes = decodeStrictBase64Bounded(
      result.audioWavBase64,
      MAX_COMPANION_TTS_RESPONSE_BYTES,
    );
    if (typeof wavBytes === "string") {
      return errorJson(
        502,
        "local_tts_failed",
        wavBytes === "empty"
          ? "Local TTS synthesis returned empty audio"
          : wavBytes === "too_large"
            ? "Local TTS synthesis audio exceeded maximum size"
            : "Local TTS synthesis returned invalid audio encoding",
        { "x-tts-error-code": "local_tts_failed" },
      );
    }
    const responseHeaders = new Headers({
      "content-type": sanitizeAudioMimeType(result.contentType),
      "cache-control": "no-store",
    });
    if (Number.isFinite(result.sampleRate) && result.sampleRate > 0) {
      responseHeaders.set(
        "x-audio-sample-rate",
        String(Math.trunc(result.sampleRate)),
      );
    }
    const safeModel = sanitizeAsciiHeaderValue(result.model);
    if (safeModel) responseHeaders.set("x-tts-model", safeModel);
    const safeVoice = sanitizeAsciiHeaderValue(result.voice);
    if (safeVoice) responseHeaders.set("x-tts-voice", safeVoice);
    return new Response(new Uint8Array(wavBytes), {
      status: 200,
      headers: responseHeaders,
    });
  } catch (error) {
    if (options.request.signal?.aborted) {
      return errorJson(499, "request_cancelled", "Request was cancelled", {
        "x-tts-error-code": "request_cancelled",
      });
    }
    if (timeoutSignal.aborted) {
      options.logger.log("warn", "voice_companion.local_tts_timeout", {
        error: sanitizeErrorForLog(error, [options.token]),
      });
      return errorJson(
        504,
        "local_tts_timeout",
        "Local TTS synthesis timed out",
        { "x-tts-error-code": "local_tts_timeout" },
      );
    }
    if (error instanceof CompanionLocalTtsReferenceError) {
      options.logger.log("warn", "voice_companion.local_tts_reference_error", {
        code: error.code,
        status: error.statusCode,
        error: sanitizeErrorForLog(error, [options.token]),
      });
      return errorJson(
        error.statusCode,
        error.code.toUpperCase(),
        sanitizeHttpErrorMessage(
          error.message,
          "Reference audio validation failed",
          [options.token],
        ),
        { "x-tts-error-code": error.code },
      );
    }
    if (error instanceof CompanionLocalTtsUnavailableError) {
      options.logger.log("warn", "voice_companion.local_tts_unavailable", {
        code: error.code,
        error: sanitizeErrorForLog(error, [options.token]),
      });
      return errorJson(
        503,
        "local_tts_not_ready",
        sanitizeHttpErrorMessage(error.message, "Local TTS is unavailable", [
          options.token,
        ]),
        {
          "x-tts-error-code": "local_tts_not_ready",
        },
      );
    }
    options.logger.log("warn", "voice_companion.local_tts_failed", {
      error: sanitizeErrorForLog(error, [options.token]),
    });
    return errorJson(502, "local_tts_failed", "Local TTS synthesis failed", {
      "x-tts-error-code": "local_tts_failed",
    });
  }
}
