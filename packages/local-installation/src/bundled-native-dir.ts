import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { lstat, mkdir, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { privateDirectory } from "./instance.js";
import { runBounded } from "./verified-stamps.js";

export const BUNDLED_NATIVE_MANIFEST_NAME = ".linger-bundle.json";
export const BUNDLED_NATIVE_MANIFEST_SCHEMA = 1;
const MAX_BUNDLED_MANIFEST_BYTES = 64 * 1024 * 1024;
const MAX_BUNDLED_EXTRACTED_BYTES = 2 * 1024 ** 3;
const COPY_CONCURRENCY = 16;
const SHA256_RE = /^[a-f0-9]{64}$/;

export interface BundledNativeDirectoryFields {
  directory?: string;
  manifestFile?: string;
  manifestSha256?: string;
  manifestBytes?: number;
}

export interface BundledNativeFileEntry {
  readonly bytes: number;
  readonly sha256: string;
}

export interface BundledNativeManifest {
  readonly schema: number;
  readonly kind?: string;
  readonly target?: string;
  readonly archiveSha256: string;
  readonly archiveBytes?: number;
  readonly versions?: Readonly<Record<string, string>>;
  readonly files: Readonly<Record<string, BundledNativeFileEntry>>;
}

export function isSafeRelativeBundlePath(name: string): boolean {
  return (
    Boolean(name) &&
    !name.startsWith("/") &&
    !name.includes("\\") &&
    !name.includes(":") &&
    !name
      .split("/")
      .some(
        (part) =>
          !part ||
          part === "." ||
          part === ".." ||
          [...part].some(
            (c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127,
          ),
      )
  );
}

function isAppleDoubleRelative(relative: string): boolean {
  const leaf = path.posix.basename(relative);
  return leaf.startsWith("._") && leaf.length > 2;
}

function isContainedWithin(rootDir: string, targetPath: string): boolean {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  return (
    Boolean(rel) &&
    rel !== ".." &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  );
}

export function validateBundledArchiveFileSource(
  value: unknown,
  baseDir: string | undefined,
  what: string,
): { file: string; sha256: string; bytes: number } {
  const extra = value as {
    url?: unknown;
    mirrors?: unknown;
    file?: unknown;
    sha256?: unknown;
    bytes?: unknown;
  };
  const file = extra.file;
  if (
    "url" in extra ||
    "mirrors" in extra ||
    typeof file !== "string" ||
    !(baseDir === undefined
      ? path.isAbsolute(file)
      : isSafeRelativeBundlePath(file) && /\.tar\.(?:gz|zst)$/.test(file)) ||
    typeof extra.sha256 !== "string" ||
    !SHA256_RE.test(extra.sha256) ||
    typeof extra.bytes !== "number" ||
    !Number.isSafeInteger(extra.bytes) ||
    extra.bytes <= 0 ||
    extra.bytes > 5 * 1024 ** 3
  ) {
    throw new Error(
      `Bundled native ${what} needs a contained .tar.gz or .tar.zst file, its sha256 and its size.`,
    );
  }
  return {
    file: baseDir === undefined ? file : path.join(baseDir, file),
    sha256: extra.sha256,
    bytes: extra.bytes,
  };
}

export function validateBundledNativeDirectorySource(
  value: unknown,
  baseDir: string | undefined,
  what: string,
): {
  directory: string;
  manifestFile: string;
  manifestSha256: string;
  manifestBytes: number;
  file?: string;
  sha256: string;
  bytes: number;
} {
  const extra = value as {
    url?: unknown;
    mirrors?: unknown;
    directory?: unknown;
    manifestFile?: unknown;
    manifestSha256?: unknown;
    manifestBytes?: unknown;
    file?: unknown;
    sha256?: unknown;
    bytes?: unknown;
  };
  const directory = extra.directory;
  const manifestFile = extra.manifestFile;
  const manifestSha256 = extra.manifestSha256;
  const manifestBytes = extra.manifestBytes;
  const file = extra.file;

  const validRelOrAbs = (
    candidate: unknown,
    suffixRe?: RegExp,
  ): candidate is string =>
    typeof candidate === "string" &&
    (baseDir === undefined
      ? path.isAbsolute(candidate)
      : isSafeRelativeBundlePath(candidate)) &&
    (!suffixRe || suffixRe.test(candidate));

  if (
    "url" in extra ||
    "mirrors" in extra ||
    !validRelOrAbs(directory) ||
    !validRelOrAbs(manifestFile, /\.json$/) ||
    typeof manifestSha256 !== "string" ||
    !SHA256_RE.test(manifestSha256) ||
    typeof manifestBytes !== "number" ||
    !Number.isSafeInteger(manifestBytes) ||
    manifestBytes <= 0 ||
    manifestBytes > MAX_BUNDLED_MANIFEST_BYTES ||
    typeof extra.sha256 !== "string" ||
    !SHA256_RE.test(extra.sha256) ||
    typeof extra.bytes !== "number" ||
    !Number.isSafeInteger(extra.bytes) ||
    extra.bytes <= 0 ||
    extra.bytes > 5 * 1024 ** 3 ||
    (file !== undefined && !validRelOrAbs(file, /\.tar\.(?:gz|zst)$/))
  ) {
    throw new Error(
      `Bundled native ${what} directory needs a contained directory, manifestFile, manifestSha256, manifestBytes, sha256, and size.`,
    );
  }

  const resolvedDirectory =
    baseDir === undefined ? directory : path.join(baseDir, directory);
  const resolvedManifest =
    baseDir === undefined ? manifestFile : path.join(baseDir, manifestFile);
  if (!isContainedWithin(resolvedDirectory, resolvedManifest)) {
    throw new Error(
      `Bundled native ${what} manifestFile must stay inside its directory.`,
    );
  }
  const resolvedFile =
    file === undefined
      ? undefined
      : baseDir === undefined
        ? file
        : path.join(baseDir, file);
  return {
    directory: resolvedDirectory,
    manifestFile: resolvedManifest,
    manifestSha256,
    manifestBytes,
    ...(resolvedFile !== undefined ? { file: resolvedFile } : {}),
    sha256: extra.sha256,
    bytes: extra.bytes,
  };
}

export async function directorySourcePresent(source: {
  directory?: string;
  manifestFile?: string;
}): Promise<boolean> {
  if (!source.directory || !source.manifestFile) return false;
  const [dirInfo, manifestInfo] = await Promise.all([
    lstat(source.directory).catch(() => undefined),
    lstat(source.manifestFile).catch(() => undefined),
  ]);
  return Boolean(
    dirInfo?.isDirectory() &&
    !dirInfo.isSymbolicLink() &&
    manifestInfo?.isFile() &&
    !manifestInfo.isSymbolicLink(),
  );
}

export function parseBundledNativeManifest(
  rawText: string,
  expected: { archiveSha256: string; label: string },
): BundledNativeManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    throw new Error(
      `The bundled ${expected.label} directory manifest is not valid JSON.`,
      { cause: error },
    );
  }
  const manifest = parsed as Partial<BundledNativeManifest> | null;
  if (
    !manifest ||
    typeof manifest !== "object" ||
    manifest.schema !== BUNDLED_NATIVE_MANIFEST_SCHEMA ||
    manifest.archiveSha256 !== expected.archiveSha256 ||
    !manifest.files ||
    typeof manifest.files !== "object" ||
    Array.isArray(manifest.files)
  ) {
    throw new Error(
      `The bundled ${expected.label} directory manifest is invalid or mismatched.`,
    );
  }
  let totalBytes = 0;
  const files: Record<string, BundledNativeFileEntry> = {};
  for (const [relative, entry] of Object.entries(manifest.files)) {
    if (
      !isSafeRelativeBundlePath(relative) ||
      relative === ".simplex-files.json" ||
      relative === BUNDLED_NATIVE_MANIFEST_NAME ||
      isAppleDoubleRelative(relative) ||
      !entry ||
      typeof entry !== "object" ||
      typeof entry.sha256 !== "string" ||
      !SHA256_RE.test(entry.sha256) ||
      !Number.isSafeInteger(entry.bytes) ||
      entry.bytes < 0
    ) {
      throw new Error(
        `The bundled ${expected.label} directory manifest contains an unsafe entry.`,
      );
    }
    totalBytes += entry.bytes;
    if (totalBytes > MAX_BUNDLED_EXTRACTED_BYTES) {
      throw new Error(
        `The bundled ${expected.label} directory exceeds extraction limit.`,
      );
    }
    files[relative] = { bytes: entry.bytes, sha256: entry.sha256 };
  }
  return {
    schema: manifest.schema,
    ...(typeof manifest.kind === "string" ? { kind: manifest.kind } : {}),
    ...(typeof manifest.target === "string" ? { target: manifest.target } : {}),
    archiveSha256: manifest.archiveSha256,
    ...(typeof manifest.archiveBytes === "number"
      ? { archiveBytes: manifest.archiveBytes }
      : {}),
    files,
  };
}

