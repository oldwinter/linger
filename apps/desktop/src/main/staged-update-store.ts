import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";

import { renameRetrying } from "@linger/local-installation/fs-retry";

import type { Logger } from "./log.js";
import { UpdateError } from "./update-download.js";
import {
  computeBundleTreeManifest,
  getUnpatchedFsPromises,
  sha256RegularFileNoFollow,
  type UnpatchedFsPromises,
} from "./updater-staged-bundle.js";
import {
  MAX_MANIFEST_BYTES,
  UPDATE_PUBLIC_KEY,
  archivePackageFor,
  compareVersions,
  isValidVersion,
  packageFor,
  shellArchivePackageFor,
  shellPackageFor,
  verifyAnyManifest,
  type UpdatePackage,
} from "./update-manifest.js";

export const STAGED_METADATA_FILE = "staged-update.json";
export const STAGED_PREFIX = ".LingerX-update-";
export const WINDOWS_RM_RETRY = { maxRetries: 10, retryDelay: 200 } as const;

export interface SignedStagedManifest {
  readonly manifestBase64: string;
  readonly signature: string;
}

export interface VerifiedStagedWindowsApp {
  readonly helperSha256: string;
  readonly exeSha256: string;
  readonly appAsarSha256: string;
  readonly appUnpackedSha256?: string;
}

export interface StagedCompatMetadata {
  readonly requiresCleanRestart?: boolean;
  readonly minCompatibleBridgeProtocol?: number;
  readonly minCompatibleBackendVersion?: string;
}

export type StagedUpdateInstallTarget =
  | { readonly kind: "app-bundle"; readonly appBundle: string }
  | { readonly kind: "windows-setup"; readonly installDir?: string }
  | { readonly kind: "download" };

export type StagedUpdate =
  | ({
      readonly mode: "app-bundle";
      readonly path: string;
      readonly version: string;
      readonly pkg: UpdatePackage;
    } & StagedCompatMetadata)
  | ({
      readonly mode: "windows-archive";
      readonly path: string;
      readonly installDir: string;
      readonly version: string;
      readonly pkg: UpdatePackage;
      readonly helperSha256: string;
      readonly exeSha256: string;
      readonly appAsarSha256: string;
      readonly appUnpackedSha256?: string;
      readonly signedManifest: SignedStagedManifest;
    } & StagedCompatMetadata)
  | ({
      readonly mode: "windows-setup";
      readonly path: string;
      readonly version: string;
      readonly pkg: UpdatePackage;
      readonly signedManifest: SignedStagedManifest;
    } & StagedCompatMetadata);

export interface PersistedStagedUpdate {
  readonly schema: 1;
  readonly mode: StagedUpdate["mode"];
  readonly version: string;
  readonly path: string;
  readonly targetBundle?: string;
  readonly installDir?: string;
  readonly helperSha256?: string;
  readonly exeSha256?: string;
  readonly appAsarSha256?: string;
  readonly appUnpackedSha256?: string;
  readonly signedManifest?: SignedStagedManifest;
  readonly requiresCleanRestart?: boolean;
  readonly minCompatibleBridgeProtocol?: number;
  readonly minCompatibleBackendVersion?: string;
  readonly pkg: UpdatePackage;
}

const STAGED_METADATA_SCHEMA = 1;
export const MAX_SIGNED_MANIFEST_BYTES = MAX_MANIFEST_BYTES;
const MAX_SIGNED_MANIFEST_BASE64_CHARS =
  Math.ceil(MAX_SIGNED_MANIFEST_BYTES / 3) * 4;
export const STAGED_METADATA_MAX_BYTES =
  MAX_SIGNED_MANIFEST_BASE64_CHARS + 64 * 1024;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const SAFE_PACKAGE_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;
const FORBIDDEN_OBJECT_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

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

function hasForbiddenKeys(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some(hasForbiddenKeys);
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) return true;
    if (hasForbiddenKeys(obj[key])) return true;
  }
  return false;
}

