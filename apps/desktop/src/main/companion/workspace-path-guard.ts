import fs, {
  constants as fsConstants,
  type BigIntStats,
  type Stats,
} from "node:fs";
import fsp, { type FileHandle } from "node:fs/promises";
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

export interface ConfinedFileReadData {
  readonly ok: true;
  readonly sizeBytes: number;
  readonly bytes: Buffer;
}

export interface RegularFileLinkStat {
  isFile(): boolean;
  readonly nlink: number | bigint;
}

export interface RegularFileIdentityBigIntStat {
  isFile(): boolean;
  isSymbolicLink(): boolean;
  readonly nlink: bigint;
  readonly dev: bigint;
  readonly ino: bigint;
}

/**
 * Reports whether `stat` describes a regular file with multiple hardlinks.
 * Directories naturally have `nlink >= 2` on POSIX and must never be rejected.
 */
export function isHardlinkedRegularFile(stat: RegularFileLinkStat): boolean {
  if (!stat.isFile()) return false;
  return typeof stat.nlink === "bigint" ? stat.nlink > 1n : stat.nlink > 1;
}

export function validateOpenedRegularFileStat(
  stat: RegularFileLinkStat,
  hardlinkMessage = "Hardlinked files cannot be inspected.",
): WorkspaceInspectError | null {
  if (!stat.isFile()) {
    return {
      ok: false,
      status: 400,
      code: "NOT_A_FILE",
      message: "Target path is not a regular file.",
    };
  }
  if (isHardlinkedRegularFile(stat)) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN_PATH",
      message: hardlinkMessage,
    };
  }
  return null;
}

/**
 * Verifies a pre-open BigInt `lstat` describes an ordinary non-symlink,
 * single-link regular file (`nlink === 1n`, rejecting virtual/network filesystems
 * reporting `0n`) with a non-zero 64-bit unsigned inode (accepting bit-63-set
 * NTFS FileIds decoded as signed BigInt64) and non-negative device.
 */
export function isValidPreOpenRegularFileIdentity(
  preOpenStat: RegularFileIdentityBigIntStat,
): boolean {
  return (
    !preOpenStat.isSymbolicLink() &&
    preOpenStat.isFile() &&
    preOpenStat.nlink === 1n &&
    preOpenStat.dev >= 0n &&
    BigInt.asUintN(64, preOpenStat.ino) !== 0n
  );
}

/**
 * Verifies that an opened file descriptor's 64-bit BigInt `fstat` matches the
 * pre-open BigInt `lstat` without precision loss and never fails open on zero
 * 64-bit inodes or negative device values.
 */
export function isValidOpenedRegularFileIdentity(
  preOpenStat: RegularFileIdentityBigIntStat,
  openedStat: Pick<
    RegularFileIdentityBigIntStat,
    "isFile" | "nlink" | "dev" | "ino"
  >,
): boolean {
  if (!isValidPreOpenRegularFileIdentity(preOpenStat)) {
    return false;
  }
  const preIno = BigInt.asUintN(64, preOpenStat.ino);
  const openedIno = BigInt.asUintN(64, openedStat.ino);
  if (
    !openedStat.isFile() ||
    openedStat.nlink < 0n ||
    openedStat.nlink > 1n ||
    openedStat.dev < 0n ||
    openedIno === 0n
  ) {
    return false;
  }
  return openedIno === preIno && openedStat.dev === preOpenStat.dev;
}

export function validatePreOpenRegularFileIdentity(
  preOpenStat: RegularFileIdentityBigIntStat,
  hardlinkMessage = "Hardlinked files cannot be inspected.",
): WorkspaceInspectError | null {
  if (preOpenStat.isSymbolicLink()) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN_PATH",
      message: "Unexpected symlink swap while opening workspace file.",
    };
  }
  const baseErr = validateOpenedRegularFileStat(preOpenStat, hardlinkMessage);
  if (baseErr) return baseErr;
  if (!isValidPreOpenRegularFileIdentity(preOpenStat)) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN_PATH",
      message: "Unable to verify regular file identity.",
    };
  }
  return null;
}