async function collectBundledDirectoryFiles(
  rootDir: string,
  manifestResolved: string,
  label: string,
  prefix = "",
  out: string[] = [],
): Promise<string[]> {
  const entries = await readdir(path.join(rootDir, prefix), {
    withFileTypes: true,
  });
  for (const entry of entries) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(rootDir, ...relative.split("/"));
    if (path.resolve(full) === manifestResolved) continue;
    const info = await lstat(full);
    if (info.isSymbolicLink()) {
      throw new Error(
        `The bundled ${label} directory contains an unsupported symbolic link.`,
      );
    }
    if (info.isDirectory()) {
      await collectBundledDirectoryFiles(
        rootDir,
        manifestResolved,
        label,
        relative,
        out,
      );
    } else if (info.isFile()) {
      out.push(relative);
    } else {
      throw new Error(
        `The bundled ${label} directory contains an unsupported entry.`,
      );
    }
  }
  return out;
}

export async function copyVerifiedBundledDirectory(options: {
  directory: string;
  manifestFile: string;
  manifestSha256: string;
  manifestBytes: number;
  archiveSha256: string;
  stage: string;
  label?: string;
  signal: AbortSignal;
  onProgress?: (completed: number, total?: number) => void;
}): Promise<Map<string, { sha256: string; bytes: number }>> {
  const label = options.label ?? "PostgreSQL";
  const resolvedDir = path.resolve(options.directory);
  const resolvedManifest = path.resolve(options.manifestFile);
  if (!isContainedWithin(resolvedDir, resolvedManifest)) {
    throw new Error(
      `The bundled ${label} directory manifest escapes its bundle directory.`,
    );
  }
  const [dirInfo, manifestInfo] = await Promise.all([
    lstat(resolvedDir).catch(() => undefined),
    lstat(resolvedManifest).catch(() => undefined),
  ]);
  if (!dirInfo?.isDirectory() || dirInfo.isSymbolicLink()) {
    throw new Error(
      `The bundled ${label} directory is missing. Install Linger again.`,
    );
  }
  if (!manifestInfo?.isFile() || manifestInfo.isSymbolicLink()) {
    throw new Error(
      `The bundled ${label} directory manifest is missing. Install Linger again.`,
    );
  }
  if (
    manifestInfo.size !== options.manifestBytes ||
    manifestInfo.size > MAX_BUNDLED_MANIFEST_BYTES
  ) {
    throw new Error(
      `The bundled ${label} directory manifest does not match its checksum. Install Linger again.`,
    );
  }
  const manifestRaw = await readFile(resolvedManifest);
  const actualManifestSha = createHash("sha256")
    .update(manifestRaw)
    .digest("hex");
  if (actualManifestSha !== options.manifestSha256) {
    throw new Error(
      `The bundled ${label} directory manifest does not match its checksum. Install Linger again.`,
    );
  }
  const manifest = parseBundledNativeManifest(manifestRaw.toString("utf8"), {
    archiveSha256: options.archiveSha256,
    label,
  });

  const expectedEntries = Object.entries(manifest.files);
  const actualFiles = await collectBundledDirectoryFiles(
    resolvedDir,
    resolvedManifest,
    label,
  );
  if (
    actualFiles.length !== expectedEntries.length ||
    actualFiles.some((name) => !(name in manifest.files))
  ) {
    throw new Error(
      `The bundled ${label} directory contents do not match its manifest. Install Linger again.`,
    );
  }

  const totalBytes = expectedEntries.reduce(
    (sum, [, item]) => sum + item.bytes,
    0,
  );
  let completedBytes = 0;
  const streamedHashes = new Map<string, { sha256: string; bytes: number }>();

  await privateDirectory(options.stage);
  const createdDirs = new Set<string>([path.resolve(options.stage)]);

  await runBounded(
    expectedEntries,
    COPY_CONCURRENCY,
    async ([relative, item]) => {
      options.signal.throwIfAborted();
      const srcPath = path.join(resolvedDir, ...relative.split("/"));
      const dstPath = path.join(options.stage, ...relative.split("/"));
      const srcInfo = await lstat(srcPath);
      if (!srcInfo.isFile() || srcInfo.isSymbolicLink()) {
        throw new Error(
          `The bundled ${label} directory contains an invalid file entry.`,
        );
      }
      if (srcInfo.size !== item.bytes) {
        throw new Error(
          `The bundled ${label} directory does not match its checksum. Install Linger again.`,
        );
      }
      const dstDir = path.dirname(dstPath);
      if (!createdDirs.has(dstDir)) {
        await mkdir(dstDir, { recursive: true, mode: 0o700 });
        createdDirs.add(dstDir);
      }
      const fileMode = (srcInfo.mode & 0o111) !== 0 ? 0o700 : 0o600;
      const hash = createHash("sha256");
      let copied = 0;
      const verifier = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          copied += chunk.length;
          if (copied > item.bytes) {
            callback(
              new Error(
                `The bundled ${label} directory does not match its checksum. Install Linger again.`,
              ),
            );
            return;
          }
          hash.update(chunk);
          completedBytes += chunk.length;
          options.onProgress?.(completedBytes, totalBytes);
          callback(null, chunk);
        },
      });
      await pipeline(
        createReadStream(srcPath, { signal: options.signal }),
        verifier,
        createWriteStream(dstPath, { mode: fileMode, flags: "wx" }),
        { signal: options.signal },
      );
      const actualSha = hash.digest("hex");
      if (copied !== item.bytes || actualSha !== item.sha256) {
        throw new Error(
          `The bundled ${label} directory does not match its checksum. Install Linger again.`,
        );
      }
      streamedHashes.set(relative, { sha256: actualSha, bytes: copied });
    },
  );

  if (totalBytes === 0) {
    options.onProgress?.(0, 0);
  }
  return streamedHashes;
}