function resolveTargetArch(platform: string, arch: string | undefined): string {
  if (arch && arch.trim().length > 0) return arch;
  return platform === process.platform ? process.arch : "x64";
}

function decodeCanonicalManifestBase64(
  manifestBase64: string,
): Buffer | undefined {
  if (
    manifestBase64.length === 0 ||
    manifestBase64.length > MAX_SIGNED_MANIFEST_BASE64_CHARS ||
    manifestBase64.length % 4 !== 0 ||
    !BASE64_RE.test(manifestBase64)
  ) {
    return undefined;
  }
  const bytes = Buffer.from(manifestBase64, "base64");
  if (bytes.length === 0 || bytes.length > MAX_SIGNED_MANIFEST_BYTES) {
    return undefined;
  }
  return bytes.toString("base64") === manifestBase64 ? bytes : undefined;
}

export function parseSignedStagedManifest(
  raw: unknown,
): SignedStagedManifest | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  if (hasForbiddenKeys(raw)) return undefined;
  const record = raw as {
    readonly manifestBase64?: unknown;
    readonly signature?: unknown;
  };
  if (
    typeof record.manifestBase64 !== "string" ||
    typeof record.signature !== "string"
  ) {
    return undefined;
  }
  if (!decodeCanonicalManifestBase64(record.manifestBase64)) {
    return undefined;
  }
  const signature = record.signature.trim();
  if (!signature) return undefined;
  return {
    manifestBase64: record.manifestBase64,
    signature,
  };
}

function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && SHA256_HEX_RE.test(value);
}

function extractCompat(source: StagedCompatMetadata): StagedCompatMetadata {
  return {
    ...(source.requiresCleanRestart !== undefined
      ? { requiresCleanRestart: source.requiresCleanRestart }
      : {}),
    ...(source.minCompatibleBridgeProtocol !== undefined
      ? { minCompatibleBridgeProtocol: source.minCompatibleBridgeProtocol }
      : {}),
    ...(source.minCompatibleBackendVersion !== undefined
      ? { minCompatibleBackendVersion: source.minCompatibleBackendVersion }
      : {}),
  };
}

function compatMatches(
  actual: StagedCompatMetadata | undefined,
  expected: StagedCompatMetadata,
): boolean {
  return (
    actual?.requiresCleanRestart === expected.requiresCleanRestart &&
    actual?.minCompatibleBridgeProtocol ===
      expected.minCompatibleBridgeProtocol &&
    actual?.minCompatibleBackendVersion === expected.minCompatibleBackendVersion
  );
}

export function verifySignedManifestForStagedUpdate(options: {
  readonly signedManifest: SignedStagedManifest;
  readonly mode: StagedUpdate["mode"];
  readonly version: string;
  readonly pkg: UpdatePackage;
  readonly platform: string;
  readonly arch?: string;
  readonly publicKey?: string;
  readonly compat?: StagedCompatMetadata;
}): boolean {
  const {
    signedManifest,
    mode,
    version,
    pkg,
    platform,
    arch,
    publicKey,
    compat,
  } = options;
  if (
    !isValidVersion(version) ||
    !SAFE_PACKAGE_FILE_RE.test(pkg.file) ||
    pkg.file === "." ||
    pkg.file === ".." ||
    !SHA256_HEX_RE.test(pkg.sha256) ||
    !Number.isSafeInteger(pkg.size) ||
    pkg.size <= 0
  ) {
    return false;
  }
  const bytes = decodeCanonicalManifestBase64(signedManifest.manifestBase64);
  if (!bytes) return false;
  let verified: ReturnType<typeof verifyAnyManifest>;
  try {
    verified = verifyAnyManifest(
      bytes,
      signedManifest.signature,
      publicKey ?? UPDATE_PUBLIC_KEY,
    );
  } catch {
    return false;
  }
  const resolvedArch = resolveTargetArch(platform, arch);
  const resolved =
    verified.kind === "v2"
      ? {
          version: verified.manifest.version,
          pkg:
            mode === "windows-archive"
              ? archivePackageFor(verified.manifest, platform, resolvedArch)
              : packageFor(verified.manifest, platform, resolvedArch),
          compat: extractCompat(verified.manifest),
        }
      : verified.manifest.shell
        ? {
            version: verified.manifest.shell.version,
            pkg:
              mode === "windows-archive"
                ? shellArchivePackageFor(
                    verified.manifest.shell,
                    platform,
                    resolvedArch,
                  )
                : shellPackageFor(
                    verified.manifest.shell,
                    platform,
                    resolvedArch,
                  ),
            compat: extractCompat(verified.manifest.shell),
          }
        : undefined;
  if (!resolved || resolved.version !== version || !resolved.pkg) return false;
  return (
    resolved.pkg.file === pkg.file &&
    resolved.pkg.size === pkg.size &&
    sha256DigestsEqual(resolved.pkg.sha256, pkg.sha256) &&
    compatMatches(compat, resolved.compat)
  );
}

