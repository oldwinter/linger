import { constants as fsConstants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";

import { isNodeError, isWindowsReservedName } from "@linger/service-kit";

import { CompanionLocalTtsReferenceError } from "../companion-local-tts.js";

export const MAX_REFERENCE_AUDIO_PATH_LENGTH = 4_096;
export const MAX_REFERENCE_AUDIO_FILE_BYTES = 16 * 1024 * 1024;
const MIN_WAV_HEADER_BYTES = 44;

const RELAY_CLONED_VOICE_ID_PATTERN =
  /^vp[_-][A-Za-z0-9][A-Za-z0-9_-]{0,60}$/iu;
const SAFE_LOCAL_TTS_VOICE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;

function hasAsciiControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Reports whether `voice` matches a registered local voice-cloning profile ID
 * (`vp_*` / `vp-*`) rather than a built-in catalog voice or role placeholder.
 */
export function isClonedVoiceProfileId(voice: string | undefined): boolean {
  const trimmed = voice?.trim();
  if (!trimmed) return false;
  return RELAY_CLONED_VOICE_ID_PATTERN.test(trimmed);
}

/** Reports whether `voice` satisfies the Runner Gateway `LocalTtsVoiceId` grammar. */
export function isSafeLocalTtsVoiceId(voice: string | undefined): boolean {
  const trimmed = voice?.trim();
  if (!trimmed) return false;
  return SAFE_LOCAL_TTS_VOICE_ID_PATTERN.test(trimmed);
}

/**
 * Validates that a cloned-voice `reference_audio_path` is syntactically safe:
 * absolute local `.wav` path, bounded length, no control characters, no UNC
 * prefixes, no traversal segments (`..`), and no Windows reserved device names.
 */
export function assertSafeReferenceAudioPathSyntax(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_REFERENCE_AUDIO_PATH_LENGTH ||
    trimmed.includes("\0") ||
    hasAsciiControlChars(trimmed) ||
    trimmed.startsWith("\\\\") ||
    trimmed.startsWith("//")
  ) {
    throw new CompanionLocalTtsReferenceError(
      "invalid_reference_audio_path",
      400,
      "reference_audio_path contains disallowed characters",
    );
  }

  const isWindowsAbsolute = /^[A-Za-z]:[\\/]/u.test(trimmed);
  if (!path.isAbsolute(trimmed) && !isWindowsAbsolute) {
    throw new CompanionLocalTtsReferenceError(
      "invalid_reference_audio_path",
      400,
      "reference_audio_path must be an absolute local file path",
    );
  }

  const segments = trimmed.split(/[\\/]+/u).filter(Boolean);
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]!;
    if (index === 0 && /^[A-Za-z]:$/u.test(segment)) {
      continue;
    }
    if (
      segment === "." ||
      segment === ".." ||
      segment.includes(":") ||
      isWindowsReservedName(segment)
    ) {
      throw new CompanionLocalTtsReferenceError(
        "invalid_reference_audio_path",
        400,
        "reference_audio_path contains disallowed path segments",
      );
    }
  }

  if (!trimmed.toLowerCase().endsWith(".wav")) {
    throw new CompanionLocalTtsReferenceError(
      "invalid_reference_audio_path",
      400,
      "reference_audio_path must reference a .wav audio clip",
    );
  }

  return trimmed;
}

function assertStrictlyInsideRoot(
  canonicalRoot: string,
  canonicalTarget: string,
): void {
  const rel = path.relative(canonicalRoot, canonicalTarget);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new CompanionLocalTtsReferenceError(
      "reference_audio_forbidden",
      403,
      "reference_audio_path is outside the allowed voice companion clips directory",
    );
  }
}

/**
 * Verifies a cloned-voice `reference_audio_path` is syntactically safe, strictly
 * confined inside `allowedRootDir` (when supplied), not a symlink, readable in
 * read-only mode (`O_RDONLY | O_NOFOLLOW`), bounded in size, and a valid WAV.
 */
