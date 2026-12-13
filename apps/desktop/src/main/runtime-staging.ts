import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  constants as fsConstants,
  createReadStream,
  existsSync,
  realpathSync,
} from "node:fs";
import {
  chmod,
  copyFile,
  cp,
  lstat,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
} from "node:fs/promises";
import path from "node:path";

import {
  removeRetrying,
  renameRetrying,
} from "@linger/local-installation/fs-retry";
import { writeJsonAtomic } from "@linger/local-installation/release-descriptor";

export type StagedRuntimeKind = "daemon" | "computer-tools" | "teamhub-cli";

export interface StagedBinaryResult {
  readonly path: string;
  readonly dir: string;
  readonly sha256: string;
  readonly reused: boolean;
}

export interface StagedDirectoryResult {
  readonly dir: string;
  readonly sha256: string;
  readonly reused: boolean;
}

export interface StagedShellRuntime {
  readonly stagedRoot: string;
  readonly daemon: StagedBinaryResult;
  readonly computerTools?: StagedDirectoryResult;
  readonly teamhubCli?: StagedDirectoryResult;
}

interface VerifiedRuntimeMarker {
  readonly schema: 1;
  readonly kind: StagedRuntimeKind;
  readonly sha256: string;
  readonly entry?: string;
  readonly sizeBytes?: number;
  readonly verifiedAt: string;
}

const VERIFIED_MARKER_SUFFIX = ".verified.json";
const MAX_MARKER_BYTES = 64 * 1024;
const MAX_MANIFEST_BYTES = 8 * 1024 * 1024;
const DEFAULT_PRUNE_MIN_AGE_MS = 24 * 60 * 60_000;
const STAGED_HASH_PREFIX_LEN = 16;

export function runtimeStoreRoot(home: string): string {
  return path.join(home, "store", "runtime");
}

function kindStoreDir(home: string, kind: StagedRuntimeKind): string {
  return path.join(runtimeStoreRoot(home), kind);
}

function markerPathFor(finalDir: string): string {
  return `${finalDir}${VERIFIED_MARKER_SUFFIX}`;
}

async function sha256File(
  filePath: string,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath, { signal })) {
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex");
}

async function readVerifiedMarker(
  finalDir: string,
): Promise<VerifiedRuntimeMarker | undefined> {
  try {
    const markerFile = markerPathFor(finalDir);
    const info = await lstat(markerFile);
    if (
      info.isSymbolicLink() ||
      !info.isFile() ||
      info.size > MAX_MARKER_BYTES
    ) {
      return undefined;
    }
    const raw = JSON.parse(
      await readFile(markerFile, "utf8"),
    ) as Partial<VerifiedRuntimeMarker>;
    if (
      raw.schema !== 1 ||
      (raw.kind !== "daemon" &&
        raw.kind !== "computer-tools" &&
        raw.kind !== "teamhub-cli") ||
      typeof raw.sha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(raw.sha256)
    ) {
      return undefined;
    }
    return raw as VerifiedRuntimeMarker;
  } catch {
    return undefined;
  }
}

async function runSimpleCommand(
  executable: string,
  args: readonly string[],
  cwd: string,
  signal?: AbortSignal,
): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const child = spawn(executable, [...args], {
      cwd,
      stdio: ["ignore", "ignore", "ignore"],
      signal,
      windowsHide: true,
    });
    child.once("error", reject);
    child.once("close", (code) => resolve(code ?? 1));
  });
}

async function hasMacQuarantine(
  probes: readonly string[],
  signal?: AbortSignal,
): Promise<boolean> {
  const existing = probes.filter((entry) => existsSync(entry));
  if (existing.length === 0) return false;
  return new Promise<boolean>((resolve, reject) => {
    const child = spawn(
      "/usr/bin/xattr",
      ["-p", "com.apple.quarantine", "--", ...existing],
      {
        stdio: ["ignore", "pipe", "ignore"],
        signal,
        windowsHide: true,
      },
    );
    let hasOutput = false;
    child.stdout.on("data", (chunk: Buffer) => {
      if (!hasOutput && chunk.toString("utf8").trim().length > 0) {
        hasOutput = true;
      }
    });
    child.once("error", () => {
      if (signal?.aborted) reject(signal.reason);
      else resolve(false);
    });
    child.once("close", (code) => {
      if (signal?.aborted) reject(signal.reason);
      else if (code === 0) resolve(true);
      else if (code === 1) resolve(hasOutput);
      else resolve(false);
    });
  });
}