export function rmOptionsForPlatform(
  platform: string,
  recursive = false,
): {
  readonly force: true;
  readonly recursive?: true;
  readonly maxRetries?: number;
  readonly retryDelay?: number;
} {
  return {
    force: true,
    ...(recursive ? { recursive: true } : {}),
    ...(platform === "win32" ? WINDOWS_RM_RETRY : {}),
  };
}

export function normalizeCleanupPath(platform: string, target: string): string {
  const resolved = path.resolve(target);
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function stagedRootPath(staged: StagedUpdate): string {
  return staged.mode === "windows-setup"
    ? staged.path
    : path.dirname(staged.path);
}

export function stagedMetadataPath(downloadDirectory: string): string {
  return path.join(downloadDirectory, STAGED_METADATA_FILE);
}

export async function verifyPackageStream(
  source: Readable,
  pkg: UpdatePackage,
): Promise<void> {
  const hash = createHash("sha256");
  let received = 0;
  for await (const chunk of source) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    received += buf.length;
    if (received > pkg.size)
      throw new UpdateError("Update package is larger than announced");
    hash.update(buf);
  }
  if (
    received !== pkg.size ||
    !sha256DigestsEqual(hash.digest("hex"), pkg.sha256)
  )
    throw new UpdateError("Update package does not match its checksum");
}

