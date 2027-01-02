// Pure file-drop validation, TOCTOU-safe reading, and media-type inference for
// the Desktop Dynamic Island HUD. Zero runtime Electron imports.
import {
  type BigIntStats,
  constants as fsConstants,
  lstatSync,
  realpathSync,
} from "node:fs";
import { lstat, open, readlink, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  canonicalizeSegmentForSecurityCheck,
  hasWindowsAdsPath,
  hasWindowsReservedDeviceSegment,
  isHardlinkedRegularFile,
  isValidOpenedRegularFileIdentity,
  isValidPreOpenRegularFileIdentity,
  SENSITIVE_EXACT_NAMES,
  validateBigIntFileSize,
} from "./companion/workspace-path-guard.js";
import {
  isAbsolutePlatformPath,
  isCaseInsensitivePlatform,
  isWindowsDeviceNamespacePath,
  isWindowsUncPath,
  normalizePlatformPath,
  stripWindowsExtendedPrefix,
} from "./local-models-storage.js";
import { HOME_SENSITIVE_SUBPATHS } from "./workspace-grants.js";

export const MAX_DROP_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_DROP_TOTAL_BYTES = 50 * 1024 * 1024;
export const MAX_DROP_FILES = 5;
const DROP_READ_CHUNK_BYTES = 64 * 1024;

const BLOCKED_DROP_BASENAMES = new Set<string>([
  ".",
  "..",
  ...SENSITIVE_EXACT_NAMES,
]);

const BLOCKED_DROP_EXTENSIONS = new Set<string>([
  ".pem",
  ".key",
  ".p8",
  ".p12",
  ".pfx",
  ".kdbx",
  ".keychain",
  ".keychain-db",
]);

const MEDIA_TYPES: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
  ".csv": "text/csv",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".ts": "text/plain",
  ".tsx": "text/plain",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".py": "text/x-python",
  ".go": "text/plain",
  ".rs": "text/plain",
  ".html": "text/html",
  ".css": "text/css",
  ".zip": "application/zip",
  ".tar": "application/x-tar",
  ".gz": "application/gzip",
  ".docx":
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx":
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
};

function isSensitiveDropFilename(filename: string): boolean {
  const canonical = canonicalizeSegmentForSecurityCheck(filename);
  const lower = canonical.toLowerCase();
  if (!lower || BLOCKED_DROP_BASENAMES.has(lower)) return true;
  if (lower.startsWith(".env.")) return true;
  const ext = path.extname(lower);
  if (ext && BLOCKED_DROP_EXTENSIONS.has(ext)) return true;
  return false;
}

export function inferDropMediaType(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  return MEDIA_TYPES[ext] ?? "application/octet-stream";
}

export interface DropFileIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

export interface ReadValidatedDropOptions {
  readonly expectedIdentity?: DropFileIdentity;
  readonly homeDir?: string;
  readonly userDataDir?: string;
  readonly localServerRootDir?: string;
  readonly extraBlockedRoots?: readonly string[];
  readonly platform?: NodeJS.Platform;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly readlink?: (filePath: string) => Promise<string>;
}

export type ReadValidatedDropResult =
  | { readonly ok: true; readonly bytes: Buffer }
  | {
      readonly ok: false;
      readonly reason: "unsafe_path" | "too_large" | "unreadable";
    };

function hasUnsafeDropPathSyntax(
  filePath: string,
  platform: NodeJS.Platform,
): boolean {
  return (
    typeof filePath !== "string" ||
    filePath.length === 0 ||
    filePath.includes("\0") ||
    (platform === "win32" &&
      (isWindowsDeviceNamespacePath(filePath) ||
        isWindowsUncPath(filePath) ||
        hasWindowsAdsPath(filePath, "win32") ||
        hasWindowsReservedDeviceSegment(filePath)))
  );
}

function isAbsoluteForDropHost(
  filePath: string,
  platform: NodeJS.Platform,
): boolean {
  return platform === "win32"
    ? isAbsolutePlatformPath(filePath, "win32") ||
        (process.platform !== "win32" && path.isAbsolute(filePath))
    : path.isAbsolute(filePath);
}

function hasRelativeTraversalSegment(filePath: string): boolean {
  const stripped = stripWindowsExtendedPrefix(filePath);
  const parts = stripped.split(/[\\/]/u);
  return parts.some((seg) => seg === "." || seg === "..");
}

