import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { constants as fsConstants, type RmOptions, type Stats } from "node:fs";
import * as fsPromises from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";

import { renameRetrying } from "@linger/local-installation/fs-retry";

import { UpdateError } from "./update-download.js";
import { isValidVersion } from "./update-manifest.js";

export interface UnpatchedFsPromises {
  readonly lstat: typeof fsPromises.lstat;
  readonly open: typeof fsPromises.open;
  readonly readdir: typeof fsPromises.readdir;
  readonly readlink: typeof fsPromises.readlink;
  readonly realpath: typeof fsPromises.realpath;
}

export interface ComputeBundleTreeManifestOptions {
  /**
   * When false, rejects any symbolic link (including internal relative links
   * and Windows junctions/reparse points) inside the staged directory tree.
   * Defaults to true for macOS `.app` bundle framework symlink compatibility.
   */
  readonly allowInternalSymlinks?: boolean;
  readonly fs?: UnpatchedFsPromises;
}

const requireFromHere = createRequire(import.meta.url);
let cachedUnpatchedFs: UnpatchedFsPromises | undefined;

export function resolveUnpatchedFsPromises(options?: {
  readonly isElectron?: boolean;
  readonly loadOriginalFs?: () => { readonly promises?: UnpatchedFsPromises };
  readonly fallback?: UnpatchedFsPromises;
}): UnpatchedFsPromises {
  const isElectron = options?.isElectron ?? Boolean(process.versions.electron);
  const fallback = options?.fallback ?? fsPromises;
  if (isElectron) {
    try {
      const loader =
        options?.loadOriginalFs ??
        (() =>
          requireFromHere("original-fs") as {
            readonly promises?: UnpatchedFsPromises;
          });
      const mod = loader();
      if (mod?.promises) return mod.promises;
    } catch {
      // Fall back to node:fs/promises when original-fs is absent (e.g. unit test shims).
    }
  }
  return fallback;
}

/**
 * Returns Electron's unpatched `original-fs` promises API when running inside
 * Electron so `.asar` files are treated as real regular files instead of
 * virtual directories of size 0; falls back cleanly to `node:fs/promises`
 * under plain Node/Vitest.
 */
export function getUnpatchedFsPromises(): UnpatchedFsPromises {
  if (!cachedUnpatchedFs) {
    cachedUnpatchedFs = resolveUnpatchedFsPromises();
  }
  return cachedUnpatchedFs;
}

export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
export const MAX_SYMLINK_HOPS = 40;
export const STAGED_PREFIX = ".LingerX-update-";

export function sha256DigestsEqual(
  actualHex: string,
  expectedHex: string,
): boolean {
  if (!SHA256_HEX_RE.test(actualHex) || !SHA256_HEX_RE.test(expectedHex)) {
    return false;
  }
  return timingSafeEqual(
    Buffer.from(actualHex, "hex"),
    Buffer.from(expectedHex, "hex"),
  );
}

export async function realpathNative(
  target: string,
  fsOps: UnpatchedFsPromises = getUnpatchedFsPromises(),
): Promise<string> {
  const fn =
    (fsOps.realpath as { native?: typeof fsPromises.realpath }).native ??
    fsOps.realpath;
  return fn(target);
}

export function normalizeCanonicalPath(
  target: string,
  platform: string = process.platform,
): string {
  let normalized = path.resolve(target);
  if (platform === "win32") {
    if (normalized.startsWith("\\\\?\\UNC\\")) {
      normalized = `\\\\${normalized.slice(8)}`;
    } else if (normalized.startsWith("\\\\?\\")) {
      normalized = normalized.slice(4);
    }
    return normalized.toLowerCase();
  }
  return normalized;
}

export async function assertCanonicalChildPath(
  targetPath: string,
  expectedParentReal: string,
  fsOps: UnpatchedFsPromises,
  errorMessage: string,
  platform: string = process.platform,
): Promise<string> {
  const resolved = path.resolve(targetPath);
  let actualReal: string;
  try {
    actualReal = await realpathNative(resolved, fsOps);
  } catch {
    throw new UpdateError(errorMessage);
  }
  const expectedReal = path.join(expectedParentReal, path.basename(resolved));
  if (
    normalizeCanonicalPath(actualReal, platform) !==
    normalizeCanonicalPath(expectedReal, platform)
  ) {
    throw new UpdateError(errorMessage);
  }
  return actualReal;
}

const STAGED_METADATA_FILE = ".lingerx-staged.json";
const MAX_STAGED_METADATA_BYTES = 32 * 1024 * 1024;
const HASH_CONCURRENCY = 8;
const FORBIDDEN_MANIFEST_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