export async function verifyStagedWindowsApp(
  appDir: string,
  options?: { readonly fs?: UnpatchedFsPromises },
): Promise<VerifiedStagedWindowsApp> {
  const fsOps = options?.fs ?? getUnpatchedFsPromises();
  const resourcesDir = path.join(appDir, "resources");
  const computerDir = path.join(resourcesDir, "computer");
  const exePath = path.join(appDir, "LingerX.exe");
  const helperPath = path.join(computerDir, "linger-computer-daemon.exe");
  const appAsarPath = path.join(resourcesDir, "app.asar");
  const appUnpackedDir = path.join(resourcesDir, "app.asar.unpacked");
  const appSubDir = path.join(resourcesDir, "app");
  const [
    appStat,
    resStat,
    compStat,
    exeStat,
    helperStat,
    asarStat,
    unpackedStat,
    appSubDirStat,
  ] = await Promise.all([
    fsOps.lstat(appDir).catch(() => undefined),
    fsOps.lstat(resourcesDir).catch(() => undefined),
    fsOps.lstat(computerDir).catch(() => undefined),
    fsOps.lstat(exePath).catch(() => undefined),
    fsOps.lstat(helperPath).catch(() => undefined),
    fsOps.lstat(appAsarPath).catch(() => undefined),
    fsOps.lstat(appUnpackedDir).catch(() => undefined),
    fsOps.lstat(appSubDir).catch(() => undefined),
  ]);
  if (!appStat?.isDirectory() || appStat.isSymbolicLink())
    throw new UpdateError("Update package has no LingerX folder");
  if (
    !resStat?.isDirectory() ||
    resStat.isSymbolicLink() ||
    !compStat?.isDirectory() ||
    compStat.isSymbolicLink()
  )
    throw new UpdateError("Update package has an invalid helper directory");
  if (!exeStat?.isFile() || exeStat.isSymbolicLink() || exeStat.size <= 0)
    throw new UpdateError("Update package has no LingerX.exe");
  if (
    !helperStat?.isFile() ||
    helperStat.isSymbolicLink() ||
    helperStat.size <= 0
  )
    throw new UpdateError("Update package has no update helper");

  let appAsarSha256: string;
  let appUnpackedSha256: string | undefined;
  if (asarStat !== undefined) {
    if (!asarStat.isFile() || asarStat.isSymbolicLink() || asarStat.size <= 0) {
      throw new UpdateError("Update package has an invalid resources/app.asar");
    }
    const hashedAsar = await sha256RegularFileNoFollow(
      appAsarPath,
      undefined,
      fsOps,
    );
    appAsarSha256 = hashedAsar.sha256;
    if (unpackedStat !== undefined) {
      if (!unpackedStat.isDirectory() || unpackedStat.isSymbolicLink()) {
        throw new UpdateError(
          "Update package has an invalid resources/app.asar.unpacked directory",
        );
      }
      const unpackedTree = await computeBundleTreeManifest(
        appUnpackedDir,
        undefined,
        { allowInternalSymlinks: false, fs: fsOps },
      );
      appUnpackedSha256 = unpackedTree.treeDigest;
    }
  } else if (appSubDirStat !== undefined) {
    if (!appSubDirStat.isDirectory() || appSubDirStat.isSymbolicLink()) {
      throw new UpdateError(
        "Update package has an invalid resources/app directory",
      );
    }
    if (unpackedStat !== undefined) {
      throw new UpdateError(
        "Update package has unexpected resources/app.asar.unpacked without resources/app.asar",
      );
    }
    const appEntries = await fsOps.readdir(appSubDir).catch(() => undefined);
    if (!Array.isArray(appEntries) || appEntries.length === 0) {
      throw new UpdateError(
        "Update package has an empty resources/app directory",
      );
    }
    const appTree = await computeBundleTreeManifest(appSubDir, undefined, {
      allowInternalSymlinks: false,
      fs: fsOps,
    });
    appAsarSha256 = appTree.treeDigest;
  } else {
    throw new UpdateError("Update package has no resources/app.asar");
  }

  const [hashedHelper, hashedExe] = await Promise.all([
    sha256RegularFileNoFollow(helperPath, undefined, fsOps),
    sha256RegularFileNoFollow(exePath, undefined, fsOps),
  ]);
  return {
    helperSha256: hashedHelper.sha256,
    exeSha256: hashedExe.sha256,
    appAsarSha256,
    ...(appUnpackedSha256 !== undefined ? { appUnpackedSha256 } : {}),
  };
}

export async function clearStagedMetadata(options: {
  readonly downloadDirectory: string;
  readonly platform: string;
}): Promise<void> {
  await rm(
    stagedMetadataPath(options.downloadDirectory),
    rmOptionsForPlatform(options.platform),
  ).catch(() => undefined);
}