async function unquarantineIfNeeded(
  target: string,
  platform: NodeJS.Platform,
  signal?: AbortSignal,
  probes: readonly string[] = [],
): Promise<void> {
  if (platform !== "darwin" || process.platform !== "darwin") return;
  if (!(await hasMacQuarantine([target, ...probes], signal))) return;
  await runSimpleCommand(
    "/usr/bin/xattr",
    ["-dr", "com.apple.quarantine", "--", target],
    path.dirname(target),
    signal,
  ).catch(() => undefined);
}

async function cloneDirectory(
  sourceDir: string,
  stagingDir: string,
  platform: NodeJS.Platform,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  if (platform === "darwin" && process.platform === "darwin") {
    try {
      const code = await runSimpleCommand(
        "/bin/cp",
        ["-Rpc", "--", sourceDir, stagingDir],
        path.dirname(stagingDir),
        signal,
      );
      if (code === 0) return;
      await removeRetrying(stagingDir);
    } catch (error) {
      if (signal?.aborted) throw error;
      await removeRetrying(stagingDir);
    }
  }
  await cp(sourceDir, stagingDir, {
    recursive: true,
    verbatimSymlinks: true,
    preserveTimestamps: true,
    mode: fsConstants.COPYFILE_FICLONE,
  });
}

async function publishStagedDirectory(
  stagingDir: string,
  finalDir: string,
  platform: NodeJS.Platform,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  try {
    await renameRetrying(stagingDir, finalDir, { platform, signal });
  } catch (error) {
    // Another process/startup may have published the identical immutable
    // content-addressed directory concurrently.
    if (existsSync(finalDir)) {
      await removeRetrying(stagingDir).catch(() => undefined);
      return;
    }
    throw error;
  }
}

/**
 * Stages `linger-computer-daemon(.exe)` into `<home>/store/runtime/daemon/<sha>/`
 * so the detached daemon never runs from inside `.app` or `<installDir>`.
 */
export async function stageDaemonBinary(options: {
  readonly home: string;
  readonly sourcePath: string;
  readonly platform?: NodeJS.Platform;
  readonly signal?: AbortSignal;
}): Promise<StagedBinaryResult> {
  const platform = options.platform ?? process.platform;
  const signal = options.signal;
  signal?.throwIfAborted();

  const srcStat = await stat(options.sourcePath);
  if (!srcStat.isFile()) {
    throw new Error(
      `Daemon source is not a regular file: ${options.sourcePath}`,
    );
  }
  const sha256 = await sha256File(options.sourcePath, signal);
  const hashDir = sha256.slice(0, STAGED_HASH_PREFIX_LEN);
  const binaryName = path.basename(options.sourcePath);
  const finalDir = path.join(kindStoreDir(options.home, "daemon"), hashDir);
  const finalPath = path.join(finalDir, binaryName);

  const marker = await readVerifiedMarker(finalDir);
  if (
    marker?.kind === "daemon" &&
    marker.sha256 === sha256 &&
    marker.entry === binaryName
  ) {
    const existing = await stat(finalPath).catch(() => undefined);
    if (existing?.isFile() && existing.size === srcStat.size) {
      return { path: finalPath, dir: finalDir, sha256, reused: true };
    }
  }

  await mkdir(path.dirname(finalDir), { recursive: true, mode: 0o700 });
  const stagingDir = `${finalDir}.staging-${process.pid}-${randomUUID().slice(0, 8)}`;
  await removeRetrying(stagingDir);
  try {
    await mkdir(stagingDir, { recursive: true, mode: 0o700 });
    const stagedBin = path.join(stagingDir, binaryName);
    await copyFile(options.sourcePath, stagedBin, fsConstants.COPYFILE_FICLONE);
    const copiedSha = await sha256File(stagedBin, signal);
    if (copiedSha !== sha256) {
      throw new Error("Staged daemon binary checksum mismatch");
    }
    if (platform !== "win32") {
      await chmod(stagedBin, 0o755);
    }
    await unquarantineIfNeeded(stagingDir, platform, signal, [
      stagedBin,
      options.sourcePath,
    ]);
    if (existsSync(finalDir)) {
      const existingSha = await sha256File(finalPath, signal).catch(
        () => undefined,
      );
      if (existingSha !== sha256) {
        await removeRetrying(finalDir);
      }
    }
    await publishStagedDirectory(stagingDir, finalDir, platform, signal);
    const verifiedFinalSha = await sha256File(finalPath, signal);
    if (verifiedFinalSha !== sha256) {
      throw new Error("Published daemon binary checksum mismatch");
    }
    await writeJsonAtomic(markerPathFor(finalDir), {
      schema: 1,
      kind: "daemon",
      sha256,
      entry: binaryName,
      sizeBytes: srcStat.size,
      verifiedAt: new Date().toISOString(),
    } satisfies VerifiedRuntimeMarker);
    return { path: finalPath, dir: finalDir, sha256, reused: false };
  } catch (error) {
    await removeRetrying(stagingDir).catch(() => undefined);
    throw error;
  }
}

