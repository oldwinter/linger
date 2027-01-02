import path from "node:path";

import {
  parseReleasePointer,
  resolveSafeHomePath,
  type ReleasePointer,
} from "@linger/local-installation/release-descriptor";

import {
  ensureAndPinConfinedDirectory,
  ensureChildDirectory,
  isSafeSingleBasename,
  isSingleLinkRegularFile,
  lstatBigIntOrNull,
  pinExistingConfinedDirectory,
  readEntryIdentity,
  readRegularFileInPinnedDir,
  removeConfinedEntryRecursive,
  writeFileAtomicInPinnedDir,
  type PinnedConfinedDirectory,
} from "./confined-dirfd-fs.js";

export const MAX_STORE_STATE_BYTES = 1 * 1024 * 1024;
export const MAX_VERIFIED_MARKER_BYTES = 64 * 1024;

function assertSegmentsSafe(segments: readonly string[]): void {
  for (const seg of segments) {
    if (!isSafeSingleBasename(seg)) {
      throw new Error(`Unsafe bundle store path segment: ${seg}`);
    }
  }
}

/** Ensures `home/<relSegments...>` exists without following symlinks and pins it. */
export async function ensureConfinedHomeDir(
  home: string,
  relSegments: readonly string[],
): Promise<PinnedConfinedDirectory> {
  assertSegmentsSafe(relSegments);
  let cur = await ensureAndPinConfinedDirectory(path.resolve(home), {
    mode: 0o700,
  });
  if (!cur) {
    throw new Error("Bundle store home directory failed confinement check");
  }
  for (const seg of relSegments) {
    const next = await ensureChildDirectory(cur, seg, { mode: 0o700 });
    await cur.close();
    if (!next) {
      throw new Error(
        `Bundle store directory failed confinement check: ${seg}`,
      );
    }
    cur = next;
  }
  return cur;
}

/** Ensures all top-level directories exist inside confined `home` without following symlinks. */
export async function ensureConfinedHomeSubdirs(
  home: string,
  names: readonly string[],
): Promise<void> {
  const pinnedHome = await ensureConfinedHomeDir(home, []);
  try {
    for (const name of names) {
      const child = await ensureChildDirectory(pinnedHome, name, {
        mode: 0o700,
      });
      if (!child) {
        throw new Error(
          `Bundle store directory failed confinement check: ${name}`,
        );
      }
      await child.close();
    }
  } finally {
    await pinnedHome.close();
  }
}

/**
 * Pins existing `home/<relSegments...>` hop-by-hop with `O_DIRECTORY | O_NOFOLLOW`.
 * Returns `null` only when `home` or a descendant is genuinely absent (`ENOENT`);
 * throws fail-closed on any symlink, non-directory, or identity mismatch.
 */
export async function pinExistingConfinedHomeDir(
  home: string,
  relSegments: readonly string[],
): Promise<PinnedConfinedDirectory | null> {
  assertSegmentsSafe(relSegments);
  const resolvedHome = path.resolve(home);
  const homeStat = await lstatBigIntOrNull(resolvedHome);
  if (!homeStat) return null;
  if (homeStat.isSymbolicLink() || !homeStat.isDirectory()) {
    throw new Error("Bundle store home directory failed confinement check");
  }
  const root = await pinExistingConfinedDirectory(resolvedHome);
  if (!root) {
    throw new Error("Bundle store home directory failed confinement check");
  }
  let cur: PinnedConfinedDirectory = root;
  for (const seg of relSegments) {
    const next = await cur.openChildDirectory(seg);
    await cur.close();
    if (next.kind === "missing") return null;
    if (next.kind !== "ok") {
      throw new Error(
        `Bundle store directory failed confinement check: ${seg}`,
      );
    }
    cur = next.dir;
  }
  return cur;
}

/** Writes pretty JSON atomically into an already-pinned directory. */
export async function writeJsonInPinnedDir(
  dir: PinnedConfinedDirectory,
  filename: string,
  value: unknown,
): Promise<void> {
  await writeFileAtomicInPinnedDir(
    dir,
    filename,
    `${JSON.stringify(value, null, 2)}\n`,
    { mode: 0o600 },
  );
}