export async function writeStagedMetadata(options: {
  readonly downloadDirectory: string;
  readonly platform: string;
  readonly staged: StagedUpdate;
  readonly targetBundle?: string;
  readonly isCurrent: () => boolean;
  readonly trackActivePath: (target: string) => () => void;
  readonly log?: Logger;
}): Promise<void> {
  const { downloadDirectory, platform, staged } = options;
  if (!isValidVersion(staged.version)) {
    throw new UpdateError("Staged update has an invalid version");
  }
  const metadataPath = stagedMetadataPath(downloadDirectory);
  const tmpPath = path.join(
    downloadDirectory,
    `.${STAGED_METADATA_FILE}.${randomUUID()}.tmp`,
  );
  const untrackTmp = options.trackActivePath(tmpPath);
  const payload: PersistedStagedUpdate = {
    schema: STAGED_METADATA_SCHEMA,
    mode: staged.mode,
    version: staged.version,
    path: staged.path,
    ...(staged.mode === "app-bundle" && options.targetBundle
      ? { targetBundle: options.targetBundle }
      : {}),
    ...(staged.mode === "windows-archive"
      ? {
          installDir: staged.installDir,
          helperSha256: staged.helperSha256,
          exeSha256: staged.exeSha256,
          appAsarSha256: staged.appAsarSha256,
          ...(staged.appUnpackedSha256 !== undefined
            ? { appUnpackedSha256: staged.appUnpackedSha256 }
            : {}),
          signedManifest: staged.signedManifest,
        }
      : {}),
    ...(staged.mode === "windows-setup"
      ? { signedManifest: staged.signedManifest }
      : {}),
    ...extractCompat(staged),
    pkg: staged.pkg,
  };
  try {
    await mkdir(downloadDirectory, { recursive: true, mode: 0o700 });
    await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, {
      mode: 0o600,
    });
    if (!options.isCurrent()) {
      await rm(tmpPath, rmOptionsForPlatform(platform)).catch(() => undefined);
      return;
    }
    await renameRetrying(tmpPath, metadataPath, {
      platform: platform as NodeJS.Platform,
    });
    if (!options.isCurrent()) {
      await clearStagedMetadata({ downloadDirectory, platform });
    }
  } catch (error) {
    await rm(tmpPath, rmOptionsForPlatform(platform)).catch(() => undefined);
    options.log?.warn("update.staged_metadata_write_failed", {
      version: staged.version,
      error: String(error),
    });
    throw error instanceof UpdateError
      ? error
      : new UpdateError(
          `Couldn't persist staged update metadata: ${String(error)}`,
        );
  } finally {
    untrackTmp();
  }
}