export function validateOpenedRegularFileIdentity(
  preOpenStat: RegularFileIdentityBigIntStat,
  openedStat: Pick<
    RegularFileIdentityBigIntStat,
    "isFile" | "nlink" | "dev" | "ino"
  >,
  hardlinkMessage = "Hardlinked files cannot be inspected.",
): WorkspaceInspectError | null {
  if (isHardlinkedRegularFile(openedStat)) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN_PATH",
      message: hardlinkMessage,
    };
  }
  if (!isValidOpenedRegularFileIdentity(preOpenStat, openedStat)) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN_PATH",
      message: "Hardlinked or modified files cannot be inspected.",
    };
  }
  return null;
}

export function validateBigIntFileSize(
  size: bigint,
): { readonly ok: true; readonly sizeBytes: number } | WorkspaceInspectError {
  if (size < 0n || size > BigInt(Number.MAX_SAFE_INTEGER)) {
    return {
      ok: false,
      status: 403,
      code: "READ_FAILED",
      message: "Unable to read workspace file.",
    };
  }
  return { ok: true, sizeBytes: Number(size) };
}

const DISALLOWED_EXACT_UNIX_ROOTS: ReadonlySet<string> = new Set([
  "/",
  "/home",
  "/users",
  "/tmp",
  "/opt",
  "/private",
  "/private/tmp",
  "/volumes",
]);

const DISALLOWED_SUBTREE_UNIX_ROOTS: readonly string[] = [
  "/etc",
  "/private/etc",
  "/usr",
  "/bin",
  "/sbin",
  "/lib",
  "/lib64",
  "/proc",
  "/sys",
  "/dev",
  "/boot",
  "/root",
  "/system",
  "/library",
  "/applications",
];

function isPosixEqualOrInside(prefix: string, target: string): boolean {
  if (target === prefix) return true;
  const withSlash = prefix.endsWith("/") ? prefix : `${prefix}/`;
  return target.startsWith(withSlash);
}

/**
 * Checks whether a POSIX-style path targets a disallowed OS root or system
 * subtree across all platforms, while still allowing strict child directories
 * inside the active host temp directory (such as macOS `/private/var/folders/.../T/<repo>`).
 */