/** Writes raw bytes or UTF-8 text atomically inside `home/<relSegments...>/<filename>`. */
export async function writeConfinedHomeFile(
  home: string,
  relSegments: readonly string[],
  filename: string,
  content: string | Buffer,
): Promise<void> {
  const dir = await ensureConfinedHomeDir(home, relSegments);
  try {
    await writeFileAtomicInPinnedDir(dir, filename, content, { mode: 0o600 });
  } finally {
    await dir.close();
  }
}

/** Writes pretty JSON atomically inside `home/<relSegments...>/<filename>`. */
export async function writeConfinedHomeJson(
  home: string,
  relSegments: readonly string[],
  filename: string,
  value: unknown,
): Promise<void> {
  await writeConfinedHomeFile(
    home,
    relSegments,
    filename,
    `${JSON.stringify(value, null, 2)}\n`,
  );
}

/** Reads a bounded single-link regular UTF-8 file from an already-pinned dir. */
export async function readConfinedTextFromPinnedDir(
  dir: PinnedConfinedDirectory,
  filename: string,
  maxBytes: number,
): Promise<string | undefined> {
  const res = await readRegularFileInPinnedDir(dir, filename, maxBytes);
  if (res.ok) return res.data.toString("utf8");
  if (res.reason === "not_found") return undefined;
  throw new Error(`Bundle store file ${filename} rejected: ${res.reason}`);
}

/** Reads and parses a bounded JSON file under `home/<relSegments...>/<filename>`. */
export async function readConfinedHomeJson<T>(
  home: string,
  relSegments: readonly string[],
  filename: string,
  maxBytes: number,
  parser: (value: unknown) => T,
): Promise<T | undefined> {
  const dir = await pinExistingConfinedHomeDir(home, relSegments);
  if (!dir) return undefined;
  try {
    const raw = await readConfinedTextFromPinnedDir(dir, filename, maxBytes);
    return raw === undefined ? undefined : parser(JSON.parse(raw));
  } finally {
    await dir.close();
  }
}

/** Reads and parses a bounded JSON file referenced by a safe relative path under `home`. */
export async function readConfinedHomeJsonByRelPath<T>(
  home: string,
  relPath: string,
  maxBytes: number,
  parser: (value: unknown) => T,
): Promise<T | undefined> {
  const resolvedHome = path.resolve(home);
  const absFile = resolveSafeHomePath(resolvedHome, relPath);
  const parts = path
    .relative(resolvedHome, absFile)
    .split(/[\\/]/u)
    .filter(Boolean);
  if (parts.length === 0) {
    throw new Error(`Unsafe relative path: ${relPath}`);
  }
  const filename = parts.pop()!;
  return readConfinedHomeJson(resolvedHome, parts, filename, maxBytes, parser);
}

/** Checks whether a single-link regular file exists under `home/<relSegments...>/<filename>`. */
export async function hasConfinedHomeRegularFile(
  home: string,
  relSegments: readonly string[],
  filename: string,
): Promise<boolean> {
  const dir = await pinExistingConfinedHomeDir(home, relSegments);
  if (!dir) return false;
  try {
    const st = await dir.lstatEntry(filename);
    if (!st) return false;
    if (!isSingleLinkRegularFile(st)) {
      throw new Error(
        `Bundle store file ${filename} is not a single-link regular file`,
      );
    }
    return true;
  } finally {
    await dir.close();
  }
}