function normalizeExpectedDropPath(
  filePath: string,
  hostPlatform: NodeJS.Platform,
): string {
  if (hostPlatform === "win32") {
    return normalizePlatformPath(filePath, "win32");
  }
  const normalized = path.posix.normalize(filePath);
  // Direct unit-test callers on macOS may pass paths under /var/... or /tmp/...
  // without first canonicalizing through validateDropFilePath; expand only the
  // read-only macOS root symlinks so real user-controlled symlinks below them
  // remain strictly rejected.
  if (
    hostPlatform === "darwin" &&
    (normalized.startsWith("/var/") || normalized.startsWith("/tmp/"))
  ) {
    return `/private${normalized}`;
  }
  return normalized;
}

function sameCanonicalDropPath(
  actualRealPath: string,
  expectedPath: string,
  hostPlatform: NodeJS.Platform,
): boolean {
  const normalizedActual = normalizePlatformPath(actualRealPath, hostPlatform);
  return hostPlatform === "win32"
    ? normalizedActual.toLowerCase() === expectedPath.toLowerCase()
    : normalizedActual === expectedPath;
}

function matchesDropFileIdentity(
  stat: Pick<BigIntStats, "dev" | "ino">,
  expected: DropFileIdentity,
): boolean {
  const expectedIno = BigInt.asUintN(64, expected.ino);
  if (expected.dev < 0n || expectedIno === 0n) {
    return false;
  }
  return (
    stat.dev === expected.dev && BigInt.asUintN(64, stat.ino) === expectedIno
  );
}