export function isDisallowedPosixSystemPath(
  posixPath: string,
  allowedTempBasesLower: readonly string[],
): boolean {
  const normalized = path.posix
    .normalize(posixPath.replace(/\\/gu, "/"))
    .replace(/\/+$/u, "")
    .toLowerCase();
  const canonical = normalized === "" ? "/" : normalized;
  if (DISALLOWED_EXACT_UNIX_ROOTS.has(canonical)) return true;
  for (const prefix of DISALLOWED_SUBTREE_UNIX_ROOTS) {
    if (isPosixEqualOrInside(prefix, canonical)) return true;
  }
  if (
    isPosixEqualOrInside("/var", canonical) ||
    isPosixEqualOrInside("/private/var", canonical)
  ) {
    const isStrictTempChild = allowedTempBasesLower.some(
      (base) =>
        base.length > 0 &&
        canonical !== base &&
        isPosixEqualOrInside(base, canonical),
    );
    if (!isStrictTempChild) {
      return true;
    }
  }
  return false;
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
  "credential.json",
  "credentials.json",
  "devices.json",
  "device-sessions.json",
  "local-account.json",
  "local-identity.key",
  "owner.json",
  "user.env",
  "private.env",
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

export const HOME_SENSITIVE_SUBPATHS = [
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".docker",
  ".azure",
  ".config/gcloud",
  ".config/gh",
  ".linger",
  ".lingerx",
  ".orca",
  ".simplexai",
  "Library/Keychains",
  "Library/Application Support/Linger",
  "Library/Application Support/LingerX",
  "Library/Application Support/SimplexAI",
  ".config/Linger",
  ".config/LingerX",
  ".config/SimplexAI",
  ".local/share/keyrings",
  ".local/share/Linger",
  ".local/share/LingerX",
  ".local/share/SimplexAI",
  "AppData/Roaming/Linger",
  "AppData/Roaming/LingerX",
  "AppData/Roaming/SimplexAI",
  "AppData/Local/Linger",
  "AppData/Local/LingerX",
  "AppData/Local/SimplexAI",
] as const;

export const HOME_EXACT_PROTECTED_CONTAINERS = [
  "Library",
  "Library/Application Support",
  "AppData",
  "AppData/Roaming",
  "AppData/Local",
  ".config",
  ".local",
  ".local/share",
  ".local/state",
] as const;

const HOME_SENSITIVE_SUBPATH_SEGMENTS: readonly (readonly string[])[] =
  HOME_SENSITIVE_SUBPATHS.map((sub) => sub.toLowerCase().split("/"));

const HOME_EXACT_PROTECTED_CONTAINER_LOWER = new Set<string>(
  HOME_EXACT_PROTECTED_CONTAINERS.map((c) => c.toLowerCase()),
);

/**
 * Reports whether `rawPath` contains any protected user-home app-data segment
 * sequence from `HOME_SENSITIVE_SUBPATHS` after Windows ADS/dot/space folding.
 */
export function hasProtectedHomeSubpathSegment(rawPath: string): boolean {
  const segsLower = splitCanonicalSecuritySegmentsLower(rawPath);
  return matchesAnySubpathSegmentPattern(
    segsLower,
    HOME_SENSITIVE_SUBPATH_SEGMENTS,
  );
}

/**
 * Reports whether a canonicalized Windows drive path (`C:\Users\<user>\...`)
 * targets a protected user-home container or app-data subtree.
 */
export function isProtectedWindowsUserProfileSubpath(
  canonicalWinPath: string,
): boolean {
  const winPosix = canonicalWinPath
    .replace(/\\/gu, "/")
    .replace(/\/+$/u, "")
    .toLowerCase();
  const match = /^[a-z]:\/users\/[^/]+\/(.+)$/u.exec(winPosix);
  if (!match) return false;
  const userSub = match[1]!;
  if (HOME_EXACT_PROTECTED_CONTAINER_LOWER.has(userSub)) return true;
  return HOME_SENSITIVE_SUBPATHS.some((sub) => {
    const subLower = sub.toLowerCase();
    return (
      userSub === subLower ||
      userSub.startsWith(`${subLower}/`) ||
      subLower.startsWith(`${userSub}/`)
    );
  });
}

/**
 * Splits `rawPath` into lowercased security-canonicalized path segments (with
 * NTFS ADS suffixes and trailing dots/spaces removed, preserving a leading
 * Windows drive token).
 */
export function splitCanonicalSecuritySegmentsLower(rawPath: string): string[] {
  const stripped = stripWindowsExtendedPrefix(rawPath).replace(/\\/gu, "/");
  return stripped
    .split("/")
    .filter((seg) => seg.length > 0)
    .map((seg, idx) =>
      idx === 0 && /^[A-Za-z]:$/u.test(seg)
        ? seg.toLowerCase()
        : canonicalizeSegmentForSecurityCheck(seg).toLowerCase(),
    )
    .filter((seg) => seg.length > 0);
}

/**
 * Reports whether any contiguous segment subsequence of `segmentsLower` matches
 * any lowercased multi-segment `patterns` entry.
 */
export function matchesAnySubpathSegmentPattern(
  segmentsLower: readonly string[],
  patterns: readonly (readonly string[])[],
): boolean {
  for (const pattern of patterns) {
    if (pattern.length === 0 || segmentsLower.length < pattern.length) continue;
    for (let i = 0; i <= segmentsLower.length - pattern.length; i += 1) {
      let matched = true;
      for (let j = 0; j < pattern.length; j += 1) {
        if (segmentsLower[i + j] !== pattern[j]) {
          matched = false;
          break;
        }
      }
      if (matched) return true;
    }
  }
  return false;
}

export function tryNativeRealpathSync(targetPath: string): string {
  try {
    return fs.realpathSync.native(targetPath);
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

export function isSensitiveWorkspaceDirPath(fullPath: string): boolean {
  return (
    hasSensitiveDirectorySegment(fullPath) ||
    hasProtectedHomeSubpathSegment(fullPath)
  );
}

export function isSensitiveWorkspaceFilePath(
  rootReal: string,
  relPath: string,
  realPath?: string,
): boolean {
  const joined = relPath ? path.join(rootReal, relPath) : rootReal;
  return (
    isSensitiveWorkspaceDirPath(rootReal) ||
    isSensitiveWorkspaceDirPath(joined) ||
    (realPath !== undefined &&
      (isSensitiveWorkspaceDirPath(realPath) ||
        isSensitiveFilePath(realPath))) ||
    isSensitiveFilePath(relPath) ||
    isSensitiveFilePath(joined)
  );
}

export function isSensitiveFilePath(relPath: string): boolean {
  const segments = relPath.split(/[\\/]/u).filter(Boolean);
  if (segments.length === 0) return false;
  if (hasSensitiveDirectorySegment(relPath)) return true;
  const base = canonicalizeSegmentForSecurityCheck(
    segments[segments.length - 1]!,
  ).toLowerCase();
  if (SENSITIVE_ALLOWED_ENV_EXAMPLES.has(base)) return false;
  if (
    SENSITIVE_EXACT_NAMES.has(base) ||
    base.startsWith(".env.") ||
    (base.startsWith(".") && base.endsWith("_history"))
  ) {
    return true;
  }
  if (
    base.startsWith("id_rsa.") ||
    base.startsWith("id_ed25519.") ||
    base.startsWith("id_ecdsa.")
  ) {
    return !base.endsWith(".pub");
  }
  return SENSITIVE_EXTENSIONS.has(path.extname(base));
}

const WINDOWS_RESERVED_DEVICE_NAME_RE =
  /^(?:con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3]|conin\$|conout\$)[ \t]*(?:\.|$)/;

function toAsciiLowerCase(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    out +=
      code >= 0x41 && code <= 0x5a ? String.fromCharCode(code + 32) : value[i]!;
  }
  return out;
}

function isWindowsReservedDeviceSegment(canonicalSeg: string): boolean {
  return WINDOWS_RESERVED_DEVICE_NAME_RE.test(toAsciiLowerCase(canonicalSeg));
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
    if (isWindowsReservedDeviceSegment(canonicalSeg)) {
      return {
        ok: false,
        status: 400,
        code: "INVALID_PATH",
        message: "Workspace path contains a reserved Windows device name.",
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
      fs.realpathSync.native(rootReal),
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
  let targetStat: Stats;
  try {
    rawRealPath = fs.realpathSync.native(absPath);
    targetStat = fs.lstatSync(rawRealPath);
  } catch (error) {
    return mapRealpathError(error);
  }
  const finalized = finalizeConfinedTarget(
    canonicalRoot,
    norm.relPath,
    absPath,
    rawRealPath,
  );
  if (!finalized.ok) return finalized;
  if (isHardlinkedRegularFile(targetStat)) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN_PATH",
      message: "Hardlinked files cannot be inspected.",
    };
  }
  return finalized;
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
  let targetStat: Stats;
  try {
    rawRealPath = await fsp.realpath(absPath);
    targetStat = await fsp.lstat(rawRealPath);
  } catch (error) {
    return mapRealpathError(error);
  }
  const finalized = finalizeConfinedTarget(
    canonicalRoot,
    norm.relPath,
    absPath,
    rawRealPath,
  );
  if (!finalized.ok) return finalized;
  if (isHardlinkedRegularFile(targetStat)) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN_PATH",
      message: "Hardlinked files cannot be inspected.",
    };
  }
  return finalized;
}

