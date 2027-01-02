import fs, {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  readSync,
  type BigIntStats,
  type Dirent,
} from "node:fs";
import * as fsp from "node:fs/promises";

import {
  isCaseInsensitivePlatform,
  normalizePlatformPath,
} from "../local-models-storage.js";
import {
  CONTROL_CHAR_RE,
  isNotFoundErr as isNotFoundCode,
  isStrictDescendant as isStrictDescendantPath,
  isUnsafeFileStat as isUnsafeRegularFileStat,
  pathApiFor as pathApi,
  sameCanon as sameCanonPath,
} from "./git-hardening-config-parse.js";
import { STRICT_UTF8_DECODER } from "./git-hardening-policy.js";
import { validateStandaloneNestedDotGit } from "./git-hardening-submodule-validate.js";
import {
  hasWindowsAdsPath,
  isValidOpenedRegularFileIdentity,
  readConfinedRegularFileAsync,
} from "./workspace-path-guard.js";

export { isNotFoundCode, isUnsafeRegularFileStat };

export const MAX_ADMIN_DIR_ENTRIES = 1024;
export const MAX_REFTABLE_TABLES_LIST_BYTES = 64 * 1024;
export const MAX_REFTABLE_TABLES_LIST_ENTRIES = 4096;
export const MAX_WORKSPACE_CONTROL_SCAN_DEPTH = 64;
export const MAX_WORKSPACE_CONTROL_SCAN_DIRS = 32_768;
export const MAX_WORKSPACE_CONTROL_SCAN_ENTRIES = 500_000;
export const MAX_WORKSPACE_NESTED_DOT_GIT = 256;
export const NESTED_DOT_GIT_REJECTED_MESSAGE =
  "Refusing to run Git: nested .git entry failed repository confinement validation.";

export const MAX_LOOSE_OBJECTS_SCAN_ENTRIES = 65_536;
const MAX_LOOSE_OBJECTS_SCAN_DEPTH = 2;
const LOOSE_OBJECT_FANOUT_RE = /^[0-9a-fA-F]{2}$/u;
const DEFAULT_SYNC_POINTER_MAX_BYTES = 4096;
const REFTABLE_TABLE_BASENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.ref$/u;

export type MetadataCheckResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

export interface NestedDotGitEntry {
  readonly parentDir: string;
  readonly dotGitPath: string;
  readonly lstat: BigIntStats;
  readonly depth: number;
}

export interface WorkspaceControlScanOptions {
  readonly maxDepth?: number;
  readonly maxDirs?: number;
  readonly maxEntries?: number;
  readonly maxNestedDotGit?: number;
  readonly validateNestedDotGit?: (
    entry: NestedDotGitEntry,
  ) => Promise<MetadataCheckResult>;
}

function decodeStrictPointerBytes(bytes: Buffer): string | undefined {
  if (bytes.byteLength === 0 || bytes.includes(0)) return undefined;
  try {
    return STRICT_UTF8_DECODER.decode(bytes);
  } catch {
    return undefined;
  }
}

/**
 * Strips at most one trailing LF or CRLF from a single-line Git metadata
 * string without trimming whitespace, failing closed on NUL bytes, invalid
 * UTF-8 replacement chars, or any remaining CR/LF characters.
 */
export function parseStrictSingleLinePointerString(
  raw: string,
): string | undefined {
  if (raw.includes("\0") || raw.includes("\uFFFD")) return undefined;
  let line = raw;
  if (line.endsWith("\r\n")) line = line.slice(0, -2);
  else if (line.endsWith("\n")) line = line.slice(0, -1);
  if (line.includes("\r") || line.includes("\n")) return undefined;
  return line;
}

/**
 * Parses a single-line Git path pointer (`commondir`, `worktrees/<wt>/gitdir`,
 * or `HEAD`) strictly: strips at most one trailing LF/CRLF and rejects empty
 * lines, multi-line content, control characters, or leading/trailing
 * whitespace so TS validation never desyncs from `git`.
 */
