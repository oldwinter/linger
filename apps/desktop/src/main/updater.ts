import { execFile, spawn as spawnProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  constants as fsConstants,
  createReadStream,
  createWriteStream,
  type Stats,
} from "node:fs";
import {
  access,
  chmod,
  copyFile,
  cp,
  lstat,
  mkdir,
  open,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";

import type { ComputerDaemonModule } from "./computer-daemon.js";
import { allowLoopbackUpdateFeed, configuredUpdateFeedUrl } from "./config.js";
import { resolveIsolatedExecutableSpawn } from "./isolated-spawn.js";
import { unpackArchive } from "./local-server.js";
import type { Module, ModuleContext } from "./modules.js";
import { updateFetch } from "./update-fetch.js";
import {
  DEFAULT_FEED_URL,
  ManifestError,
  UPDATE_PUBLIC_KEY,
  archivePackageFor,
  compareVersions,
  feedUrls,
  isAllowedUpdateFeedUrl,
  isValidVersion,
  packageFor,
  packageUrl,
  releasePageUrl,
  verifyManifest,
  type UpdatePackage,
} from "./update-manifest.js";

export type UpdateState =
  | { readonly kind: "idle" }
  | { readonly kind: "checking" }
  | { readonly kind: "downloading"; readonly version: string }
  | { readonly kind: "ready"; readonly version: string }
  // Restart was chosen while tasks ran; it happens once they finish.
  | { readonly kind: "waiting"; readonly version: string }
  | { readonly kind: "installing"; readonly version: string }
  // A newer release this installation cannot apply itself; `url` is its
  // release page.
  | {
      readonly kind: "available";
      readonly version: string;
      readonly url: string;
    }
  | { readonly kind: "failed"; readonly error: string };

export type AnnouncedUpdate = Extract<
  UpdateState,
  { kind: "ready" | "available" }
>;

// How this installation takes a newer release.
export type UpdateInstall =
  // macOS: the installed Linger.app, swapped for the release's app archive.
  | { readonly kind: "app-bundle"; readonly appBundle: string }
  // Windows, installed by the setup program: background-extracts the portable
  // archive into a sibling directory when available, falling back to running
  // the setup program silently over the installation.
  | { readonly kind: "windows-setup"; readonly installDir?: string }
  // Linux and the portable Windows folder: the person downloads the release.
  | { readonly kind: "download" };

export interface UpdaterOptions {
  readonly version: string;
  readonly platform: string;
  readonly arch: string;
  // Without one (development) the updater asks no feed.
  readonly install: UpdateInstall | undefined;
  // Downloads and macOS update stages and replaced bundles live here until cleaned up.
  readonly downloadDirectory: string;
  // Directory where Windows apply helper logs are preserved across restarts
  // (e.g. <userData>/logs for DiagnosticsModule).
  readonly logDirectory: string;
  // Stops modules, including the daemon, and relaunches the app from
  // the app bundle, which by then holds the new version and its daemon.
  // On macOS, callers cold-launch the bundle through LaunchServices after this
  // process exits so macOS assigns a fresh TCC context to the new binary.
  readonly restart: () => Promise<void>;
  // Stops modules and quits without relaunching: the setup program, already
  // running, replaces the files and starts the new version.
  readonly quit: () => Promise<void>;
  // Gracefully stops running tasks before an immediate ("Stop Tasks & Update
  // Now") install so active runs do not block applying a staged update.
  readonly stopTasksBeforeUpdate?: () => Promise<void>;
  readonly openExternal: (url: string) => Promise<void>;
  // Tells the person once per version that an update is ready or available.
  readonly announce?: (state: AnnouncedUpdate) => void;
  // Pre-stages update runtime assets (such as localmodelsTool) from an
  // unpacked bundle before announcing the update ready; errors never block ready.
  readonly prepareUpdate?: (
    stagedPath: string,
    signal: AbortSignal,
  ) => Promise<void>;
  // Defaults to updateFetch, not the global fetch.
  readonly fetch?: (url: URL) => Promise<Response>;
  // Unpacks the archive into `directory`: on macOS the staging folder holding
  // the app bundle, on Windows the staged app folder itself.
  readonly extract?: (archive: string, directory: string) => Promise<void>;
  // Verifies the macOS code signature and Team ID / signing authority of a
  // staged app bundle against the running app bundle. Defaults to running
  // `/usr/bin/codesign` on darwin.
  readonly verifyMacAppSignature?: VerifyMacAppSignature;
  // Override for the expected POSIX owner UID; defaults to `process.getuid`.
  readonly currentUid?: () => number | undefined;
  readonly spawn?: SpawnSetup;
  // Bundled Go daemon executable; on Windows, launches the setup installer via
  // `exec-isolated --no-stdio` so the installer never inherits Electron handles.
  readonly daemonExecutable?: string;
  readonly daemonExists?: (file: string) => boolean;
  readonly publicKey?: string;
  readonly checkDelayMs?: number;
  readonly checkIntervalMs?: number;
  readonly retryDelayMs?: number;
  readonly cleanupDelayMs?: number;
  readonly spawnRetryDelayMs?: number;
}

export interface SetupProcess {
  once(event: "spawn", listener: () => void): unknown;
  once(event: "error", listener: (error: Error) => void): unknown;
  unref(): void;
}
export type SpawnSetup = (
  file: string,
  args: readonly string[],
  options: {
    detached: true;
    stdio: "ignore";
    windowsHide?: boolean;
    cwd?: string;
  },
) => SetupProcess;

// installer.nsi: /update shows only its progress page and the questions about
// a locked file, then closes; /relaunch starts Linger after.
export const SETUP_ARGS = ["/update", "/relaunch"] as const;

type StagedUpdate =
  | {
      readonly mode: "app-bundle";
      readonly path: string;
      readonly version: string;
      readonly pkg: UpdatePackage;
    }
  | {
      readonly mode: "windows-archive";
      readonly path: string;
      readonly installDir: string;
      readonly version: string;
      readonly pkg: UpdatePackage;
      readonly helperSha256: string;
    }
  | {
      readonly mode: "windows-setup";
      readonly path: string;
      readonly version: string;
      readonly pkg: UpdatePackage;
    };

const CHECK_DELAY_MS = 60_000;
const CHECK_INTERVAL_MS = 60 * 60_000;
// A dropped connection should not cost a whole check interval.
const RETRY_DELAY_MS = 5 * 60_000;
const CLEANUP_DELAY_MS = 60_000;
const POST_BUSY_CLEANUP_DELAY_MS = 5_000;
const STAGED_PREFIX = ".LingerX-update-";
const OLD_PREFIX = ".LingerX-old-";
const LEGACY_STAGED_PREFIX = ".Linger-update-";
const LEGACY_OLD_PREFIX = ".Linger-old-";
const STAGED_METADATA_FILE = ".lingerx-staged.json";
const WINDOWS_APPLY_COMMAND = "apply-windows-update";
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const MAX_STAGED_METADATA_BYTES = 32 * 1024 * 1024;
const MAX_INFO_PLIST_BYTES = 2 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 1 * 1024 * 1024;
const MAX_SIGNATURE_BYTES = 64 * 1024;
const HASH_CONCURRENCY = 8;
const MAX_SYMLINK_HOPS = 40;
const FORBIDDEN_MANIFEST_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

export class UpdateError extends Error {}

export type VerifyMacAppSignature = (
  stagedApp: string,
  runningApp: string,
) => Promise<void>;

export interface CodesignDetails {
  readonly teamIdentifier: string | undefined;
  readonly authorities: readonly string[];
  readonly identifier: string | undefined;
  readonly adhoc: boolean;
}

export type CodesignRunner = (
  args: readonly string[],
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

interface StagedBundleTreeManifest {
  readonly algorithm: "sha256";
  readonly treeDigest: string;
  readonly entries: Record<string, string>;
}

interface StagedBundleMetadata {
  readonly version: string;
  readonly sha256: string;
  readonly size: number;
  readonly file: string;
  readonly treeManifest: StagedBundleTreeManifest;
}

const WINDOWS_RM_RETRY = { maxRetries: 10, retryDelay: 200 } as const;
const SPAWN_RETRY_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);
const SPAWN_MAX_ATTEMPTS = 10;
const SPAWN_RETRY_DELAY_MS = 200;

const run = promisify(execFile);

const defaultCodesignRunner: CodesignRunner = async (args) => {
  const { stdout, stderr } = await run("/usr/bin/codesign", [...args]);
  return { stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
};

export function parseCodesignDetails(output: string): CodesignDetails {
  let teamIdentifier: string | undefined;
  let identifier: string | undefined;
  let adhoc = false;
  const authorities: string[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("TeamIdentifier=")) {
      const value = line.slice("TeamIdentifier=".length).trim();
      if (value && value !== "not set") teamIdentifier = value;
    } else if (line.startsWith("Authority=")) {
      const value = line.slice("Authority=".length).trim();
      if (value) authorities.push(value);
    } else if (line.startsWith("Identifier=")) {
      const value = line.slice("Identifier=".length).trim();
      if (value) identifier = value;
    } else if (line === "Signature=adhoc") {
      adhoc = true;
    }
  }
  return { teamIdentifier, authorities, identifier, adhoc };
}

export async function verifyMacAppBundleSignature(
  stagedApp: string,
  runningApp: string,
  runCodesign: CodesignRunner = defaultCodesignRunner,
): Promise<void> {
  try {
    await runCodesign(["--verify", "--deep", "--strict", "--", stagedApp]);
  } catch {
    throw new UpdateError("Staged app bundle failed codesign verification");
  }
  let runningInfo: CodesignDetails | undefined;
  try {
    const out = await runCodesign(["-dvv", "--", runningApp]);
    runningInfo = parseCodesignDetails(`${out.stdout}\n${out.stderr}`);
  } catch {
    // Unsigned local development bundles have no signing identity to compare.
    runningInfo = undefined;
  }
  if (
    !runningInfo ||
    (!runningInfo.teamIdentifier && runningInfo.authorities.length === 0)
  ) {
    return;
  }
  let stagedInfo: CodesignDetails;
  try {
    const out = await runCodesign(["-dvv", "--", stagedApp]);
    stagedInfo = parseCodesignDetails(`${out.stdout}\n${out.stderr}`);
  } catch {
    throw new UpdateError(
      "Staged app bundle signature details could not be read",
    );
  }
  if (
    runningInfo.teamIdentifier &&
    stagedInfo.teamIdentifier !== runningInfo.teamIdentifier
  ) {
    throw new UpdateError(
      "Staged app bundle Team ID does not match the running app",
    );
  }
  if (!runningInfo.adhoc && stagedInfo.adhoc) {
    throw new UpdateError(
      "Staged app bundle cannot downgrade to an ad-hoc signature",
    );
  }
  if (
    runningInfo.authorities.length > 0 &&
    (stagedInfo.authorities.length !== runningInfo.authorities.length ||
      runningInfo.authorities.some(
        (authority, index) => stagedInfo.authorities[index] !== authority,
      ))
  ) {
    throw new UpdateError(
      "Staged app bundle signing authority does not match the running app",
    );
  }
  if (
    runningInfo.identifier &&
    stagedInfo.identifier !== runningInfo.identifier
  ) {
    throw new UpdateError(
      "Staged app bundle identifier does not match the running app",
    );
  }
}

function readOnlyNoFollowFlags(): number {
  const noFollow =
    process.platform === "win32" ? 0 : (fsConstants.O_NOFOLLOW ?? 0);
  return fsConstants.O_RDONLY | noFollow;
}

function verifyPosixOwnerAndMode(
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

function decodeXmlEntities(value: string): string {
  return value
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'");
}

async function readBundleExecutableName(
  infoPlistPath: string,
  expectedUid: number | undefined,
): Promise<string> {
  const plistInfo = await lstat(infoPlistPath).catch(() => undefined);
  if (!plistInfo || plistInfo.isSymbolicLink() || !plistInfo.isFile()) {
    throw new UpdateError("Update package has no Contents/Info.plist");
  }
  if (plistInfo.size <= 0 || plistInfo.size > MAX_INFO_PLIST_BYTES) {
    throw new UpdateError(
      "Update package Contents/Info.plist has invalid size",
    );
  }
  if (
    process.platform !== "win32" &&
    expectedUid !== undefined &&
    plistInfo.uid !== expectedUid
  ) {
    throw new UpdateError(
      "Update package Contents/Info.plist is not owned by the current user",
    );
  }
  const handle = await open(infoPlistPath, readOnlyNoFollowFlags());
  let bytes: Buffer;
  try {
    const fdInfo = await handle.stat();
    if (
      !fdInfo.isFile() ||
      fdInfo.size <= 0 ||
      fdInfo.size > MAX_INFO_PLIST_BYTES
    ) {
      throw new UpdateError("Update package Contents/Info.plist is invalid");
    }
    if (process.platform !== "win32") {
      if (expectedUid !== undefined && fdInfo.uid !== expectedUid) {
        throw new UpdateError(
          "Update package Contents/Info.plist is not owned by the current user",
        );
      }
      if ((fdInfo.mode & 0o6000) !== 0) {
        throw new UpdateError(
          "Update package Contents/Info.plist has unsafe permissions",
        );
      }
    }
    bytes = await handle.readFile();
  } finally {
    await handle.close();
  }

  let executableName: string | undefined;
  if (bytes.subarray(0, 6).toString("ascii") === "bplist") {
    if (process.platform === "darwin") {
      try {
        const { stdout } = await run("/usr/bin/plutil", [
          "-extract",
          "CFBundleExecutable",
          "raw",
          "-o",
          "-",
          "--",
          infoPlistPath,
        ]);
        executableName = String(stdout ?? "").replace(/\r?\n$/, "");
      } catch {
        executableName = undefined;
      }
    }
  } else {
    const text = bytes.toString("utf8");
    const match =
      /<key>\s*CFBundleExecutable\s*<\/key>\s*<string>([^<]+)<\/string>/.exec(
        text,
      );
    if (match?.[1]) {
      executableName = decodeXmlEntities(match[1]);
    }
  }

  if (
    !executableName ||
    executableName === "." ||
    executableName === ".." ||
    executableName.includes("/") ||
    executableName.includes("\\") ||
    executableName.includes("\0")
  ) {
    throw new UpdateError(
      "Update package Info.plist has no valid CFBundleExecutable",
    );
  }
  return executableName;
}

async function verifyMacAppStructure(
  appDir: string,
  expectedUid: number | undefined,
): Promise<void> {
  const contentsDir = path.join(appDir, "Contents");
  const contentsInfo = await lstat(contentsDir).catch(() => undefined);
  if (
    !contentsInfo ||
    contentsInfo.isSymbolicLink() ||
    !contentsInfo.isDirectory()
  ) {
    throw new UpdateError("Update package has no Contents directory");
  }
  const infoPlistPath = path.join(contentsDir, "Info.plist");
  const executableName = await readBundleExecutableName(
    infoPlistPath,
    expectedUid,
  );
  const macosDir = path.join(contentsDir, "MacOS");
  const macosInfo = await lstat(macosDir).catch(() => undefined);
  if (!macosInfo || macosInfo.isSymbolicLink() || !macosInfo.isDirectory()) {
    throw new UpdateError("Update package has no Contents/MacOS directory");
  }
  const executablePath = path.join(macosDir, executableName);
  const execInfo = await lstat(executablePath).catch(() => undefined);
  if (!execInfo || execInfo.isSymbolicLink() || !execInfo.isFile()) {
    throw new UpdateError("Update package has no main executable");
  }
  if (execInfo.size <= 0) {
    throw new UpdateError("Update package main executable is empty");
  }
  if (
    process.platform !== "win32" &&
    expectedUid !== undefined &&
    execInfo.uid !== expectedUid
  ) {
    throw new UpdateError(
      "Update package main executable is not owned by the current user",
    );
  }
  await access(executablePath, fsConstants.R_OK).catch(() => {
    throw new UpdateError("Update package main executable is not readable");
  });
  if (process.platform !== "win32" && (execInfo.mode & 0o111) === 0) {
    throw new UpdateError("Update package main executable is not executable");
  }
}

async function sha256RegularFileNoFollow(
  filePath: string,
  expectedUid: number | undefined,
): Promise<{ readonly sha256: string; readonly size: number }> {
  const handle = await open(filePath, readOnlyNoFollowFlags());
  try {
    const fdInfo = await handle.stat();
    if (!fdInfo.isFile()) {
      throw new UpdateError("Staged app bundle entry is not a regular file");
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
): Promise<void> {
  let currentReal = await realpath(dir);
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
    const nextInfo = await lstat(nextPath).catch(() => undefined);
    if (nextInfo?.isSymbolicLink()) {
      hops += 1;
      if (hops > MAX_SYMLINK_HOPS) {
        throw new UpdateError("Staged app bundle contains a symlink loop");
      }
      const nextTarget = await readlink(nextPath);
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

async function computeBundleTreeManifest(
  appDir: string,
  expectedUid: number | undefined,
): Promise<StagedBundleTreeManifest> {
  const appRoot = path.resolve(appDir);
  const realAppRoot = await realpath(appRoot);
  const entries = Object.create(null) as Record<string, string>;
  const regularFiles: {
    readonly relPosix: string;
    readonly fullPath: string;
  }[] = [];

  const isInside = (candidate: string, root: string): boolean =>
    candidate === root || candidate.startsWith(`${root}${path.sep}`);

  const walk = async (dir: string, relPrefix: string): Promise<void> => {
    const names = (await readdir(dir)).sort();
    for (const name of names) {
      const fullPath = path.join(dir, name);
      const relPosix = relPrefix ? `${relPrefix}/${name}` : name;
      const info = await lstat(fullPath);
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
        const rawTarget = await readlink(fullPath);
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
          const resolvedReal = await realpath(fullPath);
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
          );
        }
        entries[relPosix] = `symlink:${rawTarget}`;
      } else if (info.isDirectory()) {
        entries[relPosix] = "dir";
        await walk(fullPath, relPosix);
      } else if (info.isFile()) {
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

function manifestsMatch(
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

async function writeStagedBundleMetadataAtomically(
  stagedDir: string,
  metadata: StagedBundleMetadata,
): Promise<void> {
  const target = path.join(stagedDir, STAGED_METADATA_FILE);
  const tmp = path.join(
    stagedDir,
    `${STAGED_METADATA_FILE}.${randomUUID()}.tmp`,
  );
  try {
    await writeFile(tmp, JSON.stringify(metadata), { mode: 0o600 });
    if (process.platform !== "win32") {
      await chmod(tmp, 0o600);
    }
    await rename(tmp, target);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function readStagedBundleMetadata(
  stagedDir: string,
  expectedUid: number | undefined,
): Promise<StagedBundleMetadata> {
  const file = path.join(stagedDir, STAGED_METADATA_FILE);
  const info = await lstat(file).catch(() => undefined);
  if (!info || info.isSymbolicLink() || !info.isFile()) {
    throw new UpdateError("Staged update metadata is missing or invalid");
  }
  verifyPosixOwnerAndMode(info, expectedUid, 0o077, "Staged update metadata");
  if (info.size <= 0 || info.size > MAX_STAGED_METADATA_BYTES) {
    throw new UpdateError("Staged update metadata has invalid size");
  }
  const handle = await open(file, readOnlyNoFollowFlags());
  let text: string;
  try {
    const fdInfo = await handle.stat();
    if (
      !fdInfo.isFile() ||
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

async function readBoundedResponseBytes(
  response: Response,
  maxBytes: number,
  label: string,
  signal?: AbortSignal,
): Promise<Buffer> {
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new UpdateError(`${label} exceeds maximum allowed size`);
  }
  if (!response.body) {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.byteLength > maxBytes) {
      throw new UpdateError(`${label} exceeds maximum allowed size`);
    }
    return buffer;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new UpdateError(`${label} exceeds maximum allowed size`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function normalizeTarRelativeSegments(normalizedPath: string): string[] {
  const rawSegments = normalizedPath.split("/");
  const segments: string[] = [];
  for (const segment of rawSegments) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      throw new UpdateError("Update archive contains an unsafe entry path");
    }
    segments.push(segment);
  }
  return segments;
}

/**
 * Inspects `tar -tvzf` verbose output before extraction and rejects archive
 * entries that use absolute paths, `..` traversal segments, SUID/SGID bits,
 * ambiguous link delimiters, entries traversing through declared symlinks, or
 * direct/chained symlink or hardlink targets escaping `destinationDir`.
 */
export function validateTarListing(
  listing: string,
  destinationDir: string,
): void {
  const resolvedDest = path.resolve(destinationDir);
  const isInside = (candidate: string): boolean => {
    const rel = path.relative(resolvedDest, candidate);
    return (
      rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
    );
  };
  // Match both BSD tar (`mode links user group size Mon DD HH:MM|YYYY path`)
  // and GNU tar (`mode user/group size YYYY-MM-DD HH:MM[:SS] path`).
  const bsdTarRe =
    /^[bcdlhps-][rwxstST-]{9}[.+@]?\s+\d+\s+\S+\s+\S+\s+\d+\s+\S+\s+\d+\s+\S+\s+(.+)$/;
  const gnuTarRe =
    /^[bcdlhps-][rwxstST-]{9}[.+@]?\s+\S+\/\S+\s+\d+\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?\s+(.+)$/;
  const declaredSymlinks = new Map<string, string>();
  const assertNoSymlinkAncestor = (segments: readonly string[]): void => {
    let prefix = "";
    for (let i = 0; i < segments.length - 1; i++) {
      prefix = prefix ? `${prefix}/${segments[i]}` : segments[i]!;
      if (declaredSymlinks.has(prefix)) {
        throw new UpdateError(
          "Update archive entry traverses through a symlink",
        );
      }
    }
  };
  for (const rawLine of listing.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line) continue;
    const typeChar = line[0];
    if (
      typeChar !== "-" &&
      typeChar !== "d" &&
      typeChar !== "l" &&
      typeChar !== "h"
    ) {
      throw new UpdateError(
        `Update archive contains an unsupported entry type (${typeChar})`,
      );
    }
    const modeBits = line.slice(1, 10);
    if (/[sS]/.test(modeBits)) {
      throw new UpdateError(
        "Update archive contains an entry with SUID/SGID permissions",
      );
    }
    const match = bsdTarRe.exec(line) ?? gnuTarRe.exec(line);
    if (!match?.[1]) {
      throw new UpdateError("Update archive contains an unreadable entry");
    }
    const rest = match[1];
    let entryPath = rest;
    let linkTarget: string | undefined;
    if (typeChar === "l") {
      const arrow = rest.indexOf(" -> ");
      if (arrow < 0 || arrow !== rest.lastIndexOf(" -> ")) {
        throw new UpdateError(
          "Update archive contains an invalid symlink entry",
        );
      }
      entryPath = rest.slice(0, arrow);
      linkTarget = rest.slice(arrow + 4);
    } else if (typeChar === "h") {
      const marker = rest.indexOf(" link to ");
      if (marker < 0 || marker !== rest.lastIndexOf(" link to ")) {
        throw new UpdateError(
          "Update archive contains an invalid hardlink entry",
        );
      }
      entryPath = rest.slice(0, marker);
      linkTarget = rest.slice(marker + 9);
    }
    const normalizedPath = entryPath.replace(/\\/g, "/");
    if (
      !normalizedPath ||
      hasControlChar(normalizedPath) ||
      normalizedPath.startsWith("/") ||
      /^[A-Za-z]:/.test(normalizedPath) ||
      normalizedPath.split("/").includes("..")
    ) {
      throw new UpdateError("Update archive contains an unsafe entry path");
    }
    const entrySegments = normalizeTarRelativeSegments(normalizedPath);
    assertNoSymlinkAncestor(entrySegments);
    const entryTarget = path.resolve(resolvedDest, normalizedPath);
    if (!isInside(entryTarget)) {
      throw new UpdateError("Update archive entry escapes staging directory");
    }
    if (linkTarget !== undefined) {
      const normalizedLink = linkTarget.replace(/\\/g, "/");
      if (
        !normalizedLink ||
        hasControlChar(normalizedLink) ||
        normalizedLink.startsWith("/") ||
        /^[A-Za-z]:/.test(normalizedLink)
      ) {
        throw new UpdateError("Update archive contains an unsafe link target");
      }
      if (typeChar === "h") {
        const hardlinkSegments = normalizeTarRelativeSegments(normalizedLink);
        assertNoSymlinkAncestor(hardlinkSegments);
      }
      const resolvedLink =
        typeChar === "l"
          ? path.resolve(path.dirname(entryTarget), normalizedLink)
          : path.resolve(resolvedDest, normalizedLink);
      if (!isInside(resolvedLink)) {
        throw new UpdateError("Update archive link escapes staging directory");
      }
      if (typeChar === "l" && entrySegments.length > 0) {
        declaredSymlinks.set(entrySegments.join("/"), normalizedLink);
      }
    }
  }

  // Pass 2: virtually resolve every declared symlink against the complete map
  // of declared symlinks so multi-hop symlink chains (including forward
  // references) cannot resolve outside `destinationDir`.
  for (const [linkKey, initialTarget] of declaredSymlinks) {
    const stack = linkKey.split("/").slice(0, -1);
    const remaining = initialTarget.split("/");
    let hops = 0;
    while (remaining.length > 0) {
      const segment = remaining.shift()!;
      if (!segment || segment === ".") continue;
      if (segment === "..") {
        if (stack.length === 0) {
          throw new UpdateError(
            "Update archive link escapes staging directory",
          );
        }
        stack.pop();
        continue;
      }
      stack.push(segment);
      const currentKey = stack.join("/");
      const chainedTarget = declaredSymlinks.get(currentKey);
      if (chainedTarget !== undefined) {
        hops += 1;
        if (hops > MAX_SYMLINK_HOPS) {
          throw new UpdateError("Update archive contains a symlink loop");
        }
        stack.pop();
        remaining.unshift(...chainedTarget.split("/"));
      }
    }
  }
}

// /usr/bin/tar keeps the symlinks and code signatures inside the bundle.
const untar = async (archive: string, directory: string): Promise<void> => {
  const resolvedArchive = path.resolve(archive);
  const resolvedDirectory = path.resolve(directory);
  const archiveInfo = await lstat(resolvedArchive).catch(() => undefined);
  if (!archiveInfo || archiveInfo.isSymbolicLink() || !archiveInfo.isFile()) {
    throw new UpdateError("Update archive is missing or not a regular file");
  }
  const { stdout } = await run("/usr/bin/tar", ["-tvzf", resolvedArchive], {
    maxBuffer: 32 * 1024 * 1024,
  });
  validateTarListing(String(stdout ?? ""), resolvedDirectory);
  await run("/usr/bin/tar", [
    "--no-same-owner",
    "--no-same-permissions",
    "-xzf",
    resolvedArchive,
    "-C",
    resolvedDirectory,
  ]);
};

// The portable zip holds one top-level Linger folder; unpackArchive strips
// it and falls back to the built-in extractor where tar.exe cannot read it.
const unpackWindowsApp = (
  archive: string,
  directory: string,
  platform: string,
): Promise<void> =>
  unpackArchive(archive, directory, new AbortController().signal, {
    platform: platform as NodeJS.Platform,
  });

const verifyStagedWindowsApp = async (
  appDir: string,
): Promise<{ readonly helperSha256: string }> => {
  const resourcesDir = path.join(appDir, "resources");
  const computerDir = path.join(resourcesDir, "computer");
  const exePath = path.join(appDir, "LingerX.exe");
  const helperPath = path.join(computerDir, "linger-computer-daemon.exe");
  const [appStat, resStat, compStat, exeStat, helperStat] = await Promise.all([
    lstat(appDir).catch(() => undefined),
    lstat(resourcesDir).catch(() => undefined),
    lstat(computerDir).catch(() => undefined),
    lstat(exePath).catch(() => undefined),
    lstat(helperPath).catch(() => undefined),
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
  const hashed = await sha256RegularFileNoFollow(helperPath, undefined);
  return { helperSha256: hashed.sha256 };
};

function isExdev(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "EXDEV";
}

function isPermissionDenied(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EACCES" || code === "EPERM";
}
// Self-update without Squirrel: a signed manifest in the newest GitHub
// Release (or a feed with the same layout), a sha256-checked package from
// that same release, and an install that waits for running tasks. Sign-in and
// the computer identity live outside the installed app, so they carry over.
export class UpdaterModule implements Module {
  readonly name = "Updater";
  readonly dependsOn = ["Config", "ComputerDaemon"];
  readonly #options: UpdaterOptions;
  #ctx: ModuleContext | undefined;
  #state: UpdateState = { kind: "idle" };
  // The unpacked app bundle (macOS), unpacked portable folder (Windows
  // archive), or downloaded setup program (Windows fallback).
  #staged: StagedUpdate | undefined;
  #timer: NodeJS.Timeout | undefined;
  #cleanupTimer: NodeJS.Timeout | undefined;
  #cleanupOnce: Promise<void> | undefined;
  #cleanupRunning = false;
  #checking: Promise<void> | undefined;
  #checkAbort: AbortController | undefined;
  #prepareAbort: AbortController | undefined;
  #generation = 0;
  #stopped = false;
  #consecutiveCheckFailures = 0;
  #lastCheckFailure: string | undefined;
  #suppressedCheckFailures = 0;
  #allowPreserveStaged = true;
  #preservedStaged = false;
  readonly #activePaths = new Set<string>();
  readonly #announced = new Set<string>();
  readonly #unsubscribe: (() => void)[] = [];
  #waitOff: (() => void) | undefined;

  constructor(options: UpdaterOptions) {
    this.#options = options;
  }

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
    this.#stopped = false;
    if (this.#state.kind === "checking" || this.#state.kind === "downloading") {
      this.#state = { kind: "idle" };
    }
    this.#checkAbort?.abort();
    this.#checkAbort = new AbortController();
    const generation = ++this.#generation;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    clearTimeout(this.#cleanupTimer);
    this.#cleanupTimer = undefined;
    this.#allowPreserveStaged = true;
    this.#preservedStaged = false;
    if (!this.#cleanupRunning) this.#cleanupOnce = undefined;
    for (const off of this.#unsubscribe.splice(0)) off();
    if (!this.#options.install) return;
    const fallbackDelay = Math.max(
      0,
      this.#options.cleanupDelayMs ?? CLEANUP_DELAY_MS,
    );
    this.#scheduleCleanup(generation, fallbackDelay);
    this.#unsubscribe.push(
      ctx.bus.on("local-server.busy", (busy) => {
        if (this.#generation !== generation || this.#cleanupOnce) return;
        if (busy) {
          clearTimeout(this.#cleanupTimer);
          this.#cleanupTimer = undefined;
          return;
        }
        this.#scheduleCleanup(
          generation,
          Math.min(POST_BUSY_CLEANUP_DELAY_MS, fallbackDelay),
        );
      }),
    );
    const schedule = (delay: number): void => {
      if (this.#generation !== generation) return;
      this.#timer = setTimeout(() => {
        if (this.#generation !== generation) return;
        void this.check().finally(() => {
          if (this.#generation !== generation) return;
          schedule(
            this.#state.kind === "failed"
              ? this.#nextRetryDelayMs()
              : (this.#options.checkIntervalMs ?? CHECK_INTERVAL_MS),
          );
        });
      }, delay);
      this.#timer.unref?.();
    };
    schedule(this.#options.checkDelayMs ?? CHECK_DELAY_MS);
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#generation += 1;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    clearTimeout(this.#cleanupTimer);
    this.#cleanupTimer = undefined;
    this.#checkAbort?.abort();
    this.#checkAbort = undefined;
    this.#prepareAbort?.abort();
    this.#prepareAbort = undefined;
    this.#checking = undefined;
    this.#clearWaitListener();
    for (const off of this.#unsubscribe.splice(0)) off();
  }

  #clearWaitListener(): void {
    const off = this.#waitOff;
    if (!off) return;
    this.#waitOff = undefined;
    off();
    const index = this.#unsubscribe.indexOf(off);
    if (index >= 0) this.#unsubscribe.splice(index, 1);
  }

  // Cancels a deferred "waiting for tasks" update and returns to "ready" so
  // the user can choose to update later or force-install immediately.
  cancelWait(): void {
    if (this.#stopped || this.#state.kind !== "waiting") return;
    this.#clearWaitListener();
    this.#setState({ kind: "ready", version: this.#state.version });
  }

  state(): UpdateState {
    return this.#state;
  }

  // Fetches and verifies the manifest, then downloads a newer package. Only
  // one check runs at a time; a downloaded update is not checked again.
  check(): Promise<void> {
    if (!this.#options.install || this.#stopped) return Promise.resolve();
    const state = this.#state;
    const settled =
      state.kind === "idle" ||
      state.kind === "failed" ||
      state.kind === "available";
    if (!settled) return this.#checking ?? Promise.resolve();
    const pending = this.#check().finally(() => {
      if (this.#checking === pending) this.#checking = undefined;
    });
    this.#checking = pending;
    return pending;
  }

  // Opens the Shell download page for `minShellVersion` when the V2
  // BundleUpdater reports a newer Shell is required and the Shell updater
  // does not yet have an actionable installer available/staged.
  async openDownloadPage(minShellVersion: string): Promise<void> {
    if (!isValidVersion(minShellVersion)) {
      throw new UpdateError("Invalid minimum shell version");
    }
    const feed =
      configuredUpdateFeedUrl(this.#ctx?.config.get() ?? {}) ??
      DEFAULT_FEED_URL;
    const pageUrl = new URL(releasePageUrl(feed, minShellVersion));
    if (
      !isAllowedUpdateFeedUrl(pageUrl, {
        allowLoopback: allowLoopbackUpdateFeed(),
      })
    ) {
      throw new UpdateError("The update feed must use https");
    }
    await this.#options.openExternal(pageUrl.toString());
  }

  // "Restart to Update" or "Download". With tasks running, the restart
  // waits for them unless `options.force` is set, in which case running tasks
  // are stopped first and the update installs immediately.
  async install(options?: { readonly force?: boolean }): Promise<void> {
    if (this.#stopped || !this.#ctx) return;
    const state = this.#state;
    if (state.kind === "available") {
      await this.#options.openExternal(state.url);
      return;
    }
    if (state.kind !== "ready" && state.kind !== "waiting") return;
    const force = options?.force === true;
    const runtime = this.#ctx.get<ComputerDaemonModule>("ComputerDaemon");
    if (runtime.running() > 0 && !force) {
      if (state.kind === "waiting") return;
      this.#setState({ kind: "waiting", version: state.version });
      const off = this.#ctx.bus.on("runtime.activity", (running) => {
        if (running !== 0) return;
        this.#clearWaitListener();
        void this.install();
      });
      this.#waitOff = off;
      this.#unsubscribe.push(off);
      return;
    }
    this.#clearWaitListener();
    this.#setState({ kind: "installing", version: state.version });
    this.#ctx.log.info("update.installing", {
      version: state.version,
      ...(force ? { forced: true } : {}),
    });
    if (force && runtime.running() > 0 && this.#options.stopTasksBeforeUpdate) {
      this.#ctx.log.info("update.stopping_tasks_for_force_install", {
        version: state.version,
        running: runtime.running(),
      });
      await this.#options.stopTasksBeforeUpdate().catch((error) => {
        this.#ctx?.log.warn("update.stop_tasks_before_update_failed", {
          error: String(error),
        });
      });
      if (this.#stopped) return;
    }
    try {
      if (this.#staged?.mode === "windows-archive") {
        await this.#runWindowsArchiveApply();
        await this.#options.quit();
      } else if (this.#options.install?.kind === "windows-setup") {
        await this.#runSetup();
        await this.#options.quit();
      } else {
        await this.#swap();
        await this.#options.restart();
      }
    } catch (error) {
      this.#fail("update.install_failed", error);
    }
  }

  async #check(): Promise<void> {
    const generation = this.#generation;
    const signal = this.#checkAbort?.signal;
    const ctx = this.#ctx!;
    const install = this.#options.install!;
    const feed = ctx.config.get().updateFeedUrl ?? DEFAULT_FEED_URL;
    this.#setState({ kind: "checking" });
    try {
      const feedUrl = new URL(feed);
      if (!isAllowedUpdateFeedUrl(feedUrl))
        throw new UpdateError("The update feed must use https");
      const urls = feedUrls(feed);
      const [bytes, signature] = await Promise.all([
        this.#get(urls.manifest, MAX_MANIFEST_BYTES, signal),
        this.#get(urls.signature, MAX_SIGNATURE_BYTES, signal),
      ]);
      if (this.#generation !== generation || signal?.aborted) return;
      // The newest release was published without a manifest: nothing to
      // offer until one is.
      if (!bytes || !signature) {
        this.#clearCheckFailures();
        ctx.log.info("update.no_manifest", { feed });
        this.#setState({ kind: "idle" });
        return;
      }
      const manifest = verifyManifest(
        bytes,
        signature.toString("utf8"),
        this.#options.publicKey ?? UPDATE_PUBLIC_KEY,
      );
      const pkg = packageFor(
        manifest,
        this.#options.platform,
        this.#options.arch,
      );
      const archivePkg =
        install.kind === "windows-setup" && install.installDir
          ? archivePackageFor(
              manifest,
              this.#options.platform,
              this.#options.arch,
            )
          : undefined;
      const selectedPkg = archivePkg ?? pkg;
      if (
        compareVersions(manifest.version, this.#options.version) <= 0 ||
        !selectedPkg
      ) {
        this.#allowPreserveStaged = false;
        this.#clearCheckFailures();
        this.#setState({ kind: "idle" });
        if (this.#preservedStaged) {
          this.#preservedStaged = false;
          void this.#cleanupWithOptions({ preserveVerifiedNewer: false });
        }
        return;
      }
      const version = manifest.version;
      if (install.kind === "download") {
        this.#clearCheckFailures();
        ctx.log.info("update.available", { version });
        this.#announce({
          kind: "available",
          version,
          url: releasePageUrl(feed, version),
        });
        return;
      }
      if (this.#generation !== generation) return;
      if (install.kind === "app-bundle") {
        await access(path.dirname(install.appBundle), fsConstants.W_OK);
        if (this.#generation !== generation) return;
      }
      const checkActiveUntrackers: (() => void)[] = [];
      const trackCheckPath = (target: string): void => {
        checkActiveUntrackers.push(this.#trackActivePath(target));
      };
      let staged: StagedUpdate | undefined;
      try {
        if (install.kind === "app-bundle") {
          const reusedPath = await this.#findReusableStagedAppBundle(
            install.appBundle,
            version,
            selectedPkg,
          );
          if (this.#generation !== generation) return;
          if (reusedPath) {
            trackCheckPath(path.dirname(reusedPath));
            await this.#cleanupWithOptions({ preserveVerifiedNewer: false });
            if (this.#generation !== generation) return;
            ctx.log.info("update.reused_staged", { version });
            staged = {
              mode: "app-bundle",
              path: reusedPath,
              version,
              pkg: selectedPkg,
            };
          }
        }
        if (!staged) {
          this.#setState({ kind: "downloading", version });
          await this.#cleanupWithOptions({ preserveVerifiedNewer: false });
          if (this.#generation !== generation) return;
          const file = path.join(
            this.#options.downloadDirectory,
            selectedPkg.file,
          );
          trackCheckPath(file);
          await this.#download(
            packageUrl(feed, version, selectedPkg.file),
            file,
            selectedPkg,
            signal,
          );
          if (this.#generation !== generation || signal?.aborted) {
            await rm(file, this.#rmOptions()).catch(() => undefined);
            return;
          }
          if (install.kind === "app-bundle") {
            let stagedPath: string;
            try {
              stagedPath = await this.#extract(
                file,
                version,
                selectedPkg,
                trackCheckPath,
              );
            } finally {
              await rm(file, { force: true });
            }
            staged = {
              mode: "app-bundle",
              path: stagedPath,
              version,
              pkg: selectedPkg,
            };
          } else if (archivePkg && install.installDir) {
            let extractedWin: {
              readonly path: string;
              readonly helperSha256: string;
            };
            try {
              extractedWin = await this.#extractWindowsArchive(
                file,
                version,
                install.installDir,
                trackCheckPath,
              );
            } finally {
              await rm(file, this.#rmOptions()).catch((error) => {
                ctx.log.warn("update.cleanup_failed", { error: String(error) });
              });
            }
            staged = {
              mode: "windows-archive",
              path: extractedWin.path,
              installDir: install.installDir,
              version,
              pkg: selectedPkg,
              helperSha256: extractedWin.helperSha256,
            };
          } else {
            staged = {
              mode: "windows-setup",
              path: file,
              version,
              pkg: selectedPkg,
            };
          }
        }
        if (this.#generation !== generation) return;
        this.#staged = staged;
      } finally {
        for (const untrack of checkActiveUntrackers) untrack();
      }
      if (
        (staged.mode === "app-bundle" || staged.mode === "windows-archive") &&
        this.#options.prepareUpdate &&
        this.#staged
      ) {
        this.#prepareAbort?.abort();
        const prepareAbort = new AbortController();
        this.#prepareAbort = prepareAbort;
        try {
          await this.#options.prepareUpdate(
            this.#staged.path,
            prepareAbort.signal,
          );
        } catch (error) {
          if (!prepareAbort.signal.aborted)
            ctx.log.warn("update.prepare_failed", {
              version,
              error: String(error),
            });
        } finally {
          if (this.#prepareAbort === prepareAbort)
            this.#prepareAbort = undefined;
        }
        if (this.#generation !== generation || prepareAbort.signal.aborted)
          return;
      }
      this.#clearCheckFailures();
      ctx.log.info("update.ready", { version });
      this.#announce({ kind: "ready", version });
    } catch (error) {
      if (this.#generation !== generation || signal?.aborted) {
        if (
          this.#generation === generation &&
          (this.#state.kind === "checking" ||
            this.#state.kind === "downloading")
        ) {
          this.#setState({ kind: "idle" });
        }
        return;
      }
      this.#failCheck(error);
    }
  }

  // Follows redirects: GitHub sends release files from another host. The
  // signature and the checksums, not the host, decide what is trusted.
  // Undefined when the file does not exist.
  async #get(
    url: URL,
    maxBytes: number,
    signal?: AbortSignal,
  ): Promise<Buffer | undefined> {
    const response = this.#options.fetch
      ? await this.#options.fetch(url)
      : await updateFetch(url, signal ? { signal } : undefined);
    if (response.status === 404) {
      await response.body?.cancel().catch(() => undefined);
      return undefined;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new UpdateError(`${url.pathname} returned ${response.status}`);
    }
    return readBoundedResponseBytes(response, maxBytes, url.pathname, signal);
  }

  async #ensureSafeDownloadDirectory(): Promise<void> {
    const dir = this.#options.downloadDirectory;
    const existing = await lstat(dir).catch(() => undefined);
    if (existing) {
      if (existing.isSymbolicLink() || !existing.isDirectory()) {
        throw new UpdateError(
          "Update download directory is not a regular directory",
        );
      }
      if (process.platform !== "win32") {
        const uid = this.#expectedUid();
        if (uid !== undefined && existing.uid !== uid) {
          throw new UpdateError(
            "Update download directory is not owned by the current user",
          );
        }
        if ((existing.mode & 0o077) !== 0) {
          await chmod(dir, 0o700);
        }
      }
      return;
    }
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const created = await lstat(dir);
    if (created.isSymbolicLink() || !created.isDirectory()) {
      throw new UpdateError(
        "Update download directory is not a regular directory",
      );
    }
    if (process.platform !== "win32") {
      await chmod(dir, 0o700);
    }
  }

  // Streams to an exclusive temporary file while hashing, then atomically
  // renames into place; a mismatch deletes the partial file without ever
  // following a symlink at `file`.
  async #download(
    url: URL,
    file: string,
    pkg: UpdatePackage,
    signal?: AbortSignal,
  ): Promise<void> {
    const response = this.#options.fetch
      ? await this.#options.fetch(url)
      : await updateFetch(url, signal ? { signal } : undefined);
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => undefined);
      throw new UpdateError(`${url.pathname} returned ${response.status}`);
    }
    try {
      await this.#ensureSafeDownloadDirectory();
    } catch (error) {
      await response.body.cancel().catch(() => undefined);
      throw error;
    }
    const partFile = `${file}.${randomUUID()}.part`;
    const untrackPart = this.#trackActivePath(partFile);
    let sink: ReturnType<typeof createWriteStream> | undefined;
    try {
      sink = createWriteStream(partFile, { flags: "wx", mode: 0o600 });
      await this.#verify(
        Readable.fromWeb(response.body as never),
        pkg,
        sink,
        signal,
      );
      await rename(partFile, file);
    } catch (error) {
      // A body that fails early can do so before the file has even opened;
      // removed before it closes, the file would be created again behind
      // the removal and left half-written.
      if (sink) {
        if (!sink.destroyed) sink.destroy();
        if (!sink.closed) await once(sink, "close").catch(() => {});
      } else {
        await response.body.cancel().catch(() => undefined);
      }
      await rm(partFile, this.#rmOptions()).catch(() => undefined);
      throw error;
    } finally {
      untrackPart();
    }
  }

  async #verify(
    source: Readable,
    pkg: UpdatePackage,
    sink?: NodeJS.WritableStream,
    signal?: AbortSignal,
  ): Promise<void> {
    const hash = createHash("sha256");
    let received = 0;
    async function* meter(chunks: AsyncIterable<Buffer>) {
      for await (const chunk of chunks) {
        signal?.throwIfAborted();
        received += chunk.length;
        if (received > pkg.size)
          throw new UpdateError("Update package is larger than announced");
        hash.update(chunk);
        yield chunk;
      }
    }
    if (sink) await pipeline(source, meter, sink, signal ? { signal } : {});
    else for await (const _chunk of meter(source));
    if (received !== pkg.size || hash.digest("hex") !== pkg.sha256)
      throw new UpdateError("Update package does not match its checksum");
  }

  // Checks the setup program again, since it waited on disk, then starts it
  // detached so it outlives this app, which it replaces.
  async #runSetup(): Promise<void> {
    const staged = this.#staged;
    if (!staged) throw new UpdateError("No update is ready");
    const setupInfo = await lstat(staged.path).catch(() => undefined);
    if (!setupInfo || setupInfo.isSymbolicLink() || !setupInfo.isFile()) {
      throw new UpdateError("Staged setup program is missing or invalid");
    }
    await this.#verify(createReadStream(staged.path), staged.pkg);
    const launch = resolveIsolatedExecutableSpawn({
      platform: this.#options.platform as NodeJS.Platform,
      daemonExecutable: this.#options.daemonExecutable,
      daemonExists: this.#options.daemonExists,
      executable: staged.path,
      args: SETUP_ARGS,
      detached: true,
      windowed: true,
      noStdio: true,
    });
    const spawn: SpawnSetup = this.#options.spawn ?? spawnProcess;
    const child = spawn(launch.command, launch.args, {
      detached: true,
      stdio: "ignore",
      ...(launch.isolatedViaDaemon ? { windowsHide: true } : {}),
    });
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    child.unref();
    this.#staged = undefined;
  }

  // Copies the staged daemon binary outside both installDir and stagedDir so
  // the helper holds no handle inside either directory while swapping them.
  async #runWindowsArchiveApply(): Promise<void> {
    const staged = this.#staged;
    if (staged?.mode !== "windows-archive")
      throw new UpdateError("No update is ready");
    const sourceHelper = path.join(
      staged.path,
      "resources",
      "computer",
      "linger-computer-daemon.exe",
    );
    const nonce = randomUUID();
    const helperPath = path.join(
      this.#options.downloadDirectory,
      `update-helper-${nonce}.exe`,
    );
    const configPath = path.join(
      this.#options.downloadDirectory,
      `update-apply-${nonce}.json`,
    );
    const logDirectory = this.#options.logDirectory;
    const logPath = path.join(
      logDirectory,
      `update-apply-${staged.version}.log`,
    );
    const untrackHelper = this.#trackActivePath(helperPath);
    const untrackConfig = this.#trackActivePath(configPath);
    let spawned = false;
    try {
      await this.#ensureSafeDownloadDirectory();
      await mkdir(logDirectory, { recursive: true, mode: 0o700 });
      const verified = await verifyStagedWindowsApp(staged.path);
      if (verified.helperSha256 !== staged.helperSha256) {
        throw new UpdateError(
          "Staged Windows update helper does not match its verified checksum",
        );
      }
      await copyFile(sourceHelper, helperPath, fsConstants.COPYFILE_EXCL);
      const copiedDigest = await sha256RegularFileNoFollow(
        helperPath,
        undefined,
      );
      if (copiedDigest.sha256 !== staged.helperSha256) {
        throw new UpdateError(
          "Copied Windows update helper failed checksum verification",
        );
      }
      await writeFile(
        configPath,
        JSON.stringify({
          parentPid: process.pid,
          installDir: staged.installDir,
          stagedDir: staged.path,
          version: staged.version,
          logPath,
        }),
        { mode: 0o600, flag: "wx" },
      );
      const spawnFn: SpawnSetup = this.#options.spawn ?? spawnProcess;
      const retryDelayMs =
        this.#options.spawnRetryDelayMs ?? SPAWN_RETRY_DELAY_MS;
      let child: SetupProcess | undefined;
      for (let attempt = 1; attempt <= SPAWN_MAX_ATTEMPTS; attempt++) {
        try {
          const candidate = spawnFn(
            helperPath,
            [WINDOWS_APPLY_COMMAND, configPath],
            // Windows refuses to rename a directory that is a process's
            // cwd, and Linger.exe usually runs with installDir as its cwd.
            {
              detached: true,
              stdio: "ignore",
              windowsHide: true,
              cwd: this.#options.downloadDirectory,
            },
          );
          await new Promise<void>((resolve, reject) => {
            candidate.once("spawn", resolve);
            candidate.once("error", reject);
          });
          child = candidate;
          break;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | undefined)?.code;
          if (
            !code ||
            !SPAWN_RETRY_CODES.has(code) ||
            attempt === SPAWN_MAX_ATTEMPTS
          )
            throw error;
          await new Promise<void>((resolve) =>
            setTimeout(resolve, retryDelayMs),
          );
        }
      }
      child!.unref();
      spawned = true;
    } finally {
      if (!spawned) {
        await rm(helperPath, this.#rmOptions()).catch(() => undefined);
        await rm(configPath, this.#rmOptions()).catch(() => undefined);
        untrackHelper();
        untrackConfig();
      }
    }
    this.#staged = undefined;
  }

  // Unpacks the Windows portable zip next to the installed folder so the swap
  // helper replaces installDir with two renames on the same volume.
  async #extractWindowsArchive(
    archive: string,
    version: string,
    installDir: string,
    trackPath: (target: string) => void,
  ): Promise<{ readonly path: string; readonly helperSha256: string }> {
    const parent = path.dirname(installDir);
    const stagedParent = path.join(parent, `${STAGED_PREFIX}${version}`);
    trackPath(stagedParent);
    await rm(stagedParent, this.#rmOptions(true));
    await mkdir(stagedParent, { recursive: true });
    try {
      const app = path.join(stagedParent, "Linger");
      if (this.#options.extract) await this.#options.extract(archive, app);
      else await unpackWindowsApp(archive, app, this.#options.platform);
      const { helperSha256 } = await verifyStagedWindowsApp(app);
      return { path: app, helperSha256 };
    } catch (error) {
      await rm(stagedParent, this.#rmOptions(true)).catch((cleanupError) => {
        this.#ctx?.log.warn("update.cleanup_failed", {
          error: String(cleanupError),
        });
      });
      throw error instanceof UpdateError
        ? error
        : new UpdateError(`Couldn't unpack the update: ${String(error)}`);
    }
  }

  #expectedUid(): number | undefined {
    if (process.platform === "win32") return undefined;
    return this.#options.currentUid
      ? this.#options.currentUid()
      : process.getuid?.();
  }

  async #verifyMacAppSignature(
    stagedApp: string,
    runningApp: string,
  ): Promise<void> {
    if (this.#options.verifyMacAppSignature) {
      await this.#options.verifyMacAppSignature(stagedApp, runningApp);
      return;
    }
    if (process.platform !== "darwin") return;
    await verifyMacAppBundleSignature(stagedApp, runningApp);
  }

  async #discardInvalidStage(stagedDir: string): Promise<void> {
    try {
      const info = await lstat(stagedDir);
      if (info.isSymbolicLink()) {
        await rm(stagedDir, { force: true });
        return;
      }
      await rm(stagedDir, this.#rmOptions(true));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      this.#ctx?.log.warn("update.cleanup_failed", {
        error: String(error),
      });
    }
  }

  async #verifyStagedAppBundleOrThrow(
    stagedDir: string,
    runningAppBundle: string,
    expected: {
      readonly version: string;
      readonly pkg: UpdatePackage;
    },
  ): Promise<string> {
    const uid = this.#expectedUid();
    const stagedInfo = await lstat(stagedDir).catch(() => undefined);
    if (
      !stagedInfo ||
      stagedInfo.isSymbolicLink() ||
      !stagedInfo.isDirectory()
    ) {
      throw new UpdateError(
        "Staged update directory is missing or not a real directory",
      );
    }
    verifyPosixOwnerAndMode(stagedInfo, uid, 0o077, "Staged update directory");

    const meta = await readStagedBundleMetadata(stagedDir, uid);
    if (
      meta.version !== expected.version ||
      meta.sha256 !== expected.pkg.sha256 ||
      meta.size !== expected.pkg.size ||
      meta.file !== expected.pkg.file
    ) {
      throw new UpdateError(
        "Staged update metadata does not match the signed release manifest",
      );
    }

    const app = path.join(stagedDir, path.basename(runningAppBundle));
    const appInfo = await lstat(app).catch(() => undefined);
    if (!appInfo || appInfo.isSymbolicLink() || !appInfo.isDirectory()) {
      throw new UpdateError("Staged app bundle is missing or not a directory");
    }
    verifyPosixOwnerAndMode(appInfo, uid, 0o022, "Staged app bundle");

    await verifyMacAppStructure(app, uid);
    const actualManifest = await computeBundleTreeManifest(app, uid);
    if (!manifestsMatch(meta.treeManifest, actualManifest)) {
      throw new UpdateError(
        "Staged app bundle contents do not match the verified file-tree manifest",
      );
    }
    await this.#verifyMacAppSignature(app, runningAppBundle);
    return app;
  }

  async #macosStagingParent(appBundle: string): Promise<string> {
    const bundleParent = path.dirname(appBundle);
    await access(bundleParent, fsConstants.W_OK);
    await this.#ensureSafeDownloadDirectory();
    const [downloadStat, bundleParentStat] = await Promise.all([
      stat(this.#options.downloadDirectory),
      stat(bundleParent),
    ]);
    return downloadStat.dev === bundleParentStat.dev
      ? this.#options.downloadDirectory
      : bundleParent;
  }

  // Unpacks in downloadDirectory when it shares a volume with the installed
  // bundle so /Applications stays clean, falling back to the bundle's parent
  // directory when the two live on different filesystems.
  async #extract(
    archive: string,
    version: string,
    pkg: UpdatePackage,
    trackPath: (target: string) => void,
  ): Promise<string> {
    const appBundle = this.#appBundle();
    const parent = await this.#macosStagingParent(appBundle);
    const staged = path.join(parent, `${STAGED_PREFIX}${version}`);
    trackPath(staged);
    const uid = this.#expectedUid();
    await this.#discardInvalidStage(staged);
    await mkdir(staged, { recursive: true, mode: 0o700 });
    try {
      const stagedInfo = await lstat(staged);
      if (stagedInfo.isSymbolicLink() || !stagedInfo.isDirectory()) {
        throw new UpdateError(
          "Staged update directory is not a regular directory",
        );
      }
      if (process.platform !== "win32") {
        if (uid !== undefined && stagedInfo.uid !== uid) {
          throw new UpdateError(
            "Staged update directory is not owned by the current user",
          );
        }
        await chmod(staged, 0o700);
      }

      await (this.#options.extract ?? untar)(archive, staged);

      const app = path.join(staged, path.basename(appBundle));
      const appInfo = await lstat(app).catch(() => undefined);
      if (!appInfo || appInfo.isSymbolicLink() || !appInfo.isDirectory()) {
        throw new UpdateError("Update package has no app");
      }
      if (process.platform !== "win32") {
        if (uid !== undefined && appInfo.uid !== uid) {
          throw new UpdateError(
            "Staged app bundle is not owned by the current user",
          );
        }
        if ((appInfo.mode & 0o022) !== 0) {
          await chmod(app, appInfo.mode & 0o755);
        }
      }

      await verifyMacAppStructure(app, uid);
      const treeManifest = await computeBundleTreeManifest(app, uid);
      await this.#verifyMacAppSignature(app, appBundle);

      const metadata: StagedBundleMetadata = {
        version,
        sha256: pkg.sha256,
        size: pkg.size,
        file: pkg.file,
        treeManifest,
      };
      await writeStagedBundleMetadataAtomically(staged, metadata);
      return app;
    } catch (error) {
      await this.#discardInvalidStage(staged);
      throw error instanceof UpdateError
        ? error
        : new UpdateError(`Couldn't unpack the update: ${String(error)}`);
    }
  }

  async #findReusableStagedAppBundle(
    appBundle: string,
    version: string,
    pkg: UpdatePackage,
  ): Promise<string | undefined> {
    const candidates: string[] = [];
    const seen = new Set<string>();
    for (const parent of [
      this.#options.downloadDirectory,
      path.dirname(appBundle),
    ]) {
      const stagedDir = path.join(parent, `${STAGED_PREFIX}${version}`);
      const key = path.resolve(stagedDir);
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push(stagedDir);
    }
    for (const stagedDir of candidates) {
      const exists = await lstat(stagedDir).catch(() => undefined);
      if (!exists) continue;
      try {
        return await this.#verifyStagedAppBundleOrThrow(stagedDir, appBundle, {
          version,
          pkg,
        });
      } catch (error) {
        this.#ctx?.log.warn("update.staged_invalid", {
          version,
          reason: error instanceof Error ? error.message : String(error),
        });
        await this.#discardInvalidStage(stagedDir);
      }
    }
    return undefined;
  }

  async #isPreservableStartupStage(
    swapParent: string,
    entryName: string,
    install: UpdateInstall,
  ): Promise<boolean> {
    if (install.kind !== "app-bundle") return false;
    if (!entryName.startsWith(STAGED_PREFIX)) return false;
    const version = entryName.slice(STAGED_PREFIX.length);
    if (!isValidVersion(version) || !isValidVersion(this.#options.version)) {
      return false;
    }
    const cmp = compareVersions(version, this.#options.version);
    if (!Number.isFinite(cmp) || cmp <= 0) {
      return false;
    }
    const stagedDir = path.join(swapParent, entryName);
    const uid = this.#expectedUid();
    try {
      const stagedInfo = await lstat(stagedDir);
      if (stagedInfo.isSymbolicLink() || !stagedInfo.isDirectory()) {
        return false;
      }
      verifyPosixOwnerAndMode(
        stagedInfo,
        uid,
        0o077,
        "Staged update directory",
      );
      const meta = await readStagedBundleMetadata(stagedDir, uid);
      if (meta.version !== version) return false;
      const app = path.join(stagedDir, path.basename(install.appBundle));
      const appInfo = await lstat(app);
      if (appInfo.isSymbolicLink() || !appInfo.isDirectory()) return false;
      verifyPosixOwnerAndMode(appInfo, uid, 0o022, "Staged app bundle");
      await verifyMacAppStructure(app, uid);
      return true;
    } catch {
      return false;
    }
  }

  // The running process keeps its open files, so the bundle can be renamed
  // under it. On standard macOS APFS layouts, downloadDirectory and
  // /Applications share one data volume so both renames stay outside
  // /Applications; root- or admin-owned bundles whose cross-directory move
  // returns EACCES/EPERM fall back to a same-directory backup, cross-volume
  // mounts fall back to staging and swapping inside the bundle's parent
  // directory, and a failed second rename always restores the replaced bundle.
  async #swap(): Promise<void> {
    const bundle = this.#appBundle();
    const staged = this.#staged;
    if (staged?.mode !== "app-bundle")
      throw new UpdateError("No update is ready");
    const bundleStat = await lstat(bundle).catch(() => undefined);
    if (
      !bundleStat ||
      bundleStat.isSymbolicLink() ||
      !bundleStat.isDirectory()
    ) {
      throw new UpdateError("Installed app bundle is missing or not a folder");
    }
    const bundleParent = path.dirname(bundle);
    const stagedWrapper = path.dirname(staged.path);
    const [wrapperStat, stagedStat] = await Promise.all([
      path.resolve(stagedWrapper) !== path.resolve(bundleParent)
        ? lstat(stagedWrapper).catch(() => undefined)
        : Promise.resolve({
            isDirectory: () => true,
            isSymbolicLink: () => false,
          }),
      lstat(staged.path).catch(() => undefined),
    ]);
    if (
      !wrapperStat ||
      wrapperStat.isSymbolicLink() ||
      !wrapperStat.isDirectory() ||
      !stagedStat ||
      stagedStat.isSymbolicLink() ||
      !stagedStat.isDirectory()
    ) {
      this.#staged = undefined;
      throw new UpdateError(
        "Staged update is missing; check for updates again.",
      );
    }
    try {
      await this.#verifyStagedAppBundleOrThrow(stagedWrapper, bundle, {
        version: staged.version,
        pkg: staged.pkg,
      });
    } catch (error) {
      await this.#discardInvalidStage(stagedWrapper);
      this.#staged = undefined;
      throw error;
    }
    const stagedInBundleParent =
      path.resolve(path.dirname(stagedWrapper)) === path.resolve(bundleParent);
    if (stagedInBundleParent) {
      await this.#swapInDirectory(bundle, staged.path, bundleParent);
    } else {
      await this.#ensureSafeDownloadDirectory();
      try {
        await this.#swapInDirectory(
          bundle,
          staged.path,
          this.#options.downloadDirectory,
          bundleParent,
        );
      } catch (error) {
        if (!isExdev(error)) throw error;
        await this.#swapCrossVolume(bundle, staged.path, staged.version);
      }
    }
    this.#staged = undefined;
    await this.#discardInvalidStage(stagedWrapper);
  }

  async #swapInDirectory(
    bundle: string,
    stagedApp: string,
    backupDir: string,
    fallbackBackupDir?: string,
  ): Promise<void> {
    const makeOldPath = (dir: string): string =>
      path.join(dir, `${OLD_PREFIX}${Date.now()}-${randomUUID().slice(0, 8)}`);
    let old = makeOldPath(backupDir);
    let untrackOld = this.#trackActivePath(old);
    try {
      await rename(bundle, old);
    } catch (error) {
      untrackOld();
      if (!fallbackBackupDir || !isPermissionDenied(error)) throw error;
      old = makeOldPath(fallbackBackupDir);
      untrackOld = this.#trackActivePath(old);
      try {
        await rename(bundle, old);
      } catch (fallbackError) {
        untrackOld();
        throw fallbackError;
      }
    }
    try {
      await rename(stagedApp, bundle);
    } catch (error) {
      try {
        await rename(old, bundle);
        untrackOld();
      } catch (restoreError) {
        this.#ctx?.log.error("update.swap_restore_failed", {
          swap_error: String(error),
          restore_error: String(restoreError),
          backup_path: old,
        });
        throw new UpdateError(
          `Couldn't complete the update swap (${String(error)}) and couldn't restore the previous bundle (${String(restoreError)})`,
        );
      }
      throw error;
    }
  }

  async #swapCrossVolume(
    bundle: string,
    stagedApp: string,
    version: string,
  ): Promise<void> {
    const bundleParent = path.dirname(bundle);
    const fallbackWrapper = path.join(
      bundleParent,
      `${STAGED_PREFIX}${version}-${randomUUID()}`,
    );
    const untrackFallback = this.#trackActivePath(fallbackWrapper);
    try {
      await mkdir(fallbackWrapper, { mode: 0o700 });
      if (process.platform !== "win32") {
        await chmod(fallbackWrapper, 0o700);
      }
      const fallbackApp = path.join(fallbackWrapper, path.basename(bundle));
      if (
        this.#options.platform === "darwin" &&
        process.platform === "darwin" &&
        !this.#options.extract
      ) {
        await run("/usr/bin/ditto", ["--", stagedApp, fallbackApp]);
      } else {
        await cp(stagedApp, fallbackApp, {
          recursive: true,
          verbatimSymlinks: true,
        });
      }
      await this.#swapInDirectory(bundle, fallbackApp, bundleParent);
    } finally {
      await rm(fallbackWrapper, { recursive: true, force: true }).catch(
        () => undefined,
      );
      untrackFallback();
    }
  }

  #appBundle(): string {
    const install = this.#options.install;
    if (install?.kind !== "app-bundle")
      throw new UpdateError("This installation has no app bundle");
    return install.appBundle;
  }

  #normalizeCleanupPath(target: string): string {
    const resolved = path.resolve(target);
    return this.#options.platform === "win32"
      ? resolved.toLowerCase()
      : resolved;
  }

  #trackActivePath(target: string): () => void {
    const normalized = this.#normalizeCleanupPath(target);
    this.#activePaths.add(normalized);
    return () => {
      this.#activePaths.delete(normalized);
    };
  }

  #protectedCleanupPaths(): Set<string> {
    const protectedPaths = new Set<string>(this.#activePaths);
    const staged = this.#staged;
    if (staged) {
      protectedPaths.add(this.#normalizeCleanupPath(staged.path));
      if (staged.mode === "app-bundle" || staged.mode === "windows-archive") {
        protectedPaths.add(
          this.#normalizeCleanupPath(path.dirname(staged.path)),
        );
      }
    }
    return protectedPaths;
  }

  #isProtectedCleanupPath(candidate: string): boolean {
    const normalized = this.#normalizeCleanupPath(candidate);
    const prefixSlash = normalized.endsWith("/")
      ? normalized
      : `${normalized}/`;
    const prefixBackslash = normalized.endsWith("\\")
      ? normalized
      : `${normalized}\\`;
    for (const protectedPath of this.#protectedCleanupPaths()) {
      if (
        protectedPath === normalized ||
        protectedPath.startsWith(prefixSlash) ||
        protectedPath.startsWith(prefixBackslash)
      ) {
        return true;
      }
    }
    return false;
  }

  #scheduleCleanup(generation: number, delayMs: number): void {
    clearTimeout(this.#cleanupTimer);
    this.#cleanupTimer = undefined;
    if (this.#generation !== generation || this.#cleanupOnce) return;
    this.#cleanupTimer = setTimeout(() => {
      this.#cleanupTimer = undefined;
      if (this.#generation !== generation) return;
      void this.#runCleanupOnce();
    }, delayMs);
    this.#cleanupTimer.unref?.();
  }

  #runCleanupOnce(): Promise<void> {
    clearTimeout(this.#cleanupTimer);
    this.#cleanupTimer = undefined;
    if (!this.#cleanupOnce) {
      this.#cleanupRunning = true;
      this.#cleanupOnce = this.#cleanup({
        preserveVerifiedNewer: this.#allowPreserveStaged,
      }).finally(() => {
        this.#cleanupRunning = false;
      });
    }
    return this.#cleanupOnce;
  }

  async #cleanupWithOptions(options: {
    readonly preserveVerifiedNewer: boolean;
  }): Promise<void> {
    clearTimeout(this.#cleanupTimer);
    this.#cleanupTimer = undefined;
    if (!this.#cleanupOnce) {
      this.#cleanupRunning = true;
      const pending = this.#cleanup(options).finally(() => {
        this.#cleanupRunning = false;
      });
      this.#cleanupOnce = pending;
      await pending;
      return;
    }
    await this.#cleanupOnce;
    if (!options.preserveVerifiedNewer && this.#preservedStaged) {
      this.#preservedStaged = false;
      this.#cleanupRunning = true;
      try {
        await this.#cleanup(options);
      } finally {
        this.#cleanupRunning = false;
      }
    }
  }

  #rmOptions(recursive = false): {
    readonly force: true;
    readonly recursive?: true;
    readonly maxRetries?: number;
    readonly retryDelay?: number;
  } {
    return {
      force: true,
      ...(recursive ? { recursive: true } : {}),
      ...(this.#options.platform === "win32" ? WINDOWS_RM_RETRY : {}),
    };
  }

  // Leftovers from an earlier update: downloads, the replaced bundle and
  // unused stages in downloadDirectory as well as legacy .LingerX-old-* /
  // .Linger-old-* and .LingerX-update-* / .Linger-update-* entries beside the
  // installed app. Active downloads and any currently staged update stay
  // untouched.
  async #cleanup(options?: {
    readonly preserveVerifiedNewer?: boolean;
  }): Promise<void> {
    const preserveVerifiedNewer =
      options?.preserveVerifiedNewer ?? this.#allowPreserveStaged;
    const seen = new Set<string>();
    const leftovers: string[] = [];
    const collect = (candidate: string): void => {
      const normalized = this.#normalizeCleanupPath(candidate);
      if (seen.has(normalized) || this.#isProtectedCleanupPath(candidate)) {
        return;
      }
      seen.add(normalized);
      leftovers.push(candidate);
    };
    const install = this.#options.install;
    const isWindows = this.#options.platform === "win32";
    const normalize = (value: string): string =>
      isWindows ? value.toLowerCase() : value;
    const oldPrefixes = [OLD_PREFIX, LEGACY_OLD_PREFIX].map(normalize);
    const stagedPrefixes = [STAGED_PREFIX, LEGACY_STAGED_PREFIX].map(normalize);
    try {
      const downloadInfo = await lstat(this.#options.downloadDirectory);
      if (downloadInfo.isSymbolicLink() || !downloadInfo.isDirectory()) {
        this.#ctx?.log.warn("update.cleanup_failed", {
          error: "Update download directory is not a regular directory",
        });
      } else {
        for (const name of await readdir(this.#options.downloadDirectory)) {
          const normalized = normalize(name);
          if (
            preserveVerifiedNewer &&
            install &&
            stagedPrefixes.some((prefix) => normalized.startsWith(prefix)) &&
            (await this.#isPreservableStartupStage(
              this.#options.downloadDirectory,
              name,
              install,
            ))
          ) {
            this.#preservedStaged = true;
            continue;
          }
          collect(path.join(this.#options.downloadDirectory, name));
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        this.#ctx?.log.warn("update.cleanup_failed", { error: String(error) });
    }
    try {
      const swapParent =
        install?.kind === "app-bundle"
          ? path.dirname(install.appBundle)
          : install?.kind === "windows-setup" && install.installDir
            ? path.dirname(install.installDir)
            : undefined;
      if (swapParent) {
        for (const name of await readdir(swapParent)) {
          const normalized = normalize(name);
          if (oldPrefixes.some((prefix) => normalized.startsWith(prefix))) {
            collect(path.join(swapParent, name));
          } else if (
            stagedPrefixes.some((prefix) => normalized.startsWith(prefix))
          ) {
            if (
              preserveVerifiedNewer &&
              install &&
              (await this.#isPreservableStartupStage(swapParent, name, install))
            ) {
              this.#preservedStaged = true;
              continue;
            }
            collect(path.join(swapParent, name));
          }
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        this.#ctx?.log.warn("update.cleanup_failed", { error: String(error) });
    }
    for (const leftover of leftovers) {
      if (this.#isProtectedCleanupPath(leftover)) continue;
      try {
        const info = await lstat(leftover).catch(() => undefined);
        if (info?.isSymbolicLink()) {
          await rm(leftover, { force: true });
        } else {
          await rm(leftover, this.#rmOptions(true));
        }
      } catch (error) {
        this.#ctx?.log.warn("update.cleanup_failed", {
          error: String(error),
        });
      }
    }
  }

  // Sets the state and tells the person once per version.
  #announce(state: AnnouncedUpdate): void {
    this.#setState(state);
    if (this.#announced.has(state.version)) return;
    this.#announced.add(state.version);
    this.#options.announce?.(state);
  }

  #nextRetryDelayMs(): number {
    const base = this.#options.retryDelayMs ?? RETRY_DELAY_MS;
    const cap = Math.max(
      0,
      base,
      this.#options.checkIntervalMs ?? CHECK_INTERVAL_MS,
    );
    if (base <= 0) return 0;
    const exponent = Math.min(
      Math.max(0, this.#consecutiveCheckFailures - 1),
      30,
    );
    return Math.min(base * 2 ** exponent, cap);
  }

  #clearCheckFailures(): void {
    this.#consecutiveCheckFailures = 0;
    this.#lastCheckFailure = undefined;
    this.#suppressedCheckFailures = 0;
  }

  // Deduplicates repeated identical check errors so an offline or blocked
  // environment does not flood desktop logs across backoff retries.
  #failCheck(error: unknown): void {
    const message =
      error instanceof UpdateError || error instanceof ManifestError
        ? error.message
        : String(error);
    this.#consecutiveCheckFailures += 1;
    if (message !== this.#lastCheckFailure) {
      this.#ctx!.log.warn("update.check_failed", {
        error: message,
        retry_ms: this.#nextRetryDelayMs(),
        ...(this.#suppressedCheckFailures > 0
          ? { suppressed_failures: this.#suppressedCheckFailures }
          : {}),
      });
      this.#lastCheckFailure = message;
      this.#suppressedCheckFailures = 0;
    } else {
      this.#suppressedCheckFailures += 1;
    }
    this.#setState({ kind: "failed", error: message });
  }

  #fail(event: string, error: unknown): void {
    const message =
      error instanceof UpdateError || error instanceof ManifestError
        ? error.message
        : String(error);
    this.#ctx!.log.warn(event, { error: message });
    this.#setState({ kind: "failed", error: message });
  }

  #setState(state: UpdateState): void {
    this.#state = state;
    this.#ctx?.bus.emit("update.changed", state.kind);
  }
}

// The bundle that contains this executable on macOS, e.g.
// /Applications/Linger.app for /Applications/Linger.app/Contents/MacOS/Linger.
export function appBundleOf(execPath: string): string | undefined {
  const bundle = path.resolve(execPath, "../../..");
  return bundle.endsWith(".app") ? bundle : undefined;
}

// How a packaged app at execPath takes updates. A Windows installation from
// the setup program has its uninstaller beside Linger.exe (installer.nsi);
// the portable folder has none.
export function updateInstallFor(
  platform: string,
  execPath: string,
  exists: (file: string) => boolean,
): UpdateInstall {
  if (platform === "darwin") {
    const appBundle = appBundleOf(execPath);
    if (appBundle) return { kind: "app-bundle", appBundle };
  }
  if (platform === "win32") {
    const installDir = path.win32.dirname(execPath);
    if (exists(path.win32.join(installDir, "Uninstall LingerX.exe")))
      return { kind: "windows-setup", installDir };
  }
  return { kind: "download" };
}