export interface StagedBundleTreeManifest {
  readonly algorithm: "sha256";
  readonly treeDigest: string;
  readonly entries: Record<string, string>;
}

export interface StagedBundleMetadata {
  readonly version: string;
  readonly sha256: string;
  readonly size: number;
  readonly file: string;
  readonly treeManifest: StagedBundleTreeManifest;
}

export function readOnlyNoFollowFlags(): number {
  const noFollow =
    process.platform === "win32" ? 0 : (fsConstants.O_NOFOLLOW ?? 0);
  return fsConstants.O_RDONLY | noFollow;
}

export function verifyPosixOwnerAndMode(
  info: Stats,
  expectedUid: number | undefined,
  forbiddenModeMask: number,
  label: string,
): void {
  if (process.platform === "win32") return;
  if (expectedUid !== undefined && info.uid !== expectedUid) {
    throw new UpdateError(`${label} is not owned by the current user`);
  }
  if ((info.mode & forbiddenModeMask) !== 0) {
    throw new UpdateError(`${label} has unsafe permissions`);
  }
}

function computeTreeDigest(entries: Record<string, string>): string {
  const hash = createHash("sha256");
  for (const key of Object.keys(entries).sort()) {
    hash.update(key);
    hash.update("\0");
    hash.update(entries[key]!);
    hash.update("\n");
  }
  return hash.digest("hex");
}

export async function sha256RegularFileNoFollow(
  filePath: string,
  expectedUid: number | undefined,
  fsOps: UnpatchedFsPromises = getUnpatchedFsPromises(),
): Promise<{ readonly sha256: string; readonly size: number }> {
  const resolvedPath = path.resolve(filePath);
  const preStat = await fsOps.lstat(resolvedPath);
  if (preStat.isSymbolicLink() || !preStat.isFile()) {
    throw new UpdateError("Staged app bundle entry is not a regular file");
  }
  if (preStat.nlink !== 1) {
    throw new UpdateError("Staged app bundle entry must not be hard-linked");
  }
  if (process.platform !== "win32") {
    if (expectedUid !== undefined && preStat.uid !== expectedUid) {
      throw new UpdateError(
        "Staged app bundle contains an entry owned by another user",
      );
    }
    if ((preStat.mode & 0o6000) !== 0) {
      throw new UpdateError(
        "Staged app bundle contains an entry with unsafe permissions",
      );
    }
  } else {
    const parentReal = await realpathNative(path.dirname(resolvedPath), fsOps);
    await assertCanonicalChildPath(
      resolvedPath,
      parentReal,
      fsOps,
      "Staged app bundle entry is a symbolic link or reparse point",
      "win32",
    );
  }
  const handle = await fsOps.open(resolvedPath, readOnlyNoFollowFlags());
  try {
    const fdInfo = await handle.stat();
    if (!fdInfo.isFile()) {
      throw new UpdateError("Staged app bundle entry is not a regular file");
    }
    if (fdInfo.nlink !== 1) {
      throw new UpdateError("Staged app bundle entry must not be hard-linked");
    }
    if (
      fdInfo.dev !== preStat.dev ||
      fdInfo.ino !== preStat.ino ||
      fdInfo.size !== preStat.size
    ) {
      throw new UpdateError(
        "Staged app bundle entry changed during verification",
      );
    }
    if (process.platform !== "win32") {
      if (expectedUid !== undefined && fdInfo.uid !== expectedUid) {
        throw new UpdateError(
          "Staged app bundle contains an entry owned by another user",
        );
      }
      if ((fdInfo.mode & 0o6000) !== 0) {
        throw new UpdateError(
          "Staged app bundle contains an entry with unsafe permissions",
        );
      }
    }
    const hash = createHash("sha256");
    let size = 0;
    const buffer = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      size += bytesRead;
      hash.update(buffer.subarray(0, bytesRead));
    }
    if (size !== fdInfo.size) {
      throw new UpdateError(
        "Staged app bundle entry changed during verification",
      );
    }
    const postStat = await fsOps.lstat(resolvedPath);
    if (
      postStat.isSymbolicLink() ||
      !postStat.isFile() ||
      postStat.nlink !== 1 ||
      postStat.dev !== fdInfo.dev ||
      postStat.ino !== fdInfo.ino ||
      postStat.size !== size
    ) {
      throw new UpdateError(
        "Staged app bundle entry changed during verification",
      );
    }
    return { sha256: hash.digest("hex"), size };
  } finally {
    await handle.close();
  }
}