export function parsePersistedStagedUpdate(options: {
  readonly raw: unknown;
  readonly currentVersion: string;
  readonly downloadDirectory: string;
  readonly platform: string;
  readonly arch?: string;
  readonly publicKey?: string;
  readonly install: StagedUpdateInstallTarget;
}): StagedUpdate | undefined {
  const { raw, currentVersion, downloadDirectory, platform, install } = options;
  if (
    !raw ||
    typeof raw !== "object" ||
    Array.isArray(raw) ||
    hasForbiddenKeys(raw)
  ) {
    return undefined;
  }
  const record = raw as Record<string, unknown>;
  if (record.schema !== STAGED_METADATA_SCHEMA) return undefined;
  const { mode, version, path: stagedPath, pkg: pkgRaw } = record;
  if (
    typeof version !== "string" ||
    !isValidVersion(version) ||
    !isValidVersion(currentVersion) ||
    typeof stagedPath !== "string" ||
    !stagedPath ||
    !pkgRaw ||
    typeof pkgRaw !== "object" ||
    Array.isArray(pkgRaw)
  ) {
    return undefined;
  }
  try {
    if (compareVersions(version, currentVersion) <= 0) return undefined;
  } catch {
    return undefined;
  }
  const pkgRecord = pkgRaw as Record<string, unknown>;
  if (
    typeof pkgRecord.file !== "string" ||
    !SAFE_PACKAGE_FILE_RE.test(pkgRecord.file) ||
    pkgRecord.file === "." ||
    pkgRecord.file === ".." ||
    !isSha256Hex(pkgRecord.sha256) ||
    typeof pkgRecord.size !== "number" ||
    !Number.isSafeInteger(pkgRecord.size) ||
    pkgRecord.size <= 0
  ) {
    return undefined;
  }
  const pkg: UpdatePackage = {
    file: pkgRecord.file,
    sha256: pkgRecord.sha256,
    size: pkgRecord.size,
  };
  const { arch, publicKey } = options;
  const isWindows = platform === "win32";
  const expectedWrapper = isWindows
    ? `${STAGED_PREFIX}${version}`.toLowerCase()
    : `${STAGED_PREFIX}${version}`;
  const matchesStagedWrapper = (dirName: string): boolean =>
    (isWindows ? dirName.toLowerCase() : dirName) === expectedWrapper;
  const normalizedDownloadDir = normalizeCleanupPath(
    platform,
    downloadDirectory,
  );
  if (!path.isAbsolute(stagedPath)) return undefined;
  const resolvedStagedPath = path.resolve(stagedPath);

  if (
    record.requiresCleanRestart !== undefined &&
    typeof record.requiresCleanRestart !== "boolean"
  ) {
    return undefined;
  }
  if (
    record.minCompatibleBridgeProtocol !== undefined &&
    (typeof record.minCompatibleBridgeProtocol !== "number" ||
      !Number.isInteger(record.minCompatibleBridgeProtocol) ||
      record.minCompatibleBridgeProtocol < 0)
  ) {
    return undefined;
  }
  if (
    record.minCompatibleBackendVersion !== undefined &&
    (typeof record.minCompatibleBackendVersion !== "string" ||
      !isValidVersion(record.minCompatibleBackendVersion))
  ) {
    return undefined;
  }

  const compat: StagedCompatMetadata = {
    ...(typeof record.requiresCleanRestart === "boolean"
      ? { requiresCleanRestart: record.requiresCleanRestart }
      : {}),
    ...(typeof record.minCompatibleBridgeProtocol === "number"
      ? { minCompatibleBridgeProtocol: record.minCompatibleBridgeProtocol }
      : {}),
    ...(typeof record.minCompatibleBackendVersion === "string"
      ? { minCompatibleBackendVersion: record.minCompatibleBackendVersion }
      : {}),
  };

  if (mode === "app-bundle") {
    if (install.kind !== "app-bundle") return undefined;
    if (
      typeof record.targetBundle !== "string" ||
      normalizeCleanupPath(platform, record.targetBundle) !==
        normalizeCleanupPath(platform, install.appBundle)
    ) {
      return undefined;
    }
    if (path.basename(resolvedStagedPath) !== path.basename(install.appBundle))
      return undefined;
    const wrapper = path.dirname(resolvedStagedPath);
    if (!matchesStagedWrapper(path.basename(wrapper))) return undefined;
    const wrapperParent = normalizeCleanupPath(platform, path.dirname(wrapper));
    const bundleParent = normalizeCleanupPath(
      platform,
      path.dirname(install.appBundle),
    );
    if (
      wrapperParent !== normalizedDownloadDir &&
      wrapperParent !== bundleParent
    ) {
      return undefined;
    }
    return {
      mode: "app-bundle",
      path: resolvedStagedPath,
      version,
      pkg,
      ...compat,
    };
  }

  if (mode === "windows-archive") {
    if (install.kind !== "windows-setup" || !install.installDir)
      return undefined;
    if (
      typeof record.installDir !== "string" ||
      normalizeCleanupPath(platform, record.installDir) !==
        normalizeCleanupPath(platform, install.installDir)
    ) {
      return undefined;
    }
    const baseNameLower = path.basename(resolvedStagedPath).toLowerCase();
    if (baseNameLower !== "linger" && baseNameLower !== "lingerx")
      return undefined;
    const wrapper = path.dirname(resolvedStagedPath);
    if (!matchesStagedWrapper(path.basename(wrapper))) return undefined;
    const wrapperParent = normalizeCleanupPath(platform, path.dirname(wrapper));
    const installParent = normalizeCleanupPath(
      platform,
      path.dirname(install.installDir),
    );
    if (wrapperParent !== installParent) return undefined;
    if (
      !isSha256Hex(record.helperSha256) ||
      !isSha256Hex(record.exeSha256) ||
      !isSha256Hex(record.appAsarSha256)
    ) {
      return undefined;
    }
    let appUnpackedSha256: string | undefined;
    if (record.appUnpackedSha256 !== undefined) {
      if (!isSha256Hex(record.appUnpackedSha256)) return undefined;
      appUnpackedSha256 = record.appUnpackedSha256;
    }
    const signedManifest = parseSignedStagedManifest(record.signedManifest);
    if (!signedManifest) return undefined;
    if (
      !verifySignedManifestForStagedUpdate({
        signedManifest,
        mode: "windows-archive",
        version,
        pkg,
        platform,
        arch,
        publicKey,
        compat,
      })
    ) {
      return undefined;
    }
    return {
      mode: "windows-archive",
      path: resolvedStagedPath,
      installDir: install.installDir,
      version,
      pkg,
      helperSha256: record.helperSha256,
      exeSha256: record.exeSha256,
      appAsarSha256: record.appAsarSha256,
      ...(appUnpackedSha256 !== undefined ? { appUnpackedSha256 } : {}),
      signedManifest,
      ...compat,
    };
  }

  if (mode === "windows-setup") {
    if (install.kind !== "windows-setup") return undefined;
    if (
      normalizeCleanupPath(platform, path.dirname(resolvedStagedPath)) !==
      normalizedDownloadDir
    ) {
      return undefined;
    }
    const stagedBaseName = path.basename(resolvedStagedPath);
    if (stagedBaseName === STAGED_METADATA_FILE) return undefined;
    const normalizedBase = isWindows
      ? stagedBaseName.toLowerCase()
      : stagedBaseName;
    const expectedDirect = isWindows ? pkg.file.toLowerCase() : pkg.file;
    const expectedVersioned = isWindows
      ? `${version}-${pkg.file}`.toLowerCase()
      : `${version}-${pkg.file}`;
    if (
      normalizedBase !== expectedDirect &&
      normalizedBase !== expectedVersioned
    ) {
      return undefined;
    }
    const signedManifest = parseSignedStagedManifest(record.signedManifest);
    if (!signedManifest) return undefined;
    if (
      !verifySignedManifestForStagedUpdate({
        signedManifest,
        mode: "windows-setup",
        version,
        pkg,
        platform,
        arch,
        publicKey,
        compat,
      })
    ) {
      return undefined;
    }
    return {
      mode: "windows-setup",
      path: resolvedStagedPath,
      version,
      pkg,
      signedManifest,
      ...compat,
    };
  }

  return undefined;
}