interface ComputerToolsManifest {
  readonly schema_version?: number;
  readonly assets?: ReadonlyArray<{
    readonly path?: string;
    readonly size_bytes?: number;
  }>;
}

async function verifyComputerToolsManifestDir(
  dir: string,
  expectedManifestSha: string,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    const manifestFile = path.join(dir, "manifest.json");
    const manifestStat = await lstat(manifestFile);
    if (
      manifestStat.isSymbolicLink() ||
      !manifestStat.isFile() ||
      manifestStat.size > MAX_MANIFEST_BYTES
    ) {
      return false;
    }
    const actualSha = await sha256File(manifestFile, signal);
    if (actualSha !== expectedManifestSha) return false;
    const manifest = JSON.parse(
      await readFile(manifestFile, "utf8"),
    ) as ComputerToolsManifest;
    if (manifest.schema_version !== 1 || !Array.isArray(manifest.assets)) {
      return false;
    }
    for (const asset of manifest.assets) {
      if (
        typeof asset.path !== "string" ||
        !asset.path ||
        typeof asset.size_bytes !== "number"
      ) {
        return false;
      }
      const assetPath = path.join(dir, ...asset.path.split("/"));
      const assetInfo = await lstat(assetPath);
      if (
        assetInfo.isSymbolicLink() ||
        !assetInfo.isFile() ||
        assetInfo.size !== asset.size_bytes
      ) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Stages `resources/cli/computer-tools/` (bundled `pi`, `pi-mcp.mjs`,
 * Playwright, QuickJS, and macOS `cua-driver` + `CuaDriver.app`) into
 * `<home>/store/runtime/computer-tools/<manifestSha>/`.
 *
 * IMPORTANT: The verification marker is written as a sibling file
 * `<dir>.verified.json`, NEVER inside `<dir>`, because Go's
 * `localtools.Installed()` strictly rejects any unlisted file inside the
 * computer-tools tree.
 */
export async function stageComputerToolsDirectory(options: {
  readonly home: string;
  readonly sourceDir: string;
  readonly platform?: NodeJS.Platform;
  readonly signal?: AbortSignal;
}): Promise<StagedDirectoryResult | undefined> {
  const platform = options.platform ?? process.platform;
  const signal = options.signal;
  signal?.throwIfAborted();

  const manifestFile = path.join(options.sourceDir, "manifest.json");
  if (!existsSync(manifestFile)) return undefined;
  const manifestInfo = await lstat(manifestFile).catch(() => undefined);
  if (
    !manifestInfo ||
    manifestInfo.isSymbolicLink() ||
    !manifestInfo.isFile() ||
    manifestInfo.size > MAX_MANIFEST_BYTES
  ) {
    return undefined;
  }
  const sha256 = await sha256File(manifestFile, signal);
  const hashDir = sha256.slice(0, STAGED_HASH_PREFIX_LEN);
  const finalDir = path.join(
    kindStoreDir(options.home, "computer-tools"),
    hashDir,
  );

  const marker = await readVerifiedMarker(finalDir);
  if (
    marker?.kind === "computer-tools" &&
    marker.sha256 === sha256 &&
    existsSync(path.join(finalDir, "manifest.json"))
  ) {
    const existingSha = await sha256File(
      path.join(finalDir, "manifest.json"),
      signal,
    ).catch(() => undefined);
    if (existingSha === sha256) {
      return { dir: finalDir, sha256, reused: true };
    }
  }

  await mkdir(path.dirname(finalDir), { recursive: true, mode: 0o700 });
  const stagingDir = `${finalDir}.staging-${process.pid}-${randomUUID().slice(0, 8)}`;
  await removeRetrying(stagingDir);
  try {
    await cloneDirectory(options.sourceDir, stagingDir, platform, signal);
    const valid = await verifyComputerToolsManifestDir(
      stagingDir,
      sha256,
      signal,
    );
    if (!valid) {
      throw new Error("Staged computer-tools manifest verification failed");
    }
    await unquarantineIfNeeded(stagingDir, platform, signal, [
      path.join(stagingDir, "manifest.json"),
      options.sourceDir,
    ]);
    if (existsSync(finalDir)) {
      const existingValid = await verifyComputerToolsManifestDir(
        finalDir,
        sha256,
        signal,
      );
      if (!existingValid) {
        await removeRetrying(finalDir);
      }
    }
    await publishStagedDirectory(stagingDir, finalDir, platform, signal);
    await writeJsonAtomic(markerPathFor(finalDir), {
      schema: 1,
      kind: "computer-tools",
      sha256,
      verifiedAt: new Date().toISOString(),
    } satisfies VerifiedRuntimeMarker);
    return { dir: finalDir, sha256, reused: false };
  } catch (error) {
    await removeRetrying(stagingDir).catch(() => undefined);
    throw error;
  }
}

async function hashDirectoryContents(
  rootDir: string,
  signal?: AbortSignal,
): Promise<string> {
  const files: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    signal?.throwIfAborted();
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        files.push(full);
      }
    }
  };
  await walk(rootDir);
  const hash = createHash("sha256");
  for (const file of files) {
    const rel = path.relative(rootDir, file).split(path.sep).join("/");
    hash.update(rel);
    hash.update("\0");
    hash.update(await sha256File(file, signal));
    hash.update("\n");
  }
  return hash.digest("hex");
}