async function verifyDanglingSymlinkTargetInside(
  dir: string,
  rawTarget: string,
  realAppRoot: string,
  isInside: (candidate: string, root: string) => boolean,
  fsOps: UnpatchedFsPromises,
): Promise<void> {
  let currentReal = await fsOps.realpath(dir);
  if (!isInside(currentReal, realAppRoot)) {
    throw new UpdateError(
      "Staged app bundle contains a symlink escaping the app bundle",
    );
  }
  const remaining = rawTarget.split("/");
  let hops = 0;
  while (remaining.length > 0) {
    const segment = remaining.shift()!;
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      currentReal = path.dirname(currentReal);
      if (!isInside(currentReal, realAppRoot)) {
        throw new UpdateError(
          "Staged app bundle contains a symlink escaping the app bundle",
        );
      }
      continue;
    }
    const nextPath = path.join(currentReal, segment);
    if (!isInside(nextPath, realAppRoot)) {
      throw new UpdateError(
        "Staged app bundle contains a symlink escaping the app bundle",
      );
    }
    const nextInfo = await fsOps.lstat(nextPath).catch(() => undefined);
    if (nextInfo?.isSymbolicLink()) {
      hops += 1;
      if (hops > MAX_SYMLINK_HOPS) {
        throw new UpdateError("Staged app bundle contains a symlink loop");
      }
      const nextTarget = await fsOps.readlink(nextPath);
      if (!nextTarget || path.isAbsolute(nextTarget)) {
        throw new UpdateError(
          "Staged app bundle contains a symlink escaping the app bundle",
        );
      }
      remaining.unshift(...nextTarget.split("/"));
    } else {
      currentReal = nextPath;
    }
  }
  if (!isInside(currentReal, realAppRoot)) {
    throw new UpdateError(
      "Staged app bundle contains a symlink escaping the app bundle",
    );
  }
}

export async function computeBundleTreeManifest(
  appDir: string,
  expectedUid: number | undefined,
  options: ComputeBundleTreeManifestOptions = {},
): Promise<StagedBundleTreeManifest> {
  const fsOps = options.fs ?? getUnpatchedFsPromises();
  const allowInternalSymlinks = options.allowInternalSymlinks ?? true;
  const appRoot = path.resolve(appDir);
  const realAppRoot = await fsOps.realpath(appRoot);
  const entries = Object.create(null) as Record<string, string>;
  const regularFiles: {
    readonly relPosix: string;
    readonly fullPath: string;
  }[] = [];

  const isInside = (candidate: string, root: string): boolean =>
    candidate === root || candidate.startsWith(`${root}${path.sep}`);

  const walk = async (dir: string, relPrefix: string): Promise<void> => {
    const names = (await fsOps.readdir(dir)).sort();
    for (const name of names) {
      const fullPath = path.join(dir, name);
      const relPosix = relPrefix ? `${relPrefix}/${name}` : name;
      const info = await fsOps.lstat(fullPath);
      if (process.platform !== "win32") {
        if (expectedUid !== undefined && info.uid !== expectedUid) {
          throw new UpdateError(
            "Staged app bundle contains an entry owned by another user",
          );
        }
        if (!info.isSymbolicLink() && (info.mode & 0o6000) !== 0) {
          throw new UpdateError(
            "Staged app bundle contains an entry with unsafe permissions",
          );
        }
      }
      if (info.isSymbolicLink()) {
        if (!allowInternalSymlinks) {
          throw new UpdateError(
            "Staged app bundle contains a disallowed symbolic link",
          );
        }
        const rawTarget = await fsOps.readlink(fullPath);
        if (!rawTarget || path.isAbsolute(rawTarget)) {
          throw new UpdateError(
            "Staged app bundle contains a symlink escaping the app bundle",
          );
        }
        const lexicalTarget = path.resolve(dir, rawTarget);
        if (!isInside(lexicalTarget, appRoot)) {
          throw new UpdateError(
            "Staged app bundle contains a symlink escaping the app bundle",
          );
        }
        try {
          const resolvedReal = await fsOps.realpath(fullPath);
          if (!isInside(resolvedReal, realAppRoot)) {
            throw new UpdateError(
              "Staged app bundle contains a symlink escaping the app bundle",
            );
          }
        } catch (error) {
          if (error instanceof UpdateError) throw error;
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== "ENOENT") {
            throw new UpdateError(
              "Staged app bundle contains an invalid symlink",
            );
          }
          await verifyDanglingSymlinkTargetInside(
            dir,
            rawTarget,
            realAppRoot,
            isInside,
            fsOps,
          );
        }
        entries[relPosix] = `symlink:${rawTarget}`;
      } else if (info.isDirectory()) {
        entries[relPosix] = "dir";
        await walk(fullPath, relPosix);
      } else if (info.isFile()) {
        if (!allowInternalSymlinks && info.nlink !== 1) {
          throw new UpdateError(
            "Staged app bundle entry must not be hard-linked",
          );
        }
        regularFiles.push({ relPosix, fullPath });
      } else {
        throw new UpdateError(
          "Staged app bundle contains an unsupported file type",
        );
      }
    }
  };

  await walk(appRoot, "");

  let nextIndex = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= regularFiles.length) return;
      const item = regularFiles[index]!;
      const hashed = await sha256RegularFileNoFollow(
        item.fullPath,
        expectedUid,
        fsOps,
      );
      entries[item.relPosix] = `file:${hashed.size}:${hashed.sha256}`;
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(HASH_CONCURRENCY, Math.max(1, regularFiles.length)) },
      () => worker(),
    ),
  );

  const sortedEntries = Object.create(null) as Record<string, string>;
  for (const key of Object.keys(entries).sort()) {
    sortedEntries[key] = entries[key]!;
  }
  return {
    algorithm: "sha256",
    treeDigest: computeTreeDigest(sortedEntries),
    entries: sortedEntries,
  };
}

