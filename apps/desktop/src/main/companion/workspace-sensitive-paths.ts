import path from "node:path";

import { stripWindowsExtendedPrefix } from "../local-models-storage.js";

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

export const SENSITIVE_EXACT_NAMES: ReadonlySet<string> = new Set([
  ".env",
  ".envrc",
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
  ".credentials.json",
  "auth.json",
  "oauth_creds.json",
  "api-key",
  "byok.json",
  "self-hosted.json",
  "gateway.json",
  "unified-gateway-secret.json",
  "daemon-identity.json",
  "caller.key",
  "control.key",
  "launch.html",
  "local-account.json",
  "local-identity.key",
  "postgres-password",
  "cookies",
  "cookies-journal",
  "devices.json",
  "device-sessions.json",
  "tls-key.pem",
  "companion-vault.key",
  "companion-entitlement.jwt",
  "companion-recovery.txt",
  "credential-vault.key",
  "credential-vault.enc",
  "credential-vault.meta.json",
  "credential-vault.fallback.key",
  "owner.json",
  "user.env",
  "private.env",
  "secrets.json",
  "secret.json",
  "master.key",
  "service-account.json",
  "kubeconfig",
  "shadow",
  "master.passwd",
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
  ".codex",
  ".claude",
  ".pi",
  ".gemini",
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

export function isWindowsReservedDeviceSegment(canonicalSeg: string): boolean {
  return WINDOWS_RESERVED_DEVICE_NAME_RE.test(toAsciiLowerCase(canonicalSeg));
}

/**
 * Reports whether any segment of `rawPath` (excluding a leading drive token)
 * names a reserved Windows DOS device (`CON`, `PRN`, `AUX`, `NUL`, `COM0-9`,
 * `LPT0-9`, `CONIN$`, `CONOUT$`, including superscripts and extensions).
 */
export function hasWindowsReservedDeviceSegment(rawPath: string): boolean {
  const stripped = stripWindowsExtendedPrefix(rawPath);
  const parts = stripped.split(/[\\/]/u);
  for (let i = 0; i < parts.length; i += 1) {
    const seg = parts[i]!;
    if (seg.length === 0) continue;
    if (i === 0 && /^[A-Za-z]:$/u.test(seg)) continue;
    const canonical = canonicalizeSegmentForSecurityCheck(seg);
    if (canonical.length > 0 && isWindowsReservedDeviceSegment(canonical)) {
      return true;
    }
  }
  return false;
}