/**
 * Stages bundled `teamhub-cli/` into `<home>/store/runtime/teamhub-cli/<sha>/`
 * so running harnesses never execute TeamHub CLI launchers from `.app`/`<installDir>`.
 */
export async function stageTeamhubCliDirectory(options: {
  readonly home: string;
  readonly sourceDir: string;
  readonly platform?: NodeJS.Platform;
  readonly signal?: AbortSignal;
}): Promise<StagedDirectoryResult | undefined> {
  const platform = options.platform ?? process.platform;
  const signal = options.signal;
  signal?.throwIfAborted();

  if (!existsSync(options.sourceDir)) return undefined;
  const srcStat = await stat(options.sourceDir).catch(() => undefined);
  if (!srcStat?.isDirectory()) return undefined;

  const sha256 = await hashDirectoryContents(options.sourceDir, signal);
  const hashDir = sha256.slice(0, STAGED_HASH_PREFIX_LEN);
  const finalDir = path.join(
    kindStoreDir(options.home, "teamhub-cli"),
    hashDir,
  );

  const marker = await readVerifiedMarker(finalDir);
  if (marker?.kind === "teamhub-cli" && marker.sha256 === sha256) {
    const existing = await stat(finalDir).catch(() => undefined);
    if (existing?.isDirectory()) {
      return { dir: finalDir, sha256, reused: true };
    }
  }

  await mkdir(path.dirname(finalDir), { recursive: true, mode: 0o700 });
  const stagingDir = `${finalDir}.staging-${process.pid}-${randomUUID().slice(0, 8)}`;
  await removeRetrying(stagingDir);
  try {
    await cloneDirectory(options.sourceDir, stagingDir, platform, signal);
    const copiedSha = await hashDirectoryContents(stagingDir, signal);
    if (copiedSha !== sha256) {
      throw new Error("Staged teamhub-cli checksum mismatch");
    }
    await unquarantineIfNeeded(stagingDir, platform, signal, [
      options.sourceDir,
    ]);
    if (existsSync(finalDir)) {
      const existingSha = await hashDirectoryContents(finalDir, signal).catch(
        () => undefined,
      );
      if (existingSha !== sha256) {
        await removeRetrying(finalDir);
      }
    }
    await publishStagedDirectory(stagingDir, finalDir, platform, signal);
    await writeJsonAtomic(markerPathFor(finalDir), {
      schema: 1,
      kind: "teamhub-cli",
      sha256,
      verifiedAt: new Date().toISOString(),
    } satisfies VerifiedRuntimeMarker);
    return { dir: finalDir, sha256, reused: false };
  } catch (error) {
    await removeRetrying(stagingDir).catch(() => undefined);
    throw error;
  }
}