function parseTreeManifest(
  value: unknown,
): StagedBundleTreeManifest | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const candidate = value as {
    readonly algorithm?: unknown;
    readonly treeDigest?: unknown;
    readonly entries?: unknown;
  };
  if (
    candidate.algorithm !== "sha256" ||
    typeof candidate.treeDigest !== "string" ||
    !SHA256_HEX_RE.test(candidate.treeDigest) ||
    !candidate.entries ||
    typeof candidate.entries !== "object" ||
    Array.isArray(candidate.entries)
  ) {
    return undefined;
  }
  const rawEntries = candidate.entries as Record<string, unknown>;
  const keys = Object.keys(rawEntries);
  if (keys.length === 0) return undefined;
  const validated = Object.create(null) as Record<string, string>;
  for (const key of keys.sort()) {
    if (
      !key ||
      FORBIDDEN_MANIFEST_KEYS.has(key) ||
      key.startsWith("/") ||
      key.includes("\0") ||
      key.split("/").includes("..")
    ) {
      return undefined;
    }
    const entryVal = rawEntries[key];
    if (typeof entryVal !== "string") return undefined;
    validated[key] = entryVal;
  }
  if (computeTreeDigest(validated) !== candidate.treeDigest) {
    return undefined;
  }
  return {
    algorithm: "sha256",
    treeDigest: candidate.treeDigest,
    entries: validated,
  };
}

export function manifestsMatch(
  expected: StagedBundleTreeManifest,
  actual: StagedBundleTreeManifest,
): boolean {
  if (expected.treeDigest !== actual.treeDigest) return false;
  const expectedKeys = Object.keys(expected.entries);
  const actualKeys = Object.keys(actual.entries);
  if (expectedKeys.length !== actualKeys.length) return false;
  for (const key of expectedKeys) {
    if (
      !Object.hasOwn(actual.entries, key) ||
      expected.entries[key] !== actual.entries[key]
    ) {
      return false;
    }
  }
  return true;
}

export async function writeStagedBundleMetadataAtomically(
  stagedDir: string,
  metadata: StagedBundleMetadata,
): Promise<void> {
  const target = path.join(stagedDir, STAGED_METADATA_FILE);
  const tmp = path.join(
    stagedDir,
    `${STAGED_METADATA_FILE}.${randomUUID()}.tmp`,
  );
  try {
    await fsPromises.writeFile(tmp, JSON.stringify(metadata), { mode: 0o600 });
    if (process.platform !== "win32") {
      await fsPromises.chmod(tmp, 0o600);
    }
    await renameRetrying(tmp, target);
  } catch (error) {
    await fsPromises
      .rm(tmp, {
        force: true,
        ...(process.platform === "win32"
          ? { maxRetries: 10, retryDelay: 200 }
          : {}),
      })
      .catch(() => undefined);
    throw error;
  }
}

