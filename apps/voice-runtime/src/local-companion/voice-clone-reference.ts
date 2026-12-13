import { constants as fsConstants } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";

import {
  isNodeError,
  isRecord,
  isWindowsReservedName,
} from "@linger/service-kit";

import { hasAsciiControlChars, VoiceCompanionError } from "./loopback.js";

const CLONED_VOICE_PROFILE_ID_PATTERN =
  /^vp[_-][A-Za-z0-9][A-Za-z0-9_-]{0,60}$/iu;
const MAX_REFERENCE_AUDIO_PATH_LENGTH = 4_096;
const MAX_UPSTREAM_ERROR_MESSAGE_LENGTH = 400;

const PATH_TRAVERSAL_UPSTREAM_CODES: ReadonlySet<string> = new Set([
  "invalid_reference_audio_path",
  "reference_audio_forbidden",
  "path_traversal_rejected",
]);

const REFERENCE_UNAVAILABLE_UPSTREAM_CODES: ReadonlySet<string> = new Set([
  "reference_audio_missing",
  "reference_audio_unavailable",
  "reference_audio_invalid",
  "voice_clone_unsupported",
]);

/**
 * Reports whether a voice identifier refers to a registered local cloned voice
 * profile (`vp_*` / `vp-*`) rather than a built-in catalog voice or role token.
 */
export function isClonedVoiceProfileId(voiceId: string | undefined): boolean {
  const trimmed = voiceId?.trim();
  if (!trimmed) return false;
  return CLONED_VOICE_PROFILE_ID_PATTERN.test(trimmed);
}

/**
 * Validates that a local voice-cloning reference audio path is a safe,
 * absolute `.wav` path with no traversal segments, UNC prefixes, control
 * characters, or Windows reserved names.
 */
export function assertSafeReferenceAudioPath(
  referenceAudioPath: string,
): string {
  const trimmed = referenceAudioPath.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_REFERENCE_AUDIO_PATH_LENGTH ||
    trimmed.includes("\0") ||
    hasAsciiControlChars(trimmed) ||
    trimmed.startsWith("\\\\") ||
    trimmed.startsWith("//")
  ) {
    throw new VoiceCompanionError({
      code: "path_traversal_rejected",
      message: "Reference audio path contains disallowed characters.",
    });
  }
  const isWindowsAbsolute = /^[A-Za-z]:[\\/]/u.test(trimmed);
  if (!path.isAbsolute(trimmed) && !isWindowsAbsolute) {
    throw new VoiceCompanionError({
      code: "path_traversal_rejected",
      message: "Reference audio path must be an absolute local file path.",
    });
  }
  const components = trimmed.split(/[\\/]+/u).filter(Boolean);
  for (let index = 0; index < components.length; index += 1) {
    const component = components[index]!;
    if (index === 0 && /^[A-Za-z]:$/u.test(component)) {
      continue;
    }
    if (
      component === "." ||
      component === ".." ||
      component.includes(":") ||
      isWindowsReservedName(component)
    ) {
      throw new VoiceCompanionError({
        code: "path_traversal_rejected",
        message: "Reference audio path contains disallowed segments.",
      });
    }
  }
  if (!trimmed.toLowerCase().endsWith(".wav")) {
    throw new VoiceCompanionError({
      code: "path_traversal_rejected",
      message: "Reference audio path must reference a .wav audio clip.",
    });
  }
  return trimmed;
}

/**
 * Validates synthesis voice + reference audio path invariants before posting to
 * the loopback local TTS endpoint so cloned `vp_*` profiles never proceed
 * without a safe reference clip path.
 */
export function resolveValidatedReferencePathForSynthesis(input: {
  readonly voiceProfileId?: string;
  readonly referenceAudioPath?: string;
}): string | undefined {
  const validatedReferencePath =
    input.referenceAudioPath !== undefined
      ? assertSafeReferenceAudioPath(input.referenceAudioPath)
      : undefined;
  if (isClonedVoiceProfileId(input.voiceProfileId) && !validatedReferencePath) {
    throw new VoiceCompanionError({
      code: "reference_audio_unavailable",
      message: `Cloned voice profile "${input.voiceProfileId}" requires a local reference audio clip.`,
      details: { voice_profile_id: input.voiceProfileId },
    });
  }
  return validatedReferencePath;
}

/**
 * Verifies a confined reference WAV file exists, is a regular non-symlink file
 * within `maxBytes`, and begins with a RIFF/WAVE header without loading the
 * whole clip into memory.
 */