/** Removes a single-link regular file inside an already-pinned dir without following symlinks. */
export async function removeConfinedRegularFileInPinnedDir(
  dir: PinnedConfinedDirectory,
  filename: string,
): Promise<boolean> {
  if (!isSafeSingleBasename(filename) || !(await dir.verifyStillConfined())) {
    throw new Error(`Bundle store directory failed confinement: ${filename}`);
  }
  const st = await dir.lstatEntry(filename);
  if (!st) return false;
  const expectedIdentity = isSingleLinkRegularFile(st)
    ? readEntryIdentity(st)
    : null;
  if (!expectedIdentity) {
    throw new Error(
      `Refusing to remove non-regular bundle store file: ${filename}`,
    );
  }
  const res = await removeConfinedEntryRecursive(dir, filename, {
    expectedIdentity,
    unlinkTopLevelSymlink: false,
  });
  if (res.aborted || res.skippedSymlink) {
    throw new Error(`Confined removal aborted for ${filename}`);
  }
  return res.removed;
}

/** Removes a single-link regular file under `home/<relSegments...>/<filename>`. */
export async function removeConfinedHomeFile(
  home: string,
  relSegments: readonly string[],
  filename: string,
): Promise<boolean> {
  const dir = await pinExistingConfinedHomeDir(home, relSegments);
  if (!dir) return false;
  try {
    return await removeConfinedRegularFileInPinnedDir(dir, filename);
  } finally {
    await dir.close();
  }
}

/** Reads a bounded single-link regular UTF-8 file from a verified directory. */
export async function readConfinedExternalText(
  filePath: string,
  maxBytes: number,
  label: string,
): Promise<string> {
  const resolved = path.resolve(filePath);
  const leaf = path.basename(resolved);
  const dir = await pinExistingConfinedDirectory(path.dirname(resolved));
  if (!dir) {
    throw new Error(`${label} parent directory failed confinement check`);
  }
  try {
    const res = await readRegularFileInPinnedDir(dir, leaf, maxBytes);
    if (!res.ok) {
      if (res.reason === "too_large") {
        throw new Error(`${label} exceeds maximum allowed size`);
      }
      throw new Error(`${label} is not a single-link regular file`);
    }
    return res.data.toString("utf8");
  } finally {
    await dir.close();
  }
}

/**
 * Atomically promotes a pending pointer file (`pending.json` or
 * `pending-shell-seed.json`) into `current.json` (backing up prior
 * `current.json` to `previous.json`) inside ONE pinned `<home>/state` dirfd.
 */
export async function promoteConfinedStatePointer(
  home: string,
  sourceFilename: "pending.json" | "pending-shell-seed.json",
  options?: {
    readonly expectedVersion?: string;
    readonly updateTimestamp?: boolean;
  },
): Promise<{
  readonly confirmed?: ReleasePointer;
  readonly previous?: ReleasePointer;
  readonly observedVersion?: string;
}> {
  const stateDir = await pinExistingConfinedHomeDir(home, ["state"]);
  if (!stateDir) return {};
  try {
    const srcRaw = await readConfinedTextFromPinnedDir(
      stateDir,
      sourceFilename,
      MAX_STORE_STATE_BYTES,
    );
    if (srcRaw === undefined) return {};
    const pending = parseReleasePointer(JSON.parse(srcRaw));
    if (
      options?.expectedVersion &&
      pending.appVersion !== options.expectedVersion
    ) {
      return { observedVersion: pending.appVersion };
    }
    const curRaw = await readConfinedTextFromPinnedDir(
      stateDir,
      "current.json",
      MAX_STORE_STATE_BYTES,
    );
    const previous =
      curRaw === undefined
        ? undefined
        : parseReleasePointer(JSON.parse(curRaw));
    if (previous && previous.appVersion !== pending.appVersion) {
      await writeJsonInPinnedDir(stateDir, "previous.json", previous);
    }
    const now = new Date().toISOString();
    const confirmed: ReleasePointer = {
      ...pending,
      ...(options?.updateTimestamp ? { updatedAt: now } : {}),
      confirmedAt: now,
    };
    await writeJsonInPinnedDir(stateDir, "current.json", confirmed);
    await removeConfinedRegularFileInPinnedDir(stateDir, sourceFilename);
    return { confirmed, ...(previous ? { previous } : {}) };
  } finally {
    await stateDir.close();
  }
}
