import { realpathSync } from "node:fs";
import * as fsp from "node:fs/promises";
import path from "node:path";

import {
  isPathWithinRoot,
  normalizePlatformPath,
  stripWindowsExtendedPrefix,
} from "../local-models-storage.js";

export interface WorkspaceInspectError {
  readonly ok: false;
  readonly status: number;
  readonly code: string;
  readonly message: string;
}

export interface ConfinedWorkspaceTarget {
  readonly ok: true;
  readonly relPath: string;
  readonly relFromRoot: string;
  readonly absPath: string;
  readonly realPath: string;
}

const SENSITIVE_EXACT_NAMES = new Set([
  ".env",
  ".npmrc",
  ".pypirc",
  ".netrc",
  ".gitconfig",
  ".git-credentials",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
  "credentials",
  "credentials.json",
  "devices.json",
  "device-sessions.json",
  "local-account.json",
  "local-identity.key",
  "secrets.json",
  "secret.json",
  "master.key",
  "service-account.json",
  "kubeconfig",
]);

const SENSITIVE_DIR_SEGMENTS = new Set([
  ".ssh",
  ".aws",
  ".kube",
  ".gnupg",
  ".docker",
  ".azure",
  ".npm",
  "keychains",
]);

const SENSITIVE_DOT_DIR_NAMES = new Set([
  ".env",
  ".npmrc",
  ".pypirc",
  ".netrc",
]);

const SENSITIVE_ALLOWED_ENV_EXAMPLES = new Set([
  ".env.example",
  ".env.sample",
  ".env.template",
  ".env.defaults",
]);

const SENSITIVE_EXTENSIONS = new Set([".pem", ".key", ".p12", ".pfx", ".jks"]);

/**
 * Strips NTFS Alternate Data Stream suffixes (`:...`) and Windows trailing
 * dot/space aliases (`[. ]+`) from a single path segment so security checks
 * classify aliased paths fail-closed on every platform.
 */
export function canonicalizeSegmentForSecurityCheck(segment: string): string {
  const colonIdx = segment.indexOf(":");
  const withoutAds = colonIdx === -1 ? segment : segment.slice(0, colonIdx);
  return withoutAds.replace(/[. ]+$/u, "");
}

/**
 * Reports whether an absolute Windows path carries a colon outside its drive
 * prefix (indicating an NTFS Alternate Data Stream suffix on a file or dir).
 */
export function hasWindowsAdsPath(
  rawPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== "win32") return false;
  const stripped = stripWindowsExtendedPrefix(rawPath);
  const afterDrive = /^[A-Za-z]:/u.test(stripped)
    ? stripped.slice(2)
    : stripped;
  return afterDrive.includes(":");
}

export function tryNativeRealpathSync(targetPath: string): string {
  try {
    return realpathSync.native(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

export function hasGitInternalSegment(relPath: string): boolean {
  return relPath
    .split(/[\\/]/u)
    .some(
      (seg) =>
        canonicalizeSegmentForSecurityCheck(seg).toLowerCase() === ".git",
    );
}

export function hasSensitiveDirectorySegment(targetPath: string): boolean {
  const segments = targetPath.split(/[\\/]/u).filter(Boolean);
  if (segments.length === 0) return false;
  const lowerSegs = segments.map((s) =>
    canonicalizeSegmentForSecurityCheck(s).toLowerCase(),
  );
  for (let i = 0; i < lowerSegs.length; i += 1) {
    const seg = lowerSegs[i]!;
    if (seg === ".git" || SENSITIVE_DIR_SEGMENTS.has(seg)) {
      return true;
    }
    if (
      SENSITIVE_DOT_DIR_NAMES.has(seg) ||
      (seg.startsWith(".env.") && !SENSITIVE_ALLOWED_ENV_EXAMPLES.has(seg))
    ) {
      return true;
    }
    if (
      seg === ".config" &&
      i + 1 < lowerSegs.length &&
      (lowerSegs[i + 1] === "gcloud" ||
        lowerSegs[i + 1] === "gh" ||
        lowerSegs[i + 1] === "aws" ||
        lowerSegs[i + 1] === "helm" ||
        lowerSegs[i + 1] === "op")
    ) {
      return true;
    }
    if (
      seg === ".local" &&
      i + 2 < lowerSegs.length &&
      lowerSegs[i + 1] === "share" &&
      lowerSegs[i + 2] === "keyrings"
    ) {
      return true;
    }
  }
  return false;
}

export function isSensitiveFilePath(relPath: string): boolean {
  const segments = relPath.split(/[\\/]/u).filter(Boolean);
  if (segments.length === 0) return false;
  if (hasSensitiveDirectorySegment(relPath)) {
    return true;
  }
  const base = canonicalizeSegmentForSecurityCheck(
    segments[segments.length - 1]!,
  ).toLowerCase();
  if (SENSITIVE_ALLOWED_ENV_EXAMPLES.has(base)) {
    return false;
  }
  if (SENSITIVE_EXACT_NAMES.has(base)) {
    return true;
  }
  if (base.startsWith(".env.")) {
    return true;
  }
  if (base.startsWith(".") && base.endsWith("_history")) {
    return true;
  }
  if (
    base.startsWith("id_rsa.") ||
    base.startsWith("id_ed25519.") ||
    base.startsWith("id_ecdsa.")
  ) {
    return !base.endsWith(".pub");
  }
  const ext = path.extname(base);
  if (SENSITIVE_EXTENSIONS.has(ext)) {
    return true;
  }
  return false;
}

export function normalizeWorkspaceRelPath(
  rawPath: string | null | undefined,
): { readonly ok: true; readonly relPath: string } | WorkspaceInspectError {
  const input = rawPath ?? "";
  if (input === "" || input === ".") {
    return { ok: true, relPath: "" };
  }
  // Reject control characters, backslashes, and colons (NTFS ADS streams,
  // drive letters, and Git pathspec magic) across all segments.
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f\\:]/u.test(input)) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_PATH",
      message: "Workspace path contains disallowed characters.",
    };
  }
  if (/^\s|\s$/u.test(input)) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_PATH",
      message: "Workspace path cannot have leading or trailing whitespace.",
    };
  }
  if (input.startsWith("/")) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_PATH",
      message: "Workspace path must be relative.",
    };
  }
  const parts = input.split("/").filter((seg) => seg.length > 0);
  for (const seg of parts) {
    if (seg === "." || seg === "..") {
      return {
        ok: false,
        status: 400,
        code: "INVALID_PATH",
        message: "Path traversal segments are not permitted.",
      };
    }
    if (/^\s|[\s.]$/u.test(seg)) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_PATH",
        message:
          "Workspace path segments cannot have leading whitespace or end with a dot or whitespace.",
      };
    }
    const canonicalSeg = canonicalizeSegmentForSecurityCheck(seg);
    if (canonicalSeg === "" || canonicalSeg === "." || canonicalSeg === "..") {
      return {
        ok: false,
        status: 400,
        code: "INVALID_PATH",
        message: "Path traversal segments are not permitted.",
      };
    }
    if (canonicalSeg.toLowerCase() === ".git") {
      return {
        ok: false,
        status: 403,
        code: "FORBIDDEN_PATH",
        message: "Git internal metadata cannot be accessed directly.",
      };
    }
  }
  return { ok: true, relPath: parts.join("/") };
}

