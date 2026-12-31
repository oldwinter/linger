// Pure file-drop validation, TOCTOU-safe reading, and media-type inference for
// the Desktop Dynamic Island HUD. Zero runtime Electron imports.
import {
  type BigIntStats,
  constants as fsConstants,
  lstatSync,
  realpathSync,
} from "node:fs";
import { lstat, open } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  canonicalizeSegmentForSecurityCheck,
  hasWindowsAdsPath,
  isHardlinkedRegularFile,
  isValidOpenedRegularFileIdentity,
  isValidPreOpenRegularFileIdentity,
  validateBigIntFileSize,
} from "./companion/workspace-path-guard.js";
import {
  isAbsolutePlatformPath,
  isCaseInsensitivePlatform,
  isWindowsDeviceNamespacePath,
  isWindowsUncPath,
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
  "credential.json",
  "credentials.json",
  "owner.json",
  "user.env",
  "private.env",
  ".env",
  ".envrc",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".git-credentials",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
  "shadow",
  "master.passwd",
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

export type ReadValidatedDropResult =
  | { readonly ok: true; readonly bytes: Buffer }
  | {
      readonly ok: false;
      readonly reason: "unsafe_path" | "too_large" | "unreadable";
    };

export async function readValidatedDropFile(
  resolvedPath: string,
  maxBytes: number,
): Promise<ReadValidatedDropResult> {
  let linfo: BigIntStats;
  try {
    linfo = await lstat(resolvedPath, { bigint: true });
  } catch {
    return { ok: false, reason: "unreadable" };
  }
  if (
    isHardlinkedRegularFile(linfo) ||
    !isValidPreOpenRegularFileIdentity(linfo)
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
    handle = await open(resolvedPath, flags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ELOOP") {
      return { ok: false, reason: "unsafe_path" };
    }
    return { ok: false, reason: "unreadable" };
  }
  try {
    const stat = await handle.stat({ bigint: true });
    if (!isValidOpenedRegularFileIdentity(linfo, stat)) {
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
    readonly maxBytes?: number;
    readonly platform?: NodeJS.Platform;
    readonly env?: Readonly<Record<string, string | undefined>>;
  } = {},
): DropFileValidationResult {
  const platform = options.platform ?? process.platform;
  const maxBytes = options.maxBytes ?? MAX_DROP_FILE_BYTES;
  const homeDir = options.homeDir ?? os.homedir();

  if (
    typeof filePath !== "string" ||
    filePath.length === 0 ||
    filePath.includes("\0") ||
    (platform === "win32" &&
      (isWindowsDeviceNamespacePath(filePath) ||
        isWindowsUncPath(filePath) ||
        hasWindowsAdsPath(filePath, "win32")))
  ) {
    return { ok: false, reason: "unsafe_path" };
  }

  const isAbsoluteForHost =
    platform === "win32"
      ? isAbsolutePlatformPath(filePath, "win32") ||
        (process.platform !== "win32" && path.isAbsolute(filePath))
      : path.isAbsolute(filePath);
  if (!isAbsoluteForHost) {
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
      hasWindowsAdsPath(resolvedPath, "win32"))
  ) {
    return { ok: false, reason: "unsafe_path" };
  }

  const platformPath = platform === "win32" ? path.win32 : path;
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
  const env =
    options.env ?? (options.homeDir === undefined ? process.env : undefined);
  if (env?.LINGER_HOME) {
    blockedRoots.push(env.LINGER_HOME);
  }
  if (platform === "win32" && env) {
    for (const appRoot of [env.APPDATA, env.LOCALAPPDATA]) {
      if (appRoot && isAbsolutePlatformPath(appRoot, "win32")) {
        blockedRoots.push(
          platformPath.join(appRoot, "Linger"),
          platformPath.join(appRoot, "LingerX"),
          platformPath.join(appRoot, "SimplexAI"),
        );
      }
    }
  }
  if (options.userDataDir) {
    blockedRoots.push(options.userDataDir);
  }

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

  const rawPathApi =
    platform === "win32" && isAbsolutePlatformPath(filePath, "win32")
      ? path.win32
      : path;
  const resolvedPathApi =
    platform === "win32" && isAbsolutePlatformPath(resolvedPath, "win32")
      ? path.win32
      : path;
  const filename = resolvedPathApi.basename(resolvedPath);
  if (
    isSensitiveDropFilename(rawPathApi.basename(filePath)) ||
    isSensitiveDropFilename(filename)
  ) {
    return { ok: false, reason: "unsafe_path" };
  }

  return {
    ok: true,
    resolvedPath,
    filename,
    size: sizeCheck.sizeBytes,
    mediaType: inferDropMediaType(filename),
  };
}