/**
 * Materializes all Shell-owned background runtime assets (`linger-computer-daemon`,
 * `computer-tools`, and `teamhub-cli`) into `<home>/store/runtime/` in parallel.
 */
export async function stageShellRuntimeAssets(options: {
  readonly home: string;
  readonly daemonPath: string;
  readonly computerToolsDir?: string;
  readonly teamhubCliDir?: string;
  readonly platform?: NodeJS.Platform;
  readonly signal?: AbortSignal;
}): Promise<StagedShellRuntime> {
  const platform = options.platform ?? process.platform;
  const signal = options.signal;
  const [daemon, computerTools, teamhubCli] = await Promise.all([
    stageDaemonBinary({
      home: options.home,
      sourcePath: options.daemonPath,
      platform,
      signal,
    }),
    options.computerToolsDir
      ? stageComputerToolsDirectory({
          home: options.home,
          sourceDir: options.computerToolsDir,
          platform,
          signal,
        })
      : Promise.resolve(undefined),
    options.teamhubCliDir
      ? stageTeamhubCliDirectory({
          home: options.home,
          sourceDir: options.teamhubCliDir,
          platform,
          signal,
        })
      : Promise.resolve(undefined),
  ]);
  return {
    stagedRoot: runtimeStoreRoot(options.home),
    daemon,
    ...(computerTools ? { computerTools } : {}),
    ...(teamhubCli ? { teamhubCli } : {}),
  };
}

/**
 * Resolves the bundled runtime asset locations inside an unpacked update bundle
 * (`.app` on macOS, unpacked directory on Windows/Linux) and pre-stages them
 * into `<home>/store/runtime/` before the shell restarts.
 */
export async function prestageRuntimeFromUpdateBundle(options: {
  readonly home: string;
  readonly stagedBundle: string;
  readonly platform?: NodeJS.Platform;
  readonly signal?: AbortSignal;
}): Promise<StagedShellRuntime | undefined> {
  const platform = options.platform ?? process.platform;
  const resourcesDir =
    platform === "darwin"
      ? path.join(options.stagedBundle, "Contents", "Resources")
      : path.join(options.stagedBundle, "resources");
  const daemonName =
    platform === "win32"
      ? "linger-computer-daemon.exe"
      : "linger-computer-daemon";
  const daemonPath = path.join(resourcesDir, "computer", daemonName);
  if (!existsSync(daemonPath)) return undefined;
  const computerToolsDir = path.join(resourcesDir, "cli", "computer-tools");
  const teamhubCliDir = path.join(resourcesDir, "app", "dist", "teamhub-cli");
  return stageShellRuntimeAssets({
    home: options.home,
    daemonPath,
    ...(existsSync(computerToolsDir) ? { computerToolsDir } : {}),
    ...(existsSync(teamhubCliDir) ? { teamhubCliDir } : {}),
    platform,
    signal: options.signal,
  });
}