export async function readStagedBundleMetadata(
  stagedDir: string,
  expectedUid: number | undefined,
): Promise<StagedBundleMetadata> {
  const file = path.join(stagedDir, STAGED_METADATA_FILE);
  const info = await fsPromises.lstat(file).catch(() => undefined);
  if (!info || info.isSymbolicLink() || !info.isFile() || info.nlink !== 1) {
    throw new UpdateError("Staged update metadata is missing or invalid");
  }
  verifyPosixOwnerAndMode(info, expectedUid, 0o077, "Staged update metadata");
  if (info.size <= 0 || info.size > MAX_STAGED_METADATA_BYTES) {
    throw new UpdateError("Staged update metadata has invalid size");
  }
  const handle = await fsPromises.open(file, readOnlyNoFollowFlags());
  let text: string;
  try {
    const fdInfo = await handle.stat();
    if (
      !fdInfo.isFile() ||
      fdInfo.nlink !== 1 ||
      fdInfo.dev !== info.dev ||
      fdInfo.ino !== info.ino ||
      fdInfo.size <= 0 ||
      fdInfo.size > MAX_STAGED_METADATA_BYTES
    ) {
      throw new UpdateError("Staged update metadata is invalid");
    }
    verifyPosixOwnerAndMode(
      fdInfo,
      expectedUid,
      0o077,
      "Staged update metadata",
    );
    text = await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new UpdateError("Staged update metadata is not valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new UpdateError("Staged update metadata has invalid shape");
  }
  const record = parsed as Partial<StagedBundleMetadata>;
  const treeManifest = parseTreeManifest(record.treeManifest);
  if (
    typeof record.version !== "string" ||
    !isValidVersion(record.version) ||
    typeof record.sha256 !== "string" ||
    !SHA256_HEX_RE.test(record.sha256) ||
    typeof record.size !== "number" ||
    !Number.isSafeInteger(record.size) ||
    record.size <= 0 ||
    typeof record.file !== "string" ||
    record.file.length === 0 ||
    !treeManifest
  ) {
    throw new UpdateError("Staged update metadata is incomplete or corrupt");
  }
  return {
    version: record.version,
    sha256: record.sha256,
    size: record.size,
    file: record.file,
    treeManifest,
  };
}

const WINDOWS_TRANSIENT_LOCK_CODES = new Set(["EBUSY", "EPERM"]);

export function fsRetryPlatform(targetPlatform: string): NodeJS.Platform {
  return process.platform === "win32"
    ? "win32"
    : (targetPlatform as NodeJS.Platform);
}

export async function renameSwapEntry(
  from: string,
  to: string,
  options?: {
    readonly platform?: NodeJS.Platform;
    readonly maxAttempts?: number;
    readonly rename?: (oldPath: string, newPath: string) => Promise<void>;
    readonly sleep?: (ms: number) => Promise<void>;
  },
): Promise<void> {
  const move = options?.rename ?? fsPromises.rename;
  const platform = options?.platform ?? process.platform;
  if (platform !== "win32") {
    await move(from, to);
    return;
  }
  const maxAttempts = options?.maxAttempts ?? 10;
  const sleep =
    options?.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 1; ; attempt++) {
    try {
      await move(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (
        !code ||
        !WINDOWS_TRANSIENT_LOCK_CODES.has(code) ||
        attempt >= maxAttempts
      ) {
        throw error;
      }
      await sleep(Math.min(20 * attempt, 200));
    }
  }
}

/**
 * Removes an extracted archive file after unpacking using one single bounded
 * retry loop on Windows (`EBUSY`/`EPERM`). Disables inner `fs.rm` retries
 * (`maxRetries: 0`) so caller-supplied Windows `rmOptions` never multiply with
 * the outer loop, ignores `ENOENT`, and rethrows permanent errors (`EIO`)
 * immediately so extraction fails closed.
 */
export async function removeArchiveAfterExtract(
  filePath: string,
  rmOptions: RmOptions,
  options?: {
    readonly platform?: NodeJS.Platform;
    readonly maxAttempts?: number;
    readonly remove?: (target: string, opts: RmOptions) => Promise<void>;
    readonly sleep?: (ms: number) => Promise<void>;
  },
): Promise<void> {
  const remove = options?.remove ?? fsPromises.rm;
  const platform = options?.platform ?? process.platform;
  const maxAttempts = platform === "win32" ? (options?.maxAttempts ?? 10) : 1;
  const sleep =
    options?.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const effectiveOptions: RmOptions = {
    ...rmOptions,
    force: true,
    maxRetries: 0,
    retryDelay: 0,
  };
  for (let attempt = 1; ; attempt++) {
    try {
      await remove(filePath, effectiveOptions);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT") return;
      if (
        platform !== "win32" ||
        !code ||
        !WINDOWS_TRANSIENT_LOCK_CODES.has(code) ||
        attempt >= maxAttempts
      ) {
        throw error;
      }
      await sleep(Math.min(20 * attempt, 200));
    }
  }
}
