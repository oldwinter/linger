import { existsSync } from "node:fs";
import path from "node:path";

import { localmodelsToolsRoot } from "@linger/local-installation/localmodels-active";
import { type OptionalBundleModuleId } from "@linger/local-installation/release-descriptor";

import {
  ensureConfinedHomeDir,
  MAX_VERIFIED_MARKER_BYTES,
  pinExistingConfinedHomeDir,
  readConfinedTextFromPinnedDir,
} from "./bundle-store-confined.js";
import { stageConfinedArchiveInPinnedParent } from "./bundle-store-staging.js";
import {
  ensureAndPinConfinedDirectory,
  isSafeSingleBasename,
  lstatBigIntOrNull,
  openRegularFileInPinnedDir,
  pinExistingConfinedDirectory,
  readRegularFileInPinnedDir,
  writeFileAtomicInPinnedDir,
  type PinnedConfinedDirectory,
} from "./confined-dirfd-fs.js";

export interface LocalmodelsDenylistEntry {
  readonly version: string;
  readonly sha256: string;
  readonly attempts: number;
  readonly permanent: boolean;
  readonly reason: string;
  readonly failedAt: string;
  readonly retryAfter?: string;
}

export interface LocalmodelsDenylistState {
  readonly schema: 1;
  readonly entries: readonly LocalmodelsDenylistEntry[];
}

export interface SignedManifestSnapshot {
  readonly rawBytes: Buffer;
  readonly signature: string;
}

const VERIFIED_MARKER = "verified.json";
export const LOCALMODELS_ARCHIVE_FILE = "archive.tgz";
export const LOCALMODELS_DENYLIST_FILE = "localmodels-denylist.json";
const LOCALMODELS_BACKOFF_BASE_MS = 5 * 60_000;
const LOCALMODELS_BACKOFF_MAX_MS = 6 * 60 * 60_000;
const LOCALMODELS_MAX_TRANSIENT_ATTEMPTS = 6;
const LOCALMODELS_MAX_DENYLIST_ENTRIES = 64;
const MAX_DENYLIST_FILE_BYTES = 256 * 1024;
const MAX_MANIFEST_SNAPSHOT_BYTES = 4 * 1024 * 1024;
const MAX_MANIFEST_SIGNATURE_BYTES = 16 * 1024;

/**
 * Checks whether the content-addressed shared Python runtime for `sha256` has
 * actually been unpacked on disk under `<home>/tools/localmodels/python/<sha256>/runtime.json`.
 * Prevents skipping `localmodels-python` downloads on BYOK/Subscription installs
 * whose `shell-seed` recorded `source: "shell"` without unpacking archives.
 */
export function hasExtractedLocalmodelsPython(
  home: string,
  sha256: string,
): boolean {
  const normalized = sha256.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(normalized)) {
    return false;
  }
  const runtimeJson = path.join(
    localmodelsToolsRoot(home),
    "python",
    normalized,
    "runtime.json",
  );
  return existsSync(runtimeJson);
}

async function isVerifiedLocalmodelsDir(
  dir: PinnedConfinedDirectory,
  artifactId: string,
  expectedSha256: string,
): Promise<boolean> {
  const archive = await openRegularFileInPinnedDir(
    dir,
    LOCALMODELS_ARCHIVE_FILE,
  );
  if (!archive.ok) return false;
  await archive.handle.close().catch(() => undefined);
  try {
    const marker = await readConfinedTextFromPinnedDir(
      dir,
      VERIFIED_MARKER,
      MAX_VERIFIED_MARKER_BYTES,
    );
    if (!marker) return false;
    const raw = JSON.parse(marker) as {
      artifactId?: string;
      sha256?: string;
      format?: string;
    };
    return (
      raw.artifactId === artifactId &&
      raw.sha256 === expectedSha256 &&
      raw.format === "tgz"
    );
  } catch {
    return false;
  }
}

export async function hasVerifiedLocalmodelsArchive(
  moduleDir: string,
  artifactId: string,
  expectedSha256: string,
): Promise<boolean> {
  const dir = await pinExistingConfinedDirectory(path.resolve(moduleDir));
  if (!dir) return false;
  try {
    return await isVerifiedLocalmodelsDir(dir, artifactId, expectedSha256);
  } finally {
    await dir.close();
  }
}