/**
 * Atomically opens and reads a bounded prefix of a confined regular file while
 * refusing symlinks, FIFOs, TOCTOU inode swaps, and hardlinked regular files.
 */
export async function readConfinedRegularFileAsync(
  realPath: string,
  maxBytes: number,
): Promise<ConfinedFileReadData | WorkspaceInspectError> {
  let linfo: BigIntStats;
  try {
    linfo = await fsp.lstat(realPath, { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        message: "File not found.",
      };
    }
    return {
      ok: false,
      status: 403,
      code: "READ_FAILED",
      message: "Unable to read workspace file.",
    };
  }
  const preStatErr = validatePreOpenRegularFileIdentity(
    linfo,
    "Hardlinked files cannot be read.",
  );
  if (preStatErr) return preStatErr;

  const openFlags =
    fsConstants.O_RDONLY |
    (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0) |
    (typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0);

  let handle: FileHandle | undefined;
  try {
    handle = await fsp.open(realPath, openFlags);
    const st = await handle.stat({ bigint: true });
    const postErr = validateOpenedRegularFileIdentity(
      linfo,
      st,
      "Hardlinked files cannot be read.",
    );
    if (postErr) return postErr;
    const sizeCheck = validateBigIntFileSize(st.size);
    if (!sizeCheck.ok) return sizeCheck;
    const maxBytesBig = BigInt(Math.max(0, Math.floor(maxBytes)));
    const toRead = Number(st.size < maxBytesBig ? st.size : maxBytesBig);
    const buf = Buffer.alloc(toRead);
    let bytesRead = 0;
    while (bytesRead < toRead) {
      const { bytesRead: n } = await handle.read(
        buf,
        bytesRead,
        toRead - bytesRead,
        bytesRead,
      );
      if (n <= 0) break;
      bytesRead += n;
    }
    return {
      ok: true,
      sizeBytes: sizeCheck.sizeBytes,
      bytes: buf.subarray(0, bytesRead),
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return {
        ok: false,
        status: 404,
        code: "NOT_FOUND",
        message: "File not found.",
      };
    }
    if (code === "EISDIR") {
      return {
        ok: false,
        status: 400,
        code: "NOT_A_FILE",
        message: "Target path is not a regular file.",
      };
    }
    if (code === "ELOOP") {
      return {
        ok: false,
        status: 403,
        code: "FORBIDDEN_PATH",
        message: "Unexpected symlink swap while opening workspace file.",
      };
    }
    return {
      ok: false,
      status: 403,
      code: "READ_FAILED",
      message: "Unable to read workspace file.",
    };
  } finally {
    if (handle !== undefined) {
      await handle.close().catch(() => undefined);
    }
  }
}

/**
 * Reports whether a working-tree path appearing in a git diff is unsafe to
 * expose (invalid relative path, hardlinked regular file, escaping or sensitive
 * symlink target, or unreadable metadata). Missing paths (deleted files) return
 * false so ordinary deletion diffs remain visible.
 */
export async function isUnsafeWorkingTreeDiffTargetAsync(
  rootReal: string,
  relPath: string,
): Promise<boolean> {
  const norm = normalizeWorkspaceRelPath(relPath);
  if (!norm.ok) return true;
  if (!norm.relPath) return true;
  const candidateAbs = path.join(rootReal, norm.relPath);
  let lst: BigIntStats;
  try {
    lst = await fsp.lstat(candidateAbs, { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return false;
    }
    return true;
  }
  if (isHardlinkedRegularFile(lst)) return true;
  const confined = await resolveConfinedTargetAsync(rootReal, norm.relPath);
  if (
    !confined.ok ||
    isSensitiveWorkspaceFilePath(
      rootReal,
      confined.relFromRoot,
      confined.realPath,
    )
  ) {
    return true;
  }
  return false;
}