export async function verifyReadableReferenceAudioFile(
  rawPath: string,
  allowedRootDir?: string,
): Promise<string> {
  const safePath = assertSafeReferenceAudioPathSyntax(rawPath);

  let canonicalRoot: string | undefined;
  if (allowedRootDir) {
    try {
      canonicalRoot = await realpath(path.resolve(allowedRootDir));
    } catch (error) {
      if (isNodeError(error, "ENOENT")) {
        throw new CompanionLocalTtsReferenceError(
          "reference_audio_unavailable",
          422,
          "Cloned voice reference audio clip is missing or unavailable",
          { cause: error },
        );
      }
      throw new CompanionLocalTtsReferenceError(
        "reference_audio_unavailable",
        422,
        "Cloned voice clips directory is not readable",
        { cause: error },
      );
    }
  }

  const candidatePath = path.resolve(safePath);
  if (allowedRootDir && canonicalRoot) {
    const resolvedRoot = path.resolve(allowedRootDir);
    const relResolved = path.relative(resolvedRoot, candidatePath);
    const relCanonical = path.relative(canonicalRoot, candidatePath);
    const insideResolved =
      Boolean(relResolved) &&
      !relResolved.startsWith("..") &&
      !path.isAbsolute(relResolved);
    const insideCanonical =
      Boolean(relCanonical) &&
      !relCanonical.startsWith("..") &&
      !path.isAbsolute(relCanonical);
    if (!insideResolved && !insideCanonical) {
      throw new CompanionLocalTtsReferenceError(
        "reference_audio_forbidden",
        403,
        "reference_audio_path is outside the allowed voice companion clips directory",
      );
    }
  }
  let targetStat;
  try {
    targetStat = await lstat(candidatePath);
  } catch (error) {
    if (isNodeError(error, "ENOENT")) {
      throw new CompanionLocalTtsReferenceError(
        "reference_audio_unavailable",
        422,
        "Cloned voice reference audio clip was not found on disk",
        { cause: error },
      );
    }
    if (isNodeError(error, "EACCES") || isNodeError(error, "EPERM")) {
      throw new CompanionLocalTtsReferenceError(
        "reference_audio_unavailable",
        422,
        "Cloned voice reference audio clip is not readable due to file permissions",
        { cause: error },
      );
    }
    throw new CompanionLocalTtsReferenceError(
      "reference_audio_unavailable",
      422,
      "Cloned voice reference audio clip could not be inspected",
      { cause: error },
    );
  }

  if (targetStat.isSymbolicLink()) {
    throw new CompanionLocalTtsReferenceError(
      "reference_audio_forbidden",
      403,
      "Symbolic links are not permitted for reference_audio_path",
    );
  }
  if (!targetStat.isFile()) {
    throw new CompanionLocalTtsReferenceError(
      "reference_audio_invalid",
      422,
      "reference_audio_path must point to a regular WAV file",
    );
  }

  let canonicalTarget: string;
  try {
    canonicalTarget = await realpath(candidatePath);
  } catch (error) {
    throw new CompanionLocalTtsReferenceError(
      "reference_audio_unavailable",
      422,
      "Cloned voice reference audio clip could not be resolved",
      { cause: error },
    );
  }

  if (canonicalRoot) {
    assertStrictlyInsideRoot(canonicalRoot, canonicalTarget);
    const relativeParts = path
      .relative(canonicalRoot, canonicalTarget)
      .split(path.sep);
    let cursor = canonicalRoot;
    for (const part of relativeParts) {
      cursor = path.join(cursor, part);
      const stepStat = await lstat(cursor);
      if (stepStat.isSymbolicLink()) {
        throw new CompanionLocalTtsReferenceError(
          "reference_audio_forbidden",
          403,
          "Symbolic links are not permitted inside the voice companion clips directory",
        );
      }
    }
  }

  const openFlags = (fsConstants.O_RDONLY ?? 0) | (fsConstants.O_NOFOLLOW ?? 0);
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(canonicalTarget, openFlags);
  } catch (error) {
    if (isNodeError(error, "ELOOP")) {
      throw new CompanionLocalTtsReferenceError(
        "reference_audio_forbidden",
        403,
        "Symbolic links are not permitted for reference_audio_path",
        { cause: error },
      );
    }
    throw new CompanionLocalTtsReferenceError(
      "reference_audio_unavailable",
      422,
      "Cloned voice reference audio clip is missing or unreadable",
      { cause: error },
    );
  }

  try {
    const fdStat = await handle.stat();
    if (!fdStat.isFile()) {
      throw new CompanionLocalTtsReferenceError(
        "reference_audio_invalid",
        422,
        "reference_audio_path must point to a regular WAV file",
      );
    }
    if (
      fdStat.size < MIN_WAV_HEADER_BYTES ||
      fdStat.size > MAX_REFERENCE_AUDIO_FILE_BYTES
    ) {
      throw new CompanionLocalTtsReferenceError(
        "reference_audio_invalid",
        422,
        "Cloned voice reference audio clip is empty, truncated, or exceeds size limits",
      );
    }
    const header = Buffer.allocUnsafe(12);
    const { bytesRead } = await handle.read(header, 0, 12, 0);
    if (
      bytesRead < 12 ||
      header.toString("ascii", 0, 4) !== "RIFF" ||
      header.toString("ascii", 8, 12) !== "WAVE"
    ) {
      throw new CompanionLocalTtsReferenceError(
        "reference_audio_invalid",
        422,
        "Cloned voice reference audio clip must be a valid RIFF/WAVE file",
      );
    }
    if (canonicalRoot) {
      const canonicalParent = await realpath(path.dirname(canonicalTarget));
      const parentRel = path.relative(canonicalRoot, canonicalParent);
      if (parentRel.startsWith("..") || path.isAbsolute(parentRel)) {
        throw new CompanionLocalTtsReferenceError(
          "reference_audio_forbidden",
          403,
          "reference_audio_path escaped the allowed voice companion clips directory",
        );
      }
    }
  } finally {
    await handle.close().catch(() => undefined);
  }

  return canonicalTarget;
}