function mapRealpathError(error: unknown): WorkspaceInspectError {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT" || code === "ENOTDIR") {
    return {
      ok: false,
      status: 404,
      code: "NOT_FOUND",
      message: "Target path was not found in workspace.",
    };
  }
  return {
    ok: false,
    status: 403,
    code: "PATH_OUTSIDE_WORKSPACE",
    message: "Unable to verify target path confinement.",
  };
}

function finalizeConfinedTarget(
  canonicalRoot: string,
  normRelPath: string,
  absPath: string,
  rawRealPath: string,
): ConfinedWorkspaceTarget | WorkspaceInspectError {
  const realPath = normalizePlatformPath(rawRealPath, process.platform);
  if (!isPathWithinRoot(canonicalRoot, realPath, process.platform)) {
    return {
      ok: false,
      status: 403,
      code: "PATH_OUTSIDE_WORKSPACE",
      message: "Symlink resolves outside the workspace root.",
    };
  }
  const relFromRoot = path
    .relative(canonicalRoot, realPath)
    .split(path.sep)
    .join("/");
  if (hasGitInternalSegment(relFromRoot)) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN_PATH",
      message: "Git internal metadata cannot be accessed directly.",
    };
  }
  return {
    ok: true,
    relPath: normRelPath,
    relFromRoot,
    absPath,
    realPath,
  };
}

export function resolveConfinedTarget(
  rootReal: string,
  rawRelPath: string | null | undefined,
): ConfinedWorkspaceTarget | WorkspaceInspectError {
  const norm = normalizeWorkspaceRelPath(rawRelPath);
  if (!norm.ok) return norm;
  let canonicalRoot: string;
  try {
    canonicalRoot = normalizePlatformPath(
      realpathSync.native(rootReal),
      process.platform,
    );
  } catch (error) {
    return mapRealpathError(error);
  }
  const absPath =
    norm.relPath === ""
      ? canonicalRoot
      : path.join(canonicalRoot, norm.relPath);
  if (
    !isPathWithinRoot(canonicalRoot, path.resolve(absPath), process.platform)
  ) {
    return {
      ok: false,
      status: 403,
      code: "PATH_OUTSIDE_WORKSPACE",
      message: "Target path resolves outside the workspace root.",
    };
  }
  let rawRealPath: string;
  try {
    rawRealPath = realpathSync.native(absPath);
  } catch (error) {
    return mapRealpathError(error);
  }
  return finalizeConfinedTarget(
    canonicalRoot,
    norm.relPath,
    absPath,
    rawRealPath,
  );
}

export async function resolveConfinedTargetAsync(
  rootReal: string,
  rawRelPath: string | null | undefined,
): Promise<ConfinedWorkspaceTarget | WorkspaceInspectError> {
  const norm = normalizeWorkspaceRelPath(rawRelPath);
  if (!norm.ok) return norm;
  let canonicalRoot: string;
  try {
    canonicalRoot = normalizePlatformPath(
      await fsp.realpath(rootReal),
      process.platform,
    );
  } catch (error) {
    return mapRealpathError(error);
  }
  const absPath =
    norm.relPath === ""
      ? canonicalRoot
      : path.join(canonicalRoot, norm.relPath);
  if (
    !isPathWithinRoot(canonicalRoot, path.resolve(absPath), process.platform)
  ) {
    return {
      ok: false,
      status: 403,
      code: "PATH_OUTSIDE_WORKSPACE",
      message: "Target path resolves outside the workspace root.",
    };
  }
  let rawRealPath: string;
  try {
    rawRealPath = await fsp.realpath(absPath);
  } catch (error) {
    return mapRealpathError(error);
  }
  return finalizeConfinedTarget(
    canonicalRoot,
    norm.relPath,
    absPath,
    rawRealPath,
  );
}