export async function assertConfinedReferenceWavReadable(
  profileId: string,
  clipPath: string,
  maxBytes: number,
): Promise<string> {
  const flags = (fsConstants.O_RDONLY ?? 0) | (fsConstants.O_NOFOLLOW ?? 0);
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(clipPath, flags);
  } catch (error) {
    if (isNodeError(error, "ELOOP")) {
      throw new VoiceCompanionError({
        code: "path_traversal_rejected",
        message: "Symbolic links are not permitted inside voice storage.",
        cause: error,
      });
    }
    if (
      isNodeError(error, "ENOENT") ||
      isNodeError(error, "EACCES") ||
      isNodeError(error, "EPERM")
    ) {
      throw new VoiceCompanionError({
        code: "reference_audio_unavailable",
        message: `Reference audio clip for voice profile "${profileId}" is missing or unreadable.`,
        details: { profile_id: profileId },
        cause: error,
      });
    }
    throw error;
  }

  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new VoiceCompanionError({
        code: "path_traversal_rejected",
        message: "Voice storage path must reference a regular file.",
      });
    }
    if (stat.size < 44 || stat.size > maxBytes) {
      throw new VoiceCompanionError({
        code: "reference_audio_unavailable",
        message: `Reference audio clip for voice profile "${profileId}" is empty, corrupted, or exceeds size limits.`,
        details: { profile_id: profileId },
      });
    }
    const header = Buffer.allocUnsafe(12);
    const { bytesRead } = await handle.read(header, 0, 12, 0);
    if (
      bytesRead < 12 ||
      header.toString("ascii", 0, 4) !== "RIFF" ||
      header.toString("ascii", 8, 12) !== "WAVE"
    ) {
      throw new VoiceCompanionError({
        code: "reference_audio_unavailable",
        message: `Reference audio clip for voice profile "${profileId}" is not a valid WAV file.`,
        details: { profile_id: profileId },
      });
    }
    return clipPath;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

function extractUpstreamErrorDetails(rawBody: Buffer): {
  readonly code?: string;
  readonly message?: string;
} {
  if (rawBody.byteLength === 0 || rawBody.byteLength > 64 * 1024) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(rawBody.toString("utf8"));
    if (!isRecord(parsed) || !isRecord(parsed.error)) {
      return {};
    }
    const rawCode = parsed.error.code;
    const rawMessage = parsed.error.message;
    const code =
      typeof rawCode === "string" && rawCode.trim()
        ? rawCode.trim().toLowerCase()
        : undefined;
    const message =
      typeof rawMessage === "string" && rawMessage.trim()
        ? rawMessage.trim().slice(0, MAX_UPSTREAM_ERROR_MESSAGE_LENGTH)
        : undefined;
    return {
      ...(code ? { code } : {}),
      ...(message ? { message } : {}),
    };
  } catch {
    return {};
  }
}

/**
 * Translates an upstream local TTS HTTP failure into a typed
 * `VoiceCompanionError`, preserving diagnostic voice-cloning reference errors
 * instead of collapsing them into opaque failures.
 */
export function buildUpstreamTtsHttpError(
  response: Response,
  rawBody: Buffer,
): VoiceCompanionError {
  const headerCode = response.headers
    .get("x-tts-error-code")
    ?.trim()
    .toLowerCase();
  const bodyError = extractUpstreamErrorDetails(rawBody);
  const upstreamCode = headerCode || bodyError.code;
  const details: Record<string, unknown> = {
    status: response.status,
    ...(upstreamCode ? { upstream_code: upstreamCode } : {}),
  };

  if (upstreamCode && PATH_TRAVERSAL_UPSTREAM_CODES.has(upstreamCode)) {
    return new VoiceCompanionError({
      code: "path_traversal_rejected",
      statusCode: response.status,
      message:
        bodyError.message ??
        "Reference audio path was rejected by the local TTS relay.",
      details,
    });
  }

  if (upstreamCode && REFERENCE_UNAVAILABLE_UPSTREAM_CODES.has(upstreamCode)) {
    return new VoiceCompanionError({
      code: "reference_audio_unavailable",
      statusCode: response.status,
      message:
        bodyError.message ??
        "Cloned voice reference audio is missing or unavailable for local TTS synthesis.",
      details,
    });
  }

  return new VoiceCompanionError({
    code: "local_tts_failed",
    message: `Local TTS synthesis failed with HTTP ${response.status}.`,
    details,
  });
}