export async function verifyRestoredStagedUpdate(
  staged: StagedUpdate,
  options: {
    readonly platform?: string;
    readonly arch?: string;
    readonly publicKey?: string;
    readonly fs?: UnpatchedFsPromises;
    readonly verifyWindowsAppSignature?: (
      stagedTarget: string,
    ) => Promise<void>;
  } = {},
): Promise<boolean> {
  if (!isValidVersion(staged.version)) return false;
  const fsOps = options.fs ?? getUnpatchedFsPromises();
  if (staged.mode === "app-bundle") {
    const wrapper = path.dirname(staged.path);
    const [wrapperStat, appStat] = await Promise.all([
      fsOps.lstat(wrapper).catch(() => undefined),
      fsOps.lstat(staged.path).catch(() => undefined),
    ]);
    if (
      !wrapperStat?.isDirectory() ||
      wrapperStat.isSymbolicLink() ||
      !appStat?.isDirectory() ||
      appStat.isSymbolicLink()
    ) {
      return false;
    }
    const entries = await fsOps.readdir(staged.path).catch(() => undefined);
    return Array.isArray(entries) && entries.length > 0;
  }
  const compat = extractCompat(staged);
  const platform = options.platform ?? "win32";
  if (staged.mode === "windows-archive") {
    if (
      !SHA256_HEX_RE.test(staged.helperSha256) ||
      !SHA256_HEX_RE.test(staged.exeSha256) ||
      !SHA256_HEX_RE.test(staged.appAsarSha256) ||
      (staged.appUnpackedSha256 !== undefined &&
        !SHA256_HEX_RE.test(staged.appUnpackedSha256)) ||
      !verifySignedManifestForStagedUpdate({
        signedManifest: staged.signedManifest,
        mode: "windows-archive",
        version: staged.version,
        pkg: staged.pkg,
        platform,
        arch: options.arch,
        publicKey: options.publicKey,
        compat,
      })
    ) {
      return false;
    }
    const wrapperStat = await fsOps
      .lstat(path.dirname(staged.path))
      .catch(() => undefined);
    if (!wrapperStat?.isDirectory() || wrapperStat.isSymbolicLink())
      return false;
    try {
      const verified = await verifyStagedWindowsApp(staged.path, { fs: fsOps });
      if (
        !sha256DigestsEqual(verified.helperSha256, staged.helperSha256) ||
        !sha256DigestsEqual(verified.exeSha256, staged.exeSha256) ||
        !sha256DigestsEqual(verified.appAsarSha256, staged.appAsarSha256)
      ) {
        return false;
      }
      if (staged.appUnpackedSha256 !== undefined) {
        if (
          !verified.appUnpackedSha256 ||
          !sha256DigestsEqual(
            verified.appUnpackedSha256,
            staged.appUnpackedSha256,
          )
        ) {
          return false;
        }
      } else if (verified.appUnpackedSha256 !== undefined) {
        return false;
      }
      if (options.verifyWindowsAppSignature) {
        await options.verifyWindowsAppSignature(staged.path);
      }
      return true;
    } catch {
      return false;
    }
  }
  if (
    !verifySignedManifestForStagedUpdate({
      signedManifest: staged.signedManifest,
      mode: "windows-setup",
      version: staged.version,
      pkg: staged.pkg,
      platform,
      arch: options.arch,
      publicKey: options.publicKey,
      compat,
    })
  ) {
    return false;
  }
  const fileStat = await fsOps.lstat(staged.path).catch(() => undefined);
  if (
    !fileStat?.isFile() ||
    fileStat.isSymbolicLink() ||
    fileStat.size !== staged.pkg.size
  ) {
    return false;
  }
  try {
    const hashed = await sha256RegularFileNoFollow(
      staged.path,
      undefined,
      fsOps,
    );
    if (
      hashed.size !== staged.pkg.size ||
      !sha256DigestsEqual(hashed.sha256, staged.pkg.sha256)
    ) {
      return false;
    }
    if (options.verifyWindowsAppSignature) {
      await options.verifyWindowsAppSignature(staged.path);
    }
    return true;
  } catch {
    return false;
  }
}

