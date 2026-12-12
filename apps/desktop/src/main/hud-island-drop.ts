// Pure file-drop validation, TOCTOU-safe reading, and media-type inference for
// the Desktop Dynamic Island HUD. Zero runtime Electron imports.
import { constants as fsConstants, lstatSync, realpathSync } from "node:fs";
import { open } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const MAX_DROP_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_DROP_TOTAL_BYTES = 50 * 1024 * 1024;
export const MAX_DROP_FILES = 5;
const DROP_READ_CHUNK_BYTES = 64 * 1024;

const BLOCKED_DROP_BASENAMES = new Set<string>([
  ".",
  "..",
  "credential.json",
  "credentials.json",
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
  const lower = filename.toLowerCase();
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
  const flags =
    fsConstants.O_RDONLY |
    (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0);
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
    const stat = await handle.stat();
    if (!stat.isFile()) {
      return { ok: false, reason: "unsafe_path" };
    }
    if (stat.size > maxBytes) {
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

function normalizePathForCompare(
  filePath: string,
  platform: NodeJS.Platform,
): string {
  const normalized = path.resolve(filePath);
  return platform === "darwin" || platform === "win32"
    ? normalized.toLowerCase()
    : normalized;
}

function isInsideOrEqual(
  candidate: string,
  blockedRoot: string,
  platform: NodeJS.Platform,
): boolean {
  const normCandidate = normalizePathForCompare(candidate, platform);
  const normRoot = normalizePathForCompare(blockedRoot, platform);
  if (normCandidate === normRoot) return true;
  const prefix = normRoot.endsWith(path.sep)
    ? normRoot
    : `${normRoot}${path.sep}`;
  return normCandidate.startsWith(prefix);
}

/**
 * Validates a dropped local file before reading or uploading: rejects symlinks,
 * directories, files larger than 20 MB, and sensitive credential/app locations.
 */
export function validateDropFilePath(
  filePath: string,
  options: {
    readonly homeDir?: string;
    readonly userDataDir?: string;
    readonly maxBytes?: number;
    readonly platform?: NodeJS.Platform;
  } = {},
): DropFileValidationResult {
  const platform = options.platform ?? process.platform;
  const maxBytes = options.maxBytes ?? MAX_DROP_FILE_BYTES;
  const homeDir = options.homeDir ?? os.homedir();

  if (
    typeof filePath !== "string" ||
    filePath.length === 0 ||
    filePath.includes("\0") ||
    !path.isAbsolute(filePath)
  ) {
    return { ok: false, reason: "unsafe_path" };
  }

  let lstat: ReturnType<typeof lstatSync>;
  try {
    lstat = lstatSync(filePath);
  } catch {
    return { ok: false, reason: "unreadable" };
  }

  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    return { ok: false, reason: "unsafe_path" };
  }
  if (lstat.size > maxBytes) {
    return { ok: false, reason: "too_large" };
  }

  let resolvedPath: string;
  try {
    resolvedPath = realpathSync(filePath);
  } catch {
    return { ok: false, reason: "unreadable" };
  }

  const blockedRoots: string[] = [
    path.join(homeDir, ".lingerx"),
    path.join(homeDir, ".orca"),
    path.join(homeDir, "Library", "Application Support", "LingerX"),
    path.join(homeDir, "Library", "Keychains"),
    path.join(homeDir, ".ssh"),
    path.join(homeDir, ".aws"),
    path.join(homeDir, ".gnupg"),
    path.join(homeDir, ".kube"),
    path.join(homeDir, ".docker"),
    path.join(homeDir, ".config", "gcloud"),
    path.join(homeDir, ".netrc"),
    path.join(homeDir, ".npmrc"),
    path.join(homeDir, ".pypirc"),
    path.join(homeDir, ".git-credentials"),
    "/Applications/LingerX.app",
    "/etc/shadow",
    "/etc/master.passwd",
  ];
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

  const filename = path.basename(resolvedPath);
  if (isSensitiveDropFilename(filename)) {
    return { ok: false, reason: "unsafe_path" };
  }

  return {
    ok: true,
    resolvedPath,
    filename,
    size: lstat.size,
    mediaType: inferDropMediaType(filename),
  };
}