export async function stageLocalmodelsArchive(
  moduleDir: string,
  moduleId: OptionalBundleModuleId,
  artifactId: string,
  archivePath: string,
  expectedSha256: string,
): Promise<string> {
  const resolvedDir = path.resolve(moduleDir);
  const targetName = path.basename(resolvedDir);
  if (!isSafeSingleBasename(targetName)) {
    throw new Error(`Unsafe localmodels module directory: ${targetName}`);
  }
  const parentDir = await ensureAndPinConfinedDirectory(
    path.dirname(resolvedDir),
    { mode: 0o700 },
  );
  if (!parentDir) {
    throw new Error("Localmodels store directory failed confinement check");
  }
  try {
    await stageConfinedArchiveInPinnedParent({
      parentDir,
      targetName,
      archivePath,
      expectedSha256,
      mismatchPrefix: `Archive digest mismatch for ${moduleId}/${artifactId}`,
      markerPayload: {
        artifactId,
        sha256: expectedSha256,
        format: "tgz",
        verifiedAt: new Date().toISOString(),
      },
      isAlreadyVerified: (childDir) =>
        isVerifiedLocalmodelsDir(childDir, artifactId, expectedSha256),
      extractArchive: false,
      copiedArchiveName: LOCALMODELS_ARCHIVE_FILE,
    });
    return path.join(resolvedDir, LOCALMODELS_ARCHIVE_FILE);
  } finally {
    await parentDir.close();
  }
}

export async function writeSignedManifestSnapshot(
  home: string,
  appVersion: string,
  rawBytes: Buffer,
  signature: string,
): Promise<void> {
  if (!isSafeSingleBasename(appVersion)) {
    throw new Error(`Unsafe appVersion: ${appVersion}`);
  }
  const dir = await ensureConfinedHomeDir(home, ["releases", appVersion]);
  try {
    await writeFileAtomicInPinnedDir(dir, "app-manifest.json", rawBytes, {
      mode: 0o600,
    });
    await writeFileAtomicInPinnedDir(
      dir,
      "app-manifest.json.sig",
      `${signature.trim()}\n`,
      { mode: 0o600 },
    );
  } finally {
    await dir.close();
  }
}

export async function readSignedManifestSnapshot(
  home: string,
  appVersion: string,
): Promise<SignedManifestSnapshot | undefined> {
  if (!isSafeSingleBasename(appVersion)) return undefined;
  const dir = await pinExistingConfinedHomeDir(home, [
    "releases",
    appVersion,
  ]).catch(() => null);
  if (!dir) return undefined;
  try {
    const [manifestRes, sigRes] = await Promise.all([
      readRegularFileInPinnedDir(
        dir,
        "app-manifest.json",
        MAX_MANIFEST_SNAPSHOT_BYTES,
      ),
      readRegularFileInPinnedDir(
        dir,
        "app-manifest.json.sig",
        MAX_MANIFEST_SIGNATURE_BYTES,
      ),
    ]);
    if (!manifestRes.ok || !sigRes.ok) return undefined;
    const signature = sigRes.data.toString("utf8").trim();
    if (manifestRes.data.length === 0 || !signature) return undefined;
    return { rawBytes: manifestRes.data, signature };
  } finally {
    await dir.close();
  }
}

function parseLocalmodelsDenylistJson(
  rawText: string,
): LocalmodelsDenylistState {
  const parsed = JSON.parse(rawText) as {
    schema?: unknown;
    entries?: unknown;
  };
  if (parsed.schema !== 1 || !Array.isArray(parsed.entries)) {
    return { schema: 1, entries: [] };
  }
  const entries: LocalmodelsDenylistEntry[] = [];
  for (const raw of parsed.entries) {
    if (
      raw &&
      typeof raw === "object" &&
      typeof (raw as { version?: unknown }).version === "string" &&
      typeof (raw as { sha256?: unknown }).sha256 === "string" &&
      typeof (raw as { attempts?: unknown }).attempts === "number" &&
      typeof (raw as { permanent?: unknown }).permanent === "boolean" &&
      typeof (raw as { reason?: unknown }).reason === "string" &&
      typeof (raw as { failedAt?: unknown }).failedAt === "string"
    ) {
      const item = raw as LocalmodelsDenylistEntry;
      entries.push({
        version: item.version,
        sha256: item.sha256.toLowerCase(),
        attempts: item.attempts,
        permanent: item.permanent,
        reason: item.reason,
        failedAt: item.failedAt,
        ...(typeof item.retryAfter === "string"
          ? { retryAfter: item.retryAfter }
          : {}),
      });
    }
  }
  return { schema: 1, entries };
}

async function readDenylistInPinnedDir(
  dir: PinnedConfinedDirectory,
  filename: string,
  strictConfinement: boolean,
): Promise<LocalmodelsDenylistState> {
  const res = await readRegularFileInPinnedDir(
    dir,
    filename,
    MAX_DENYLIST_FILE_BYTES,
  );
  if (!res.ok) {
    if (res.reason === "not_found") return { schema: 1, entries: [] };
    if (strictConfinement) {
      throw new Error(`Localmodels denylist file rejected: ${res.reason}`);
    }
    return { schema: 1, entries: [] };
  }
  try {
    return parseLocalmodelsDenylistJson(res.data.toString("utf8"));
  } catch {
    return { schema: 1, entries: [] };
  }
}