export function parseStrictPathPointerString(
  raw: string | null | undefined,
): string | undefined {
  if (typeof raw !== "string") return undefined;
  const line = parseStrictSingleLinePointerString(raw);
  if (
    line === undefined ||
    line.length === 0 ||
    line !== line.trim() ||
    CONTROL_CHAR_RE.test(line)
  ) {
    return undefined;
  }
  return line;
}

export function parseStrictSingleLinePointerBytes(
  bytes: Buffer,
): string | undefined {
  const decoded = decodeStrictPointerBytes(bytes);
  return decoded === undefined
    ? undefined
    : parseStrictSingleLinePointerString(decoded);
}

export function parseStrictPathPointerBytes(bytes: Buffer): string | undefined {
  const decoded = decodeStrictPointerBytes(bytes);
  return decoded === undefined
    ? undefined
    : parseStrictPathPointerString(decoded);
}

/**
 * Parses a `.git` gitfile (`gitdir: <path>`) matching `git`'s
 * `read_gitfile_gently` prefix (`"gitdir: "`, strictly one ASCII space) and
 * rejecting multi-line content, control characters, or leading/trailing
 * whitespace on `<path>` (preventing trailing-space / double-space / tab
 * parser desync).
 */
export function parseStrictGitDirPointerString(
  raw: string | null | undefined,
): string | undefined {
  if (typeof raw !== "string") return undefined;
  const line = parseStrictSingleLinePointerString(raw);
  if (line === undefined || !line.startsWith("gitdir: ")) {
    return undefined;
  }
  const target = line.slice("gitdir: ".length);
  if (
    target.length === 0 ||
    target !== target.trim() ||
    CONTROL_CHAR_RE.test(target)
  ) {
    return undefined;
  }
  return target;
}

export function parseStrictGitDirPointerBytes(
  bytes: Buffer,
): string | undefined {
  const decoded = decodeStrictPointerBytes(bytes);
  return decoded === undefined
    ? undefined
    : parseStrictGitDirPointerString(decoded);
}

export async function readStrictPathPointerAsync(
  filePath: string,
  maxBytes: number,
): Promise<string | undefined> {
  const readRes = await readConfinedRegularFileAsync(filePath, maxBytes);
  if (!readRes.ok || readRes.sizeBytes > maxBytes) {
    return undefined;
  }
  return parseStrictPathPointerBytes(readRes.bytes);
}

export async function readStrictGitDirPointerAsync(
  filePath: string,
  maxBytes: number,
): Promise<string | undefined> {
  const readRes = await readConfinedRegularFileAsync(filePath, maxBytes);
  if (!readRes.ok || readRes.sizeBytes > maxBytes) {
    return undefined;
  }
  return parseStrictGitDirPointerBytes(readRes.bytes);
}

