import { constants as fsConstants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import path from "node:path";

import { isNodeError, isWindowsReservedName } from "@linger/service-kit";

import { CompanionLocalTtsReferenceError } from "./companion-local-tts.js";
import {
  hasAsciiControlChars,
  isCanonicalPathStrictlyInsideRoot,
  pinParentDir,
  resolveConfinedFileUnderRoot,
  verifyLinuxFdConfinement,
  verifyParentConfinement,
  type PinnedParentDir,
} from "./confined-file-io.js";

export const MAX_REFERENCE_AUDIO_PATH_LENGTH = 4_096;
export const MAX_REFERENCE_AUDIO_FILE_BYTES = 16 * 1024 * 1024;
const MIN_WAV_HEADER_BYTES = 44;
const OPEN_REFERENCE_AUDIO_FLAGS =
  (fsConstants.O_RDONLY ?? 0) |
  (fsConstants.O_NOFOLLOW ?? 0) |
  (fsConstants.O_NONBLOCK ?? 0);

const RELAY_CLONED_VOICE_ID_PATTERN =
  /^vp[_-][A-Za-z0-9][A-Za-z0-9_-]{0,60}$/iu;
const SAFE_LOCAL_TTS_VOICE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;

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

function classifyConfinementFailure(
  error: unknown,
  unavailableMessage: string,
  forbiddenMessage: string,
): CompanionLocalTtsReferenceError {
  if (error instanceof CompanionLocalTtsReferenceError) {
    return error;
  }
  if (
    isNodeError(error, "ENOENT") ||
    isNodeError(error, "ENOTDIR") ||
    isNodeError(error, "EACCES") ||
    isNodeError(error, "EPERM")
  ) {
    return new CompanionLocalTtsReferenceError(
      "reference_audio_unavailable",
      422,
      unavailableMessage,
      { cause: error },
    );
  }
  return new CompanionLocalTtsReferenceError(
    "reference_audio_forbidden",
    403,
    forbiddenMessage,
    { cause: error },
  );
}

/**
 * Verifies a cloned-voice `reference_audio_path` is syntactically safe, strictly
 * confined inside `allowedRootDir` (when supplied), free of symlink ancestors
 * and symlink leaves, single-linked (`nlink === 1n`), readable in non-blocking
 * no-follow read-only mode (`O_RDONLY | O_NOFOLLOW | O_NONBLOCK`), verified
 * against BigInt `(dev, ino)` parity and Linux `/proc/self/fd` dentry
 * containment, bounded in size, and a valid WAV file.
 */
export async function verifyReadableReferenceAudioFile(
  rawPath: string,
  allowedRootDir?: string,
): Promise<string> {
  const safePath = assertSafeReferenceAudioPathSyntax(rawPath);

  let pinnedRoot: PinnedParentDir | undefined;
  if (allowedRootDir) {
    try {
      pinnedRoot = await pinParentDir(allowedRootDir, "reference_audio_root");
    } catch (error) {
      throw classifyConfinementFailure(
        error,
        "Cloned voice clips directory is missing or not readable",
        "Voice companion clips root directory violates symlink confinement",
      );
    }
  }

  const candidatePath = path.resolve(safePath);
  let resolvedPath: string;
  let parentDir: string;
  let baseName: string;
  let pinnedParent: PinnedParentDir;
  if (pinnedRoot) {
    try {
      const resolved = await resolveConfinedFileUnderRoot(
        candidatePath,
        pinnedRoot,
        "reference_audio_path",
      );
      resolvedPath = resolved.resolvedPath;
      parentDir = resolved.parentDir;
      baseName = resolved.baseName;
      pinnedParent = resolved.pinnedParent;
    } catch (error) {
      throw classifyConfinementFailure(
        error,
        "Cloned voice reference audio clip was not found on disk",
        "reference_audio_path is outside or violates symlink confinement of the allowed voice companion clips directory",
      );
    }
  } else {
    resolvedPath = candidatePath;
    parentDir = path.dirname(candidatePath);
    baseName = path.basename(candidatePath);
    try {
      pinnedParent = await pinParentDir(parentDir, "reference_audio_path");
    } catch (error) {
      throw classifyConfinementFailure(
        error,
        "Cloned voice reference audio clip was not found on disk",
        "Symbolic links are not permitted for reference_audio_path ancestors",
      );
    }
  }

  const expectedCanonicalFilePath = path.join(
    pinnedParent.canonicalPath,
    baseName,
  );
  if (
    pinnedRoot &&
    !isCanonicalPathStrictlyInsideRoot(
      pinnedRoot.canonicalPath,
      expectedCanonicalFilePath,
    )
  ) {
    throw new CompanionLocalTtsReferenceError(
      "reference_audio_forbidden",
      403,
      "reference_audio_path is outside the allowed voice companion clips directory",
    );
  }

  let preStat;
  try {
    preStat = await lstat(resolvedPath, { bigint: true });
  } catch (error) {
    if (isNodeError(error, "ENOENT") || isNodeError(error, "ENOTDIR")) {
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

  if (preStat.isSymbolicLink()) {
    throw new CompanionLocalTtsReferenceError(
      "reference_audio_forbidden",
      403,
      "Symbolic links are not permitted for reference_audio_path",
    );
  }
  if (!preStat.isFile()) {
    throw new CompanionLocalTtsReferenceError(
      "reference_audio_invalid",
      422,
      "reference_audio_path must point to a regular WAV file",
    );
  }
  if (preStat.nlink !== 1n) {
    throw new CompanionLocalTtsReferenceError(
      "reference_audio_forbidden",
      403,
      "Hard-linked files are not permitted for reference_audio_path",
    );
  }
  if (
    preStat.size < BigInt(MIN_WAV_HEADER_BYTES) ||
    preStat.size > BigInt(MAX_REFERENCE_AUDIO_FILE_BYTES)
  ) {
    throw new CompanionLocalTtsReferenceError(
      "reference_audio_invalid",
      422,
      "Cloned voice reference audio clip is empty, truncated, or exceeds size limits",
    );
  }

  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(resolvedPath, OPEN_REFERENCE_AUDIO_FLAGS);
  } catch (error) {
    if (isNodeError(error, "ELOOP")) {
      throw new CompanionLocalTtsReferenceError(
        "reference_audio_forbidden",
        403,
        "Symbolic links are not permitted for reference_audio_path",
        { cause: error },
      );
    }
    if (isNodeError(error, "ENXIO")) {
      throw new CompanionLocalTtsReferenceError(
        "reference_audio_invalid",
        422,
        "reference_audio_path must point to a regular WAV file",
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
    const fdStat = await handle.stat({ bigint: true });
    if (!fdStat.isFile()) {
      throw new CompanionLocalTtsReferenceError(
        "reference_audio_invalid",
        422,
        "reference_audio_path must point to a regular WAV file",
      );
    }
    if (fdStat.nlink !== 1n) {
      throw new CompanionLocalTtsReferenceError(
        "reference_audio_forbidden",
        403,
        "Hard-linked files are not permitted for reference_audio_path",
      );
    }
    if (fdStat.dev !== preStat.dev || fdStat.ino !== preStat.ino) {
      throw new CompanionLocalTtsReferenceError(
        "reference_audio_forbidden",
        403,
        "reference_audio_path changed concurrently during open",
      );
    }
    if (
      fdStat.size < BigInt(MIN_WAV_HEADER_BYTES) ||
      fdStat.size > BigInt(MAX_REFERENCE_AUDIO_FILE_BYTES)
    ) {
      throw new CompanionLocalTtsReferenceError(
        "reference_audio_invalid",
        422,
        "Cloned voice reference audio clip is empty, truncated, or exceeds size limits",
      );
    }

    try {
      await verifyLinuxFdConfinement(handle.fd, expectedCanonicalFilePath, {
        mode: "read",
        label: "reference_audio_path",
      });
      await verifyParentConfinement(
        parentDir,
        pinnedParent,
        "reference_audio_path",
      );
      if (pinnedRoot && pinnedParent !== pinnedRoot) {
        await verifyParentConfinement(
          pinnedRoot.parentDir,
          pinnedRoot,
          "reference_audio_root",
        );
      }
    } catch (error) {
      throw new CompanionLocalTtsReferenceError(
        "reference_audio_forbidden",
        403,
        "reference_audio_path escaped the allowed voice companion clips directory",
        { cause: error },
      );
    }

    let postStat;
    try {
      postStat = await lstat(resolvedPath, { bigint: true });
    } catch (error) {
      throw new CompanionLocalTtsReferenceError(
        "reference_audio_unavailable",
        422,
        "Cloned voice reference audio clip could not be re-verified after open",
        { cause: error },
      );
    }
    if (
      postStat.isSymbolicLink() ||
      !postStat.isFile() ||
      postStat.nlink !== 1n ||
      postStat.dev !== fdStat.dev ||
      postStat.ino !== fdStat.ino
    ) {
      throw new CompanionLocalTtsReferenceError(
        "reference_audio_forbidden",
        403,
        "reference_audio_path changed concurrently after open",
      );
    }

    try {
      await verifyParentConfinement(
        parentDir,
        pinnedParent,
        "reference_audio_path",
      );
      if (pinnedRoot && pinnedParent !== pinnedRoot) {
        await verifyParentConfinement(
          pinnedRoot.parentDir,
          pinnedRoot,
          "reference_audio_root",
        );
      }
    } catch (error) {
      throw new CompanionLocalTtsReferenceError(
        "reference_audio_forbidden",
        403,
        "reference_audio_path escaped the allowed voice companion clips directory",
        { cause: error },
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
  } finally {
    await handle.close().catch(() => undefined);
  }

  return expectedCanonicalFilePath;
}