export type BundledOrRemoteSource =
  | {
      url: string;
      mirrors?: readonly string[];
      file?: undefined;
      directory?: undefined;
      manifestFile?: undefined;
      manifestSha256?: undefined;
      manifestBytes?: undefined;
    }
  | {
      url?: undefined;
      mirrors?: undefined;
      file: string;
      directory?: undefined;
      manifestFile?: undefined;
      manifestSha256?: undefined;
      manifestBytes?: undefined;
    }
  | {
      url?: undefined;
      mirrors?: undefined;
      file?: string;
      directory: string;
      manifestFile: string;
      manifestSha256: string;
      manifestBytes: number;
    };

export function resolveArtifactSource(
  source: BundledNativeDirectoryFields & {
    file?: string;
    url?: string;
    mirrors?: readonly string[];
  },
): BundledOrRemoteSource {
  if (source.directory !== undefined) {
    return {
      directory: source.directory,
      manifestFile: source.manifestFile!,
      manifestSha256: source.manifestSha256!,
      manifestBytes: source.manifestBytes!,
      ...(source.file !== undefined ? { file: source.file } : {}),
    };
  }
  if (source.file !== undefined) {
    return { file: source.file };
  }
  return { url: source.url!, mirrors: source.mirrors };
}

export async function verifyBundledVoiceToolsSource(tools: {
  directory?: string;
  manifestFile?: string;
  file?: string;
}): Promise<void> {
  if (tools.directory !== undefined) {
    if (await directorySourcePresent(tools)) return;
    if (tools.file === undefined) {
      throw new Error("Bundled native voice tools directory is missing.");
    }
  }
  if (tools.file !== undefined) {
    const info = await lstat(tools.file).catch(() => undefined);
    if (!info?.isFile()) {
      throw new Error("Bundled native voice tools archive is missing.");
    }
  }
}