export async function readLocalmodelsDenylist(
  denylistPath: string,
): Promise<LocalmodelsDenylistState> {
  const resolved = path.resolve(denylistPath);
  const dir = await pinExistingConfinedDirectory(path.dirname(resolved));
  if (!dir) return { schema: 1, entries: [] };
  try {
    return await readDenylistInPinnedDir(dir, path.basename(resolved), false);
  } finally {
    await dir.close();
  }
}

export async function isLocalmodelsBlocked(
  denylistPath: string,
  version: string,
  sha256: string,
  nowMs = Date.now(),
): Promise<boolean> {
  const normalizedSha = sha256.toLowerCase();
  const list = await readLocalmodelsDenylist(denylistPath);
  const entry = list.entries.find(
    (item) => item.version === version && item.sha256 === normalizedSha,
  );
  if (!entry) return false;
  if (entry.permanent) return true;
  if (!entry.retryAfter) return false;
  const retryMs = Date.parse(entry.retryAfter);
  return Number.isFinite(retryMs) && nowMs < retryMs;
}

export async function recordLocalmodelsFailure(
  denylistPath: string,
  options: {
    readonly version: string;
    readonly sha256: string;
    readonly reason: string;
    readonly permanent?: boolean;
    readonly nowMs?: number;
  },
): Promise<LocalmodelsDenylistEntry> {
  const resolved = path.resolve(denylistPath);
  const filename = path.basename(resolved);
  const dir = await ensureAndPinConfinedDirectory(path.dirname(resolved), {
    mode: 0o700,
  });
  if (!dir) {
    throw new Error("Localmodels denylist directory failed confinement check");
  }
  try {
    const nowMs = options.nowMs ?? Date.now();
    const normalizedSha = options.sha256.toLowerCase();
    const existing = await readDenylistInPinnedDir(dir, filename, true);
    const prior = existing.entries.find(
      (item) =>
        item.version === options.version && item.sha256 === normalizedSha,
    );
    const attempts = (prior?.attempts ?? 0) + 1;
    const permanent =
      Boolean(options.permanent) ||
      Boolean(prior?.permanent) ||
      attempts >= LOCALMODELS_MAX_TRANSIENT_ATTEMPTS;
    const delayMs = Math.min(
      LOCALMODELS_BACKOFF_BASE_MS * 2 ** Math.min(attempts - 1, 8),
      LOCALMODELS_BACKOFF_MAX_MS,
    );
    const nextEntry: LocalmodelsDenylistEntry = {
      version: options.version,
      sha256: normalizedSha,
      attempts,
      permanent,
      reason: options.reason.slice(0, 500),
      failedAt: new Date(nowMs).toISOString(),
      ...(permanent
        ? {}
        : { retryAfter: new Date(nowMs + delayMs).toISOString() }),
    };
    const filtered = existing.entries.filter(
      (item) =>
        !(item.version === options.version && item.sha256 === normalizedSha),
    );
    const entries = [...filtered, nextEntry].slice(
      -LOCALMODELS_MAX_DENYLIST_ENTRIES,
    );
    const state: LocalmodelsDenylistState = { schema: 1, entries };
    await writeFileAtomicInPinnedDir(
      dir,
      filename,
      `${JSON.stringify(state, null, 2)}\n`,
      { mode: 0o600 },
    );
    return nextEntry;
  } finally {
    await dir.close();
  }
}

export async function clearLocalmodelsFailure(
  denylistPath: string,
  version: string,
  sha256: string,
): Promise<void> {
  const resolved = path.resolve(denylistPath);
  const parentPath = path.dirname(resolved);
  const parentStat = await lstatBigIntOrNull(parentPath);
  if (!parentStat) return;
  const dir =
    !parentStat.isSymbolicLink() && parentStat.isDirectory()
      ? await pinExistingConfinedDirectory(parentPath)
      : null;
  if (!dir) {
    throw new Error("Localmodels denylist directory failed confinement check");
  }
  try {
    const filename = path.basename(resolved);
    const normalizedSha = sha256.toLowerCase();
    const existing = await readDenylistInPinnedDir(dir, filename, true);
    const filtered = existing.entries.filter(
      (item) => !(item.version === version && item.sha256 === normalizedSha),
    );
    if (filtered.length === existing.entries.length) return;
    const state: LocalmodelsDenylistState = { schema: 1, entries: filtered };
    await writeFileAtomicInPinnedDir(
      dir,
      filename,
      `${JSON.stringify(state, null, 2)}\n`,
      { mode: 0o600 },
    );
  } finally {
    await dir.close();
  }
}