async function verifyNoSymlinkAncestors(
  expectedPath: string,
  hostPlatform: NodeJS.Platform,
): Promise<"ok" | "unsafe_path" | "unreadable"> {
  if (hostPlatform === "win32") {
    const parsed = path.win32.parse(expectedPath);
    if (!parsed.root) return "unsafe_path";
    const dir = path.win32.dirname(expectedPath);
    const rel = dir.slice(parsed.root.length);
    const segments = rel.split("\\").filter(Boolean);
    let cursor = parsed.root;
    for (const seg of segments) {
      cursor = path.win32.join(cursor, seg);
      try {
        const st = await lstat(cursor, { bigint: true });
        if (st.isSymbolicLink() || !st.isDirectory()) {
          return "unsafe_path";
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        return code === "ELOOP" ? "unsafe_path" : "unreadable";
      }
    }
    return "ok";
  }

  const dir = path.posix.dirname(expectedPath);
  const segments = dir.split("/").filter(Boolean);
  let cursor = "";
  for (const seg of segments) {
    cursor = `${cursor}/${seg}`;
    try {
      const st = await lstat(cursor, { bigint: true });
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return "unsafe_path";
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      return code === "ELOOP" ? "unsafe_path" : "unreadable";
    }
  }
  return "ok";
}

function collectBlockedDropRoots(options: {
  readonly homeDir: string;
  readonly userDataDir?: string;
  readonly localServerRootDir?: string;
  readonly extraBlockedRoots?: readonly string[];
  readonly platform: NodeJS.Platform;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): readonly string[] {
  const {
    homeDir,
    userDataDir,
    localServerRootDir,
    extraBlockedRoots,
    platform,
    env,
  } = options;
  const homePath =
    platform === "win32" && isAbsolutePlatformPath(homeDir, "win32")
      ? path.win32
      : path;
  const blockedRoots: string[] = [
    ...HOME_SENSITIVE_SUBPATHS.map((sub) =>
      homePath.join(homeDir, ...sub.split("/")),
    ),
    homePath.join(homeDir, ".netrc"),
    homePath.join(homeDir, ".npmrc"),
    homePath.join(homeDir, ".pypirc"),
    homePath.join(homeDir, ".git-credentials"),
    "/Applications/LingerX.app",
    "/System",
    "/etc/shadow",
    "/private/etc/shadow",
    "/etc/master.passwd",
    "/private/etc/master.passwd",
    "/var/db",
    "/private/var/db",
    "/var/root",
    "/private/var/root",
  ];
  const lingerHomeEnv = env?.LINGER_HOME?.trim();
  if (lingerHomeEnv && isAbsoluteForDropHost(lingerHomeEnv, platform)) {
    blockedRoots.push(lingerHomeEnv);
  }
  if (platform === "win32" && env) {
    for (const appRoot of [env.APPDATA, env.LOCALAPPDATA]) {
      const trimmed = appRoot?.trim();
      if (trimmed && isAbsoluteForDropHost(trimmed, "win32")) {
        const appPathApi = isAbsolutePlatformPath(trimmed, "win32")
          ? path.win32
          : path;
        blockedRoots.push(
          appPathApi.join(trimmed, "Linger"),
          appPathApi.join(trimmed, "LingerX"),
          appPathApi.join(trimmed, "SimplexAI"),
        );
      }
    }
  }
  if (userDataDir) {
    blockedRoots.push(userDataDir);
  }
  const trimmedLocalServerRoot = localServerRootDir?.trim();
  if (
    trimmedLocalServerRoot &&
    isAbsoluteForDropHost(trimmedLocalServerRoot, platform)
  ) {
    blockedRoots.push(trimmedLocalServerRoot);
  }
  if (extraBlockedRoots) {
    for (const extraRoot of extraBlockedRoots) {
      const trimmed = extraRoot?.trim();
      if (trimmed && isAbsoluteForDropHost(trimmed, platform)) {
        blockedRoots.push(trimmed);
      }
    }
  }
  return [...new Set(blockedRoots)];
}

function hasBlockedDropBasename(
  rawPath: string,
  resolvedPath: string,
  platform: NodeJS.Platform,
): { readonly blocked: boolean; readonly filename: string } {
  const rawPathApi =
    platform === "win32" && isAbsolutePlatformPath(rawPath, "win32")
      ? path.win32
      : path;
  const resolvedPathApi =
    platform === "win32" && isAbsolutePlatformPath(resolvedPath, "win32")
      ? path.win32
      : path;
  const filename = resolvedPathApi.basename(resolvedPath);
  return {
    blocked:
      isSensitiveDropFilename(rawPathApi.basename(rawPath)) ||
      isSensitiveDropFilename(filename),
    filename,
  };
}

async function isBlockedDropTargetAsync(
  rawPath: string,
  resolvedPath: string,
  options: {
    readonly homeDir?: string;
    readonly userDataDir?: string;
    readonly localServerRootDir?: string;
    readonly extraBlockedRoots?: readonly string[];
    readonly platform: NodeJS.Platform;
    readonly env?: Readonly<Record<string, string | undefined>>;
  },
): Promise<boolean> {
  const homeDir = options.homeDir ?? os.homedir();
  const env = options.env ?? process.env;
  const blockedRoots = collectBlockedDropRoots({
    homeDir,
    userDataDir: options.userDataDir,
    localServerRootDir: options.localServerRootDir,
    extraBlockedRoots: options.extraBlockedRoots,
    platform: options.platform,
    env,
  });
  for (const root of blockedRoots) {
    let realRoot: string;
    try {
      realRoot = await realpath(root);
    } catch {
      realRoot = root;
    }
    if (
      isInsideOrEqual(rawPath, root, options.platform) ||
      isInsideOrEqual(resolvedPath, root, options.platform) ||
      isInsideOrEqual(resolvedPath, realRoot, options.platform)
    ) {
      return true;
    }
  }
  return hasBlockedDropBasename(rawPath, resolvedPath, options.platform)
    .blocked;
}

export async function readValidatedDropFile(
  resolvedPath: string,
  maxBytes: number,
  options: ReadValidatedDropOptions = {},
): Promise<ReadValidatedDropResult> {
  const hostPlatform = process.platform;
  const targetPlatform = options.platform ?? hostPlatform;
  if (
    hasUnsafeDropPathSyntax(resolvedPath, targetPlatform) ||
    !isAbsoluteForDropHost(resolvedPath, targetPlatform) ||
    hasRelativeTraversalSegment(resolvedPath) ||
    /[\\/]$/u.test(resolvedPath)
  ) {
    return { ok: false, reason: "unsafe_path" };
  }
  if (
    options.expectedIdentity &&
    (options.expectedIdentity.dev < 0n ||
      BigInt.asUintN(64, options.expectedIdentity.ino) === 0n)
  ) {
    return { ok: false, reason: "unsafe_path" };
  }

  const expectedPath = normalizeExpectedDropPath(resolvedPath, hostPlatform);
  const preAncestors = await verifyNoSymlinkAncestors(
    expectedPath,
    hostPlatform,
  );
  if (preAncestors !== "ok") {
    return { ok: false, reason: preAncestors };
  }

  let linfo: BigIntStats;
  try {
    linfo = await lstat(expectedPath, { bigint: true });
  } catch {
    return { ok: false, reason: "unreadable" };
  }
  if (
    isHardlinkedRegularFile(linfo) ||
    !isValidPreOpenRegularFileIdentity(linfo)
  ) {
    return { ok: false, reason: "unsafe_path" };
  }
  if (
    options.expectedIdentity &&
    !matchesDropFileIdentity(linfo, options.expectedIdentity)
  ) {
    return { ok: false, reason: "unsafe_path" };
  }

  let realBefore: string;
  try {
    realBefore = await realpath(expectedPath);
  } catch {
    return { ok: false, reason: "unreadable" };
  }
  if (
    !sameCanonicalDropPath(realBefore, expectedPath, hostPlatform) ||
    (targetPlatform === "win32" &&
      (isWindowsDeviceNamespacePath(realBefore) ||
        isWindowsUncPath(realBefore) ||
        hasWindowsAdsPath(realBefore, "win32") ||
        hasWindowsReservedDeviceSegment(realBefore))) ||
    (await isBlockedDropTargetAsync(resolvedPath, realBefore, {
      homeDir: options.homeDir,
      userDataDir: options.userDataDir,
      localServerRootDir: options.localServerRootDir,
      extraBlockedRoots: options.extraBlockedRoots,
      platform: targetPlatform,
      env: options.env,
    }))
  ) {
    return { ok: false, reason: "unsafe_path" };
  }

  const maxBytesBig = BigInt(Math.max(0, Math.floor(maxBytes)));
  if (linfo.size > maxBytesBig) {
    return { ok: false, reason: "too_large" };
  }
  const flags =
    fsConstants.O_RDONLY |
    (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0) |
    (typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0);
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(expectedPath, flags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ELOOP") {
      return { ok: false, reason: "unsafe_path" };
    }
    return { ok: false, reason: "unreadable" };
  }
  try {
    const stat = await handle.stat({ bigint: true });
    if (
      isHardlinkedRegularFile(stat) ||
      !isValidOpenedRegularFileIdentity(linfo, stat)
    ) {
      return { ok: false, reason: "unsafe_path" };
    }
    if (
      options.expectedIdentity &&
      !matchesDropFileIdentity(stat, options.expectedIdentity)
    ) {
      return { ok: false, reason: "unsafe_path" };
    }

    if (targetPlatform === "linux") {
      const readlinkFn = options.readlink ?? readlink;
      const fdLink = await readlinkFn(
        `/proc/self/fd/${String(handle.fd)}`,
      ).catch(() => null);
      if (
        !fdLink ||
        fdLink.endsWith(" (deleted)") ||
        normalizePlatformPath(fdLink, "linux") !== expectedPath
      ) {
        return { ok: false, reason: "unsafe_path" };
      }
    }

    const postAncestors = await verifyNoSymlinkAncestors(
      expectedPath,
      hostPlatform,
    );
    if (postAncestors !== "ok") {
      return { ok: false, reason: "unsafe_path" };
    }
    const realAfter = await realpath(expectedPath);
    if (!sameCanonicalDropPath(realAfter, expectedPath, hostPlatform)) {
      return { ok: false, reason: "unsafe_path" };
    }
    const postLinfo = await lstat(expectedPath, { bigint: true });
    if (
      isHardlinkedRegularFile(postLinfo) ||
      !isValidOpenedRegularFileIdentity(postLinfo, stat) ||
      (options.expectedIdentity &&
        !matchesDropFileIdentity(postLinfo, options.expectedIdentity))
    ) {
      return { ok: false, reason: "unsafe_path" };
    }

    const sizeCheck = validateBigIntFileSize(stat.size);
    if (!sizeCheck.ok) {
      return { ok: false, reason: "unreadable" };
    }
    if (stat.size > maxBytesBig) {
      return { ok: false, reason: "too_large" };
    }
    const chunkSize = Math.min(
      DROP_READ_CHUNK_BYTES,
      Math.max(1, maxBytes + 1),
    );
    const buf = Buffer.allocUnsafe(chunkSize);
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        return { ok: false, reason: "too_large" };
      }
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
    }
    return { ok: true, bytes: Buffer.concat(chunks, total) };
  } catch {
    return { ok: false, reason: "unreadable" };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export type DropFileValidationResult =
  | {
      readonly ok: true;
      readonly resolvedPath: string;
      readonly filename: string;
      readonly size: number;
      readonly mediaType: string;
      readonly dev: bigint;
      readonly ino: bigint;
    }
  | {
      readonly ok: false;
      readonly reason: "unsafe_path" | "too_large" | "unreadable";
    };

function canonicalizePathSegmentsForCompare(
  normalized: string,
  platform: NodeJS.Platform,
): string {
  const slashNormalized = normalized.replace(/\\/gu, "/");
  const hasLeadingSlash = slashNormalized.startsWith("/");
  const parts = slashNormalized.split("/");
  const out: string[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    if (part.length === 0) continue;
    if (i === 0 && platform === "win32" && /^[A-Za-z]:$/u.test(part)) {
      out.push(part);
      continue;
    }
    const cleaned = canonicalizeSegmentForSecurityCheck(part);
    if (cleaned.length > 0) out.push(cleaned);
  }
  return `${hasLeadingSlash ? "/" : ""}${out.join("/")}`;
}

function normalizePathForCompare(
  filePath: string,
  platform: NodeJS.Platform,
): string {
  const stripped =
    platform === "win32" ? stripWindowsExtendedPrefix(filePath) : filePath;
  const normalized =
    platform === "win32" && isAbsolutePlatformPath(stripped, "win32")
      ? path.win32.normalize(stripped)
      : path.resolve(stripped);
  const canonical = canonicalizePathSegmentsForCompare(normalized, platform);
  return isCaseInsensitivePlatform(platform)
    ? canonical.toLowerCase()
    : canonical;
}

function isInsideOrEqual(
  candidate: string,
  blockedRoot: string,
  platform: NodeJS.Platform,
): boolean {
  const normCandidate = normalizePathForCompare(candidate, platform);
  const normRoot = normalizePathForCompare(blockedRoot, platform);
  if (normCandidate === normRoot) return true;
  const prefix = normRoot.endsWith("/") ? normRoot : `${normRoot}/`;
  return normCandidate.startsWith(prefix);
}

/**
 * Validates a dropped local file before reading or uploading: rejects symlinks,
 * directories, files larger than 20 MB, Win32 device namespace paths, and
 * sensitive credential/app locations aligned with workspace-grant guards.
 */
export function validateDropFilePath(
  filePath: string,
  options: {
    readonly homeDir?: string;
    readonly userDataDir?: string;
    readonly localServerRootDir?: string;
    readonly extraBlockedRoots?: readonly string[];
    readonly maxBytes?: number;
    readonly platform?: NodeJS.Platform;
    readonly env?: Readonly<Record<string, string | undefined>>;
  } = {},
): DropFileValidationResult {
  const platform = options.platform ?? process.platform;
  const maxBytes = options.maxBytes ?? MAX_DROP_FILE_BYTES;
  const homeDir = options.homeDir ?? os.homedir();

  if (
    hasUnsafeDropPathSyntax(filePath, platform) ||
    !isAbsoluteForDropHost(filePath, platform)
  ) {
    return { ok: false, reason: "unsafe_path" };
  }

  let linfo: BigIntStats;
  try {
    linfo = lstatSync(filePath, { bigint: true });
  } catch {
    return { ok: false, reason: "unreadable" };
  }

  if (
    isHardlinkedRegularFile(linfo) ||
    !isValidPreOpenRegularFileIdentity(linfo)
  ) {
    return { ok: false, reason: "unsafe_path" };
  }
  const sizeCheck = validateBigIntFileSize(linfo.size);
  if (!sizeCheck.ok) {
    return { ok: false, reason: "unreadable" };
  }
  if (linfo.size > BigInt(Math.max(0, Math.floor(maxBytes)))) {
    return { ok: false, reason: "too_large" };
  }

  let resolvedPath: string;
  try {
    resolvedPath = realpathSync(filePath);
  } catch {
    return { ok: false, reason: "unreadable" };
  }
  if (
    platform === "win32" &&
    (isWindowsDeviceNamespacePath(resolvedPath) ||
      isWindowsUncPath(resolvedPath) ||
      hasWindowsAdsPath(resolvedPath, "win32") ||
      hasWindowsReservedDeviceSegment(resolvedPath))
  ) {
    return { ok: false, reason: "unsafe_path" };
  }

  const env = options.env ?? process.env;
  const blockedRoots = collectBlockedDropRoots({
    homeDir,
    userDataDir: options.userDataDir,
    localServerRootDir: options.localServerRootDir,
    extraBlockedRoots: options.extraBlockedRoots,
    platform,
    env,
  });

  for (const root of blockedRoots) {
    let realRoot: string;
    try {
      realRoot = realpathSync(root);
    } catch {
      realRoot = root;
    }
    if (
      isInsideOrEqual(filePath, root, platform) ||
      isInsideOrEqual(resolvedPath, root, platform) ||
      isInsideOrEqual(resolvedPath, realRoot, platform)
    ) {
      return { ok: false, reason: "unsafe_path" };
    }
  }

  const { blocked, filename } = hasBlockedDropBasename(
    filePath,
    resolvedPath,
    platform,
  );
  if (blocked) {
    return { ok: false, reason: "unsafe_path" };
  }

  return {
    ok: true,
    resolvedPath,
    filename,
    size: sizeCheck.sizeBytes,
    mediaType: inferDropMediaType(filename),
    dev: linfo.dev,
    ino: BigInt.asUintN(64, linfo.ino),
  };
}