function normalizeForComparison(
  targetPath: string,
  platform: NodeJS.Platform,
): string {
  let resolved: string;
  try {
    resolved = realpathSync(targetPath);
  } catch {
    resolved = path.resolve(targetPath);
  }
  return platform === "win32" || platform === "darwin"
    ? resolved.toLowerCase()
    : resolved;
}

/**
 * Reports whether `candidatePath` lies inside any of `roots` (for example the
 * packaged `.app` bundle or Windows `<installDir>`).
 */
export function isPathInsideRoots(
  candidatePath: string,
  roots: readonly string[],
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!candidatePath.trim()) return false;
  const candidate = normalizeForComparison(candidatePath, platform);
  for (const rawRoot of roots) {
    if (!rawRoot.trim()) continue;
    const root = normalizeForComparison(rawRoot, platform);
    if (
      candidate === root ||
      candidate.startsWith(`${root}${path.sep}`) ||
      candidate.startsWith(`${root}/`)
    ) {
      return true;
    }
  }
  return false;
}

export interface PruneStagedRuntimesOptions {
  /** Absolute paths currently referenced by live or target processes (never deleted). */
  readonly keepPaths?: readonly string[];
  /** Minimum age before an unreferenced staged directory is deleted (default 24h). */
  readonly minAgeMs?: number;
  readonly nowMs?: number;
  readonly platform?: NodeJS.Platform;
}

export interface PruneStagedRuntimesResult {
  readonly removed: readonly string[];
}

/**
 * Safely prunes unreferenced staged runtime directories under `<home>/store/runtime/`
 * without ever removing a directory currently leased by an active or target process.
 */
export async function pruneStagedRuntimes(
  home: string,
  options: PruneStagedRuntimesOptions = {},
): Promise<PruneStagedRuntimesResult> {
  const platform = options.platform ?? process.platform;
  const nowMs = options.nowMs ?? Date.now();
  const minAgeMs = options.minAgeMs ?? DEFAULT_PRUNE_MIN_AGE_MS;
  const normalizedKeep = (options.keepPaths ?? [])
    .filter((entry) => entry.trim().length > 0)
    .map((entry) => normalizeForComparison(entry, platform));

  const isProtected = (entryDir: string): boolean => {
    const normalizedDir = normalizeForComparison(entryDir, platform);
    return normalizedKeep.some(
      (kept) =>
        kept === normalizedDir ||
        kept.startsWith(`${normalizedDir}${path.sep}`) ||
        kept.startsWith(`${normalizedDir}/`),
    );
  };

  const removed: string[] = [];
  const kinds: readonly StagedRuntimeKind[] = [
    "daemon",
    "computer-tools",
    "teamhub-cli",
  ];
  for (const kind of kinds) {
    const root = kindStoreDir(home, kind);
    if (!existsSync(root)) continue;
    const entries = await readdir(root).catch(() => []);
    for (const name of entries) {
      if (name.endsWith(VERIFIED_MARKER_SUFFIX)) continue;
      const full = path.join(root, name);
      const info = await lstat(full).catch(() => undefined);
      if (!info || info.isSymbolicLink() || !info.isDirectory()) continue;
      if (isProtected(full)) continue;
      if (nowMs - info.mtimeMs < minAgeMs) continue;
      await rm(full, { recursive: true, force: true }).catch(() => undefined);
      await rm(markerPathFor(full), { force: true }).catch(() => undefined);
      removed.push(`${kind}/${name}`);
    }
  }
  return { removed };
}