export async function restorePersistedStagedUpdate(options: {
  readonly currentVersion: string;
  readonly downloadDirectory: string;
  readonly platform: string;
  readonly arch?: string;
  readonly publicKey?: string;
  readonly fs?: UnpatchedFsPromises;
  readonly install: StagedUpdateInstallTarget | undefined;
  readonly verifyWindowsAppSignature?: (stagedTarget: string) => Promise<void>;
  readonly log?: Logger;
}): Promise<StagedUpdate | undefined> {
  if (!options.install || options.install.kind === "download") return undefined;
  const metadataPath = stagedMetadataPath(options.downloadDirectory);
  const metaStat = await lstat(metadataPath).catch(() => undefined);
  if (!metaStat) return undefined;
  const discard = async (reason: string): Promise<undefined> => {
    options.log?.info("update.staged_restore_discarded", { reason });
    await clearStagedMetadata({
      downloadDirectory: options.downloadDirectory,
      platform: options.platform,
    });
    return undefined;
  };
  if (
    !metaStat.isFile() ||
    metaStat.isSymbolicLink() ||
    metaStat.size > STAGED_METADATA_MAX_BYTES
  ) {
    return discard("invalid_metadata_file");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(metadataPath, "utf8"));
  } catch {
    return discard("corrupt_metadata_json");
  }
  const parsed = parsePersistedStagedUpdate({
    raw,
    currentVersion: options.currentVersion,
    downloadDirectory: options.downloadDirectory,
    platform: options.platform,
    arch: options.arch,
    publicKey: options.publicKey,
    install: options.install,
  });
  if (!parsed) return discard("metadata_mismatch_or_obsolete");
  const verified = await verifyRestoredStagedUpdate(parsed, {
    platform: options.platform,
    arch: options.arch,
    publicKey: options.publicKey,
    fs: options.fs,
    verifyWindowsAppSignature: options.verifyWindowsAppSignature,
  });
  if (!verified) return discard("staged_artifact_invalid");
  options.log?.info("update.staged_restored", {
    version: parsed.version,
    mode: parsed.mode,
  });
  return parsed;
}