function readConfinedRegularFileBytesSync(
  filePath: string,
  maxBytes: number,
): Buffer | undefined {
  try {
    const preStat = lstatSync(filePath, { bigint: true });
    if (
      preStat.isSymbolicLink() ||
      isUnsafeRegularFileStat(preStat) ||
      preStat.size <= 0n ||
      preStat.size > BigInt(maxBytes)
    ) {
      return undefined;
    }
    const openFlags =
      fsConstants.O_RDONLY |
      (typeof fsConstants.O_NOFOLLOW === "number"
        ? fsConstants.O_NOFOLLOW
        : 0) |
      (typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0);
    const fd = fs.openSync(filePath, openFlags);
    try {
      const openedStat = fstatSync(fd, { bigint: true });
      if (
        !isValidOpenedRegularFileIdentity(preStat, openedStat) ||
        openedStat.size <= 0n ||
        openedStat.size > BigInt(maxBytes)
      ) {
        return undefined;
      }
      const size = Number(openedStat.size);
      const buf = Buffer.alloc(size);
      let offset = 0;
      while (offset < size) {
        const n = readSync(fd, buf, offset, size - offset, offset);
        if (n <= 0) break;
        offset += n;
      }
      return buf.subarray(0, offset);
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

export function readStrictPathPointerSync(
  filePath: string,
  maxBytes: number = DEFAULT_SYNC_POINTER_MAX_BYTES,
): string | undefined {
  const bytes = readConfinedRegularFileBytesSync(filePath, maxBytes);
  return bytes ? parseStrictPathPointerBytes(bytes) : undefined;
}

export function readStrictGitDirPointerSync(
  filePath: string,
  maxBytes: number = DEFAULT_SYNC_POINTER_MAX_BYTES,
): string | undefined {
  const bytes = readConfinedRegularFileBytesSync(filePath, maxBytes);
  return bytes ? parseStrictGitDirPointerBytes(bytes) : undefined;
}

/**
 * Non-blocking `lstat` check verifying an optional control file (when present)
 * is a non-symlink, single-link (`nlink === 1n`), regular file.
 */
export async function checkNonBlockingRegularOrAbsent(
  filePath: string,
  label: string,
): Promise<MetadataCheckResult> {
  let lst: BigIntStats;
  try {
    lst = await fsp.lstat(filePath, { bigint: true });
  } catch (error) {
    return isNotFoundCode(error)
      ? { ok: true }
      : {
          ok: false,
          reason: `Refusing to run Git: unable to inspect ${label}.`,
        };
  }
  if (lst.isSymbolicLink() || isUnsafeRegularFileStat(lst)) {
    return {
      ok: false,
      reason: `Refusing to run Git: ${label} must be a regular single-link non-symlink file.`,
    };
  }
  return { ok: true };
}

/**
 * Validates `<reftableDirReal>/tables.list` non-blockingly and enforces that
 * every listed entry is a strict single-segment `.ref` basename pointing to an
 * existing, single-link, non-symlink regular file directly inside
 * `reftableDirReal` (preventing `../` cross-repo leakage and FIFO DoS).
 */
export async function validateReftableTablesList(
  reftableDirReal: string,
  platform: NodeJS.Platform = process.platform,
): Promise<MetadataCheckResult> {
  const api = pathApi(platform);
  const normReftable = normalizePlatformPath(reftableDirReal, platform);
  const tablesListPath = api.join(normReftable, "tables.list");

  let listStat: BigIntStats;
  try {
    listStat = await fsp.lstat(tablesListPath, { bigint: true });
  } catch (error) {
    if (isNotFoundCode(error)) return { ok: true };
    return {
      ok: false,
      reason:
        "Refusing to run Git: unable to inspect git reftable/tables.list.",
    };
  }
  if (listStat.isSymbolicLink() || isUnsafeRegularFileStat(listStat)) {
    return {
      ok: false,
      reason:
        "Refusing to run Git: git reftable/tables.list must be a regular single-link non-symlink file.",
    };
  }
  if (listStat.size > BigInt(MAX_REFTABLE_TABLES_LIST_BYTES)) {
    return {
      ok: false,
      reason:
        "Refusing to run Git: git reftable/tables.list exceeds safe size limit.",
    };
  }

  const readRes = await readConfinedRegularFileAsync(
    tablesListPath,
    MAX_REFTABLE_TABLES_LIST_BYTES,
  );
  if (!readRes.ok || readRes.sizeBytes > MAX_REFTABLE_TABLES_LIST_BYTES) {
    return {
      ok: false,
      reason: "Refusing to run Git: unable to read git reftable/tables.list.",
    };
  }
  if (readRes.bytes.includes(0) || readRes.bytes.includes(13)) {
    return {
      ok: false,
      reason:
        "Refusing to run Git: git reftable/tables.list contains disallowed control bytes.",
    };
  }
  if (readRes.bytes.byteLength === 0) {
    return { ok: true };
  }

  let text: string;
  try {
    text = STRICT_UTF8_DECODER.decode(readRes.bytes);
  } catch {
    return {
      ok: false,
      reason:
        "Refusing to run Git: git reftable/tables.list is not valid UTF-8.",
    };
  }

  const body = text.endsWith("\n") ? text.slice(0, -1) : text;
  if (body.length === 0) {
    return {
      ok: false,
      reason:
        "Refusing to run Git: git reftable/tables.list contains a blank line.",
    };
  }
  const lines = body.split("\n");
  if (lines.length > MAX_REFTABLE_TABLES_LIST_ENTRIES) {
    return {
      ok: false,
      reason:
        "Refusing to run Git: git reftable/tables.list exceeded safe entry limit.",
    };
  }

  for (const line of lines) {
    if (
      line.length === 0 ||
      line !== line.trim() ||
      CONTROL_CHAR_RE.test(line) ||
      line.includes("..") ||
      hasWindowsAdsPath(line, platform) ||
      !REFTABLE_TABLE_BASENAME_RE.test(line)
    ) {
      return {
        ok: false,
        reason:
          "Refusing to run Git: git reftable/tables.list contains an invalid or traversal table entry.",
      };
    }
    const tablePath = api.join(normReftable, line);
    let tableStat: BigIntStats;
    try {
      tableStat = await fsp.lstat(tablePath, { bigint: true });
    } catch {
      return {
        ok: false,
        reason:
          "Refusing to run Git: git reftable/tables.list references a missing or unreadable table.",
      };
    }
    if (tableStat.isSymbolicLink() || isUnsafeRegularFileStat(tableStat)) {
      return {
        ok: false,
        reason:
          "Refusing to run Git: git reftable/tables.list references a symlink, hardlinked, or non-regular file.",
      };
    }
    let tableReal: string;
    try {
      tableReal = normalizePlatformPath(
        await fsp.realpath(tablePath),
        platform,
      );
    } catch {
      return {
        ok: false,
        reason:
          "Refusing to run Git: unable to resolve git reftable table file.",
      };
    }
    if (
      !isStrictDescendantPath(normReftable, tableReal, platform) ||
      !sameCanonPath(api.dirname(tableReal), normReftable, platform)
    ) {
      return {
        ok: false,
        reason:
          "Refusing to run Git: git reftable table escapes reftable directory.",
      };
    }
  }

  return { ok: true };
}

/**
 * Performs a bounded non-recursive directory scan of all direct entries under
 * `targetDirReal`: rejects any symlink entry (file or directory), enforces
 * single-link regular-file safety on every non-directory entry (blocking
 * hardlinks, FIFOs, sockets, and devices such as `sharedindex.*`, `shallow`,
 * `info/sparse-checkout`, `info/grafts`, `CHERRY_PICK_HEAD`, `REVERT_HEAD`),
 * and verifies every child stays strictly inside `baseReal`.
 */
export async function validateDirectoryDirectEntries(
  baseReal: string,
  targetDirReal: string,
  label: string,
  platform: NodeJS.Platform = process.platform,
  maxEntries: number = MAX_ADMIN_DIR_ENTRIES,
): Promise<MetadataCheckResult> {
  const api = pathApi(platform);
  const normBase = normalizePlatformPath(baseReal, platform);
  const normTarget = normalizePlatformPath(targetDirReal, platform);
  let entries: Dirent[];
  try {
    entries = await fsp.readdir(normTarget, { withFileTypes: true });
  } catch (error) {
    if (isNotFoundCode(error)) return { ok: true };
    return {
      ok: false,
      reason: `Refusing to run Git: unable to scan ${label}.`,
    };
  }
  if (entries.length > maxEntries) {
    return {
      ok: false,
      reason: `Refusing to run Git: ${label} exceeded safe inspection entry limit.`,
    };
  }

  for (const entry of entries) {
    const childPath = api.join(normTarget, entry.name);
    let lst: BigIntStats;
    try {
      lst = await fsp.lstat(childPath, { bigint: true });
    } catch (error) {
      if (isNotFoundCode(error)) continue;
      return {
        ok: false,
        reason: `Refusing to run Git: unable to inspect ${label} entry.`,
      };
    }
    if (lst.isSymbolicLink()) {
      return {
        ok: false,
        reason: `Refusing to run Git: symlink entry inside ${label} is not permitted.`,
      };
    }
    if (lst.isDirectory()) {
      const childReal = normalizePlatformPath(
        await fsp.realpath(childPath).catch(() => ""),
        platform,
      );
      if (
        !childReal ||
        !isStrictDescendantPath(normBase, childReal, platform)
      ) {
        return {
          ok: false,
          reason: `Refusing to run Git: directory inside ${label} escapes verified git directory.`,
        };
      }
      continue;
    }
    if (isUnsafeRegularFileStat(lst)) {
      return {
        ok: false,
        reason: `Refusing to run Git: ${label} contains a hardlinked or non-regular file.`,
      };
    }
    const childReal = normalizePlatformPath(
      await fsp.realpath(childPath).catch(() => ""),
      platform,
    );
    if (!childReal || !isStrictDescendantPath(normBase, childReal, platform)) {
      return {
        ok: false,
        reason: `Refusing to run Git: file inside ${label} escapes verified git directory.`,
      };
    }
  }
  return { ok: true };
}

async function inspectNestedDotGitEntry(
  normRoot: string,
  parentDir: string,
  childPath: string,
  depth: number,
  platform: NodeJS.Platform,
  validateNested?: WorkspaceControlScanOptions["validateNestedDotGit"],
): Promise<{ readonly ok: boolean; readonly isDir: boolean }> {
  const lst = await fsp.lstat(childPath, { bigint: true }).catch(() => null);
  if (
    !lst ||
    lst.isSymbolicLink() ||
    (!lst.isFile() && !lst.isDirectory()) ||
    (lst.isFile() && isUnsafeRegularFileStat(lst))
  ) {
    return { ok: false, isDir: false };
  }
  const ok = validateNested
    ? (
        await validateNested({
          parentDir,
          dotGitPath: childPath,
          lstat: lst,
          depth,
        })
      ).ok
    : await validateStandaloneNestedDotGit(
        normRoot,
        parentDir,
        childPath,
        lst,
        platform,
        readStrictGitDirPointerAsync,
      );
  return { ok, isDir: lst.isDirectory() };
}

/**
 * Bounded non-symlink workspace scan verifying `.gitignore`/`.gitattributes`
 * and intercepting every nested `.git`/`.GIT` fail-closed before symlink skip.
 */
export async function validateWorkspaceGitControlFiles(
  repoRootReal: string,
  platform: NodeJS.Platform = process.platform,
  options?: WorkspaceControlScanOptions,
): Promise<MetadataCheckResult> {
  const api = pathApi(platform);
  const normRoot = normalizePlatformPath(repoRootReal, platform);
  const maxDepth = options?.maxDepth ?? MAX_WORKSPACE_CONTROL_SCAN_DEPTH;
  const maxDirs = options?.maxDirs ?? MAX_WORKSPACE_CONTROL_SCAN_DIRS;
  const maxEntries = options?.maxEntries ?? MAX_WORKSPACE_CONTROL_SCAN_ENTRIES;
  const maxNested = options?.maxNestedDotGit ?? MAX_WORKSPACE_NESTED_DOT_GIT;
  const foldCase = isCaseInsensitivePlatform(platform);

  for (const name of [".gitattributes", ".gitignore"] as const) {
    const res = await checkNonBlockingRegularOrAbsent(
      api.join(normRoot, name),
      name,
    );
    if (!res.ok) return res;
  }

  const failScan = (reason: string): MetadataCheckResult => ({
    ok: false,
    reason,
  });
  const stack: { readonly dir: string; readonly depth: number }[] = [
    { dir: normRoot, depth: 0 },
  ];
  let visitedDirs = 0;
  let visitedEntries = 0;
  let nestedCount = 0;

  while (stack.length > 0) {
    const current = stack.pop()!;
    if (++visitedDirs > maxDirs) {
      return failScan(
        "Refusing to run Git: workspace git control-file scan exceeded safe directory limit.",
      );
    }

    let entries: Dirent[];
    try {
      entries = await fsp.readdir(current.dir, { withFileTypes: true });
    } catch (error) {
      if (isNotFoundCode(error)) continue;
      return failScan(
        "Refusing to run Git: unable to scan workspace directory for git control files.",
      );
    }

    for (const entry of entries) {
      if (++visitedEntries > maxEntries) {
        return failScan(
          "Refusing to run Git: workspace git control-file scan exceeded safe entry limit.",
        );
      }

      const lowerName = entry.name.toLowerCase();
      const childPath = api.join(current.dir, entry.name);
      if (lowerName === ".git") {
        if (current.depth === 0 && entry.name === ".git") continue;
        if (current.depth === 0) {
          const [a, b] = await Promise.all([
            fsp
              .lstat(api.join(normRoot, ".git"), { bigint: true })
              .catch(() => null),
            fsp.lstat(childPath, { bigint: true }).catch(() => null),
          ]);
          const aIno = a ? BigInt.asUintN(64, a.ino) : 0n;
          if (
            a &&
            b &&
            a.dev >= 0n &&
            a.dev === b.dev &&
            aIno !== 0n &&
            aIno === BigInt.asUintN(64, b.ino)
          ) {
            continue;
          }
        }
        if (++nestedCount > maxNested) {
          return failScan(NESTED_DOT_GIT_REJECTED_MESSAGE);
        }
        const checked = await inspectNestedDotGitEntry(
          normRoot,
          current.dir,
          childPath,
          current.depth + 1,
          platform,
          options?.validateNestedDotGit,
        );
        if (!checked.ok) return failScan(NESTED_DOT_GIT_REJECTED_MESSAGE);
        if (checked.isDir) {
          if (current.depth + 1 > maxDepth) {
            return failScan(
              "Refusing to run Git: workspace git control-file scan exceeded safe directory depth limit.",
            );
          }
          stack.push({ dir: childPath, depth: current.depth + 1 });
        }
        continue;
      }

      const folded = foldCase ? lowerName : entry.name;
      if (folded === ".gitignore" || folded === ".gitattributes") {
        const checked = await checkNonBlockingRegularOrAbsent(
          childPath,
          folded,
        );
        if (!checked.ok) return checked;
        continue;
      }

      if (entry.isSymbolicLink()) continue;

      let isDir = entry.isDirectory();
      if (
        !isDir &&
        !entry.isFile() &&
        !entry.isFIFO() &&
        !entry.isSocket() &&
        !entry.isBlockDevice() &&
        !entry.isCharacterDevice()
      ) {
        let lst: BigIntStats;
        try {
          lst = await fsp.lstat(childPath, { bigint: true });
        } catch (error) {
          if (isNotFoundCode(error)) continue;
          return failScan(
            "Refusing to run Git: unable to inspect workspace entry for git control files.",
          );
        }
        if (lst.isSymbolicLink()) continue;
        isDir = lst.isDirectory();
      }

      if (isDir) {
        if (current.depth + 1 > maxDepth) {
          return failScan(
            "Refusing to run Git: workspace git control-file scan exceeded safe directory depth limit.",
          );
        }
        let dirStat: BigIntStats;
        try {
          dirStat = await fsp.lstat(childPath, { bigint: true });
        } catch (error) {
          if (isNotFoundCode(error)) continue;
          return failScan(
            "Refusing to run Git: unable to inspect workspace subdirectory for git control files.",
          );
        }
        if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;
        stack.push({ dir: childPath, depth: current.depth + 1 });
      }
    }
  }

  return { ok: true };
}

/**
 * Bounded recursive subtree scan enforcing zero symlinks, single-link regular
 * files, depth/entry caps, and strict canonical containment inside `baseReal`.
 */
export async function validateContainedSubtreeFiles(
  baseReal: string,
  dirReal: string,
  label: string,
  platform: NodeJS.Platform,
  maxDepth: number,
  maxEntries: number,
  counter?: { visited: number },
): Promise<MetadataCheckResult> {
  const api = pathApi(platform);
  const stack: { readonly dir: string; readonly depth: number }[] = [
    { dir: dirReal, depth: 0 },
  ];
  const state = counter ?? { visited: 0 };

  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries: Dirent[];
    try {
      entries = await fsp.readdir(current.dir, { withFileTypes: true });
    } catch (error) {
      if (isNotFoundCode(error)) continue;
      return {
        ok: false,
        reason: `Refusing to run Git: unable to scan ${label}.`,
      };
    }
    for (const entry of entries) {
      state.visited += 1;
      if (state.visited > maxEntries) {
        return {
          ok: false,
          reason: `Refusing to run Git: ${label} exceeded safe inspection entry limit.`,
        };
      }
      const childPath = api.join(current.dir, entry.name);
      let lst: BigIntStats;
      try {
        lst = await fsp.lstat(childPath, { bigint: true });
      } catch (error) {
        if (isNotFoundCode(error)) continue;
        return {
          ok: false,
          reason: `Refusing to run Git: unable to inspect ${label} entry.`,
        };
      }
      if (lst.isSymbolicLink()) {
        return {
          ok: false,
          reason: `Refusing to run Git: symlink entry inside ${label} is not permitted.`,
        };
      }
      if (lst.isDirectory()) {
        if (current.depth + 1 > maxDepth) {
          return {
            ok: false,
            reason: `Refusing to run Git: ${label} exceeded safe directory depth limit.`,
          };
        }
        const childReal = normalizePlatformPath(
          await fsp.realpath(childPath).catch(() => ""),
          platform,
        );
        if (
          !childReal ||
          !isStrictDescendantPath(baseReal, childReal, platform)
        ) {
          return {
            ok: false,
            reason: `Refusing to run Git: directory inside ${label} escapes git directory.`,
          };
        }
        stack.push({ dir: childReal, depth: current.depth + 1 });
        continue;
      }
      if (isUnsafeRegularFileStat(lst)) {
        return {
          ok: false,
          reason: `Refusing to run Git: ${label} contains a hardlinked or non-regular file.`,
        };
      }
    }
  }
  return { ok: true };
}

/**
 * Bounded validation of `<gitDir>/objects` loose fan-out directories and direct
 * entries (skipping `pack` and `info`, which are validated separately).
 */
export async function validateObjectsSubtree(
  dirReal: string,
  objectsDirReal: string,
  platform: NodeJS.Platform,
  maxLooseEntries: number,
): Promise<MetadataCheckResult> {
  const api = pathApi(platform);
  let objEntries: Dirent[];
  try {
    objEntries = await fsp.readdir(objectsDirReal, { withFileTypes: true });
  } catch (error) {
    if (isNotFoundCode(error)) return { ok: true };
    return {
      ok: false,
      reason: "Refusing to run Git: unable to scan git objects.",
    };
  }
  if (objEntries.length > 512) {
    return {
      ok: false,
      reason:
        "Refusing to run Git: git objects top-level exceeded safe entry limit.",
    };
  }
  const looseCounter = { visited: 0 };
  for (const entry of objEntries) {
    const childPath = api.join(objectsDirReal, entry.name);
    let lst: BigIntStats;
    try {
      lst = await fsp.lstat(childPath, { bigint: true });
    } catch (error) {
      if (isNotFoundCode(error)) continue;
      return {
        ok: false,
        reason: "Refusing to run Git: unable to inspect git objects entry.",
      };
    }
    if (lst.isSymbolicLink()) {
      return {
        ok: false,
        reason:
          "Refusing to run Git: symlink entry inside git objects is not permitted.",
      };
    }
    if (lst.isDirectory()) {
      const folded = isCaseInsensitivePlatform(platform)
        ? entry.name.toLowerCase()
        : entry.name;
      if (folded === "pack" || folded === "info") continue;
      const childReal = normalizePlatformPath(
        await fsp.realpath(childPath).catch(() => ""),
        platform,
      );
      if (
        !childReal ||
        !isStrictDescendantPath(objectsDirReal, childReal, platform) ||
        !isStrictDescendantPath(dirReal, childReal, platform)
      ) {
        return {
          ok: false,
          reason:
            "Refusing to run Git: directory inside git objects escapes git directory.",
        };
      }
      const maxDepth = LOOSE_OBJECT_FANOUT_RE.test(entry.name)
        ? 0
        : MAX_LOOSE_OBJECTS_SCAN_DEPTH;
      const walked = await validateContainedSubtreeFiles(
        dirReal,
        childReal,
        "git objects",
        platform,
        maxDepth,
        maxLooseEntries,
        looseCounter,
      );
      if (!walked.ok) return walked;
      continue;
    }
    looseCounter.visited += 1;
    if (looseCounter.visited > maxLooseEntries) {
      return {
        ok: false,
        reason:
          "Refusing to run Git: git objects exceeded safe inspection entry limit.",
      };
    }
    if (isUnsafeRegularFileStat(lst)) {
      return {
        ok: false,
        reason:
          "Refusing to run Git: git objects contains a hardlinked or non-regular file.",
      };
    }
  }
  return { ok: true };
}
