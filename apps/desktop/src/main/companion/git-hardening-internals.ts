import type { BigIntStats, Dirent } from "node:fs";
import * as fsp from "node:fs/promises";
import path from "node:path";

import {
  isAbsolutePlatformPath,
  isCaseInsensitivePlatform,
  isPathWithinRoot,
  isWindowsDeviceNamespacePath,
  normalizePlatformPath,
} from "../local-models-storage.js";
import { normalizeWorkspacePath } from "../workspace-grants.js";
import { CONTROL_CHAR_RE } from "./git-hardening-config-parse.js";
import { UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE } from "./git-hardening-policy.js";
import {
  hasWindowsAdsPath,
  isHardlinkedRegularFile,
  isValidPreOpenRegularFileIdentity,
  readConfinedRegularFileAsync,
} from "./workspace-path-guard.js";

const MAX_ALTERNATES_FILE_BYTES = 64 * 1024;
export const MAX_INTERNAL_POINTER_BYTES = 4096;
const MAX_REFS_SCAN_DEPTH = 16;
const MAX_REFS_SCAN_ENTRIES = 8192;
const MAX_PACK_SCAN_DEPTH = 2;
const MAX_PACK_SCAN_ENTRIES = 4096;
const MAX_REFTABLE_SCAN_DEPTH = 0;
const MAX_REFTABLE_SCAN_ENTRIES = 4096;
const MAX_LOOSE_OBJECTS_SCAN_DEPTH = 2;
export const MAX_LOOSE_OBJECTS_SCAN_ENTRIES = 65_536;
export const MAX_WORKTREES_SCAN_ENTRIES = 1024;
const LOOSE_OBJECT_FANOUT_RE = /^[0-9a-fA-F]{2}$/u;

export interface GitInternalsFailure {
  readonly ok: false;
  readonly reason: string;
}

export type GitInternalsCheckResult =
  | { readonly ok: true }
  | GitInternalsFailure;

export interface ValidateGitDirInternalsOptions {
  readonly allowedAlternateObjectDirs?: readonly string[];
  readonly maxLooseObjectEntries?: number;
}

const INTERNAL_OPTIONAL_DIRS: readonly (readonly string[])[] = [
  ["objects"],
  ["objects", "pack"],
  ["objects", "info"],
  ["refs"],
  ["refs", "tags"],
  ["reftable"],
  ["info"],
  ["worktrees"],
  ["hooks"],
  ["logs"],
  ["modules"],
];

const INTERNAL_CRITICAL_FILES: readonly {
  readonly segments: readonly string[];
  readonly label: string;
  readonly customFailReason?: string;
}[] = [
  { segments: ["HEAD"], label: "git HEAD" },
  { segments: ["index"], label: "git index" },
  { segments: ["packed-refs"], label: "git packed-refs" },
  {
    segments: ["config"],
    label: "git config",
    customFailReason: UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE,
  },
  {
    segments: ["config.worktree"],
    label: "git config.worktree",
    customFailReason: UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE,
  },
  { segments: ["info", "exclude"], label: "git info/exclude" },
  { segments: ["info", "attributes"], label: "git info/attributes" },
  { segments: ["info", "refs"], label: "git info/refs" },
  { segments: ["objects", "info", "packs"], label: "git objects/info/packs" },
];

const WORKTREE_ADMIN_FILES: readonly string[] = [
  "gitdir",
  "commondir",
  "HEAD",
  "index",
  "config.worktree",
  "locked",
];

export function pathApiFor(platform: NodeJS.Platform): typeof path.posix {
  return platform === "win32" ? path.win32 : path.posix;
}

export function sameCanon(
  left: string,
  right: string,
  platform: NodeJS.Platform,
): boolean {
  const normLeft = normalizeWorkspacePath(left, platform);
  const normRight = normalizeWorkspacePath(right, platform);
  return isCaseInsensitivePlatform(platform)
    ? normLeft.toLowerCase() === normRight.toLowerCase()
    : normLeft === normRight;
}

export function isStrictDescendant(
  rootReal: string,
  candidateReal: string,
  platform: NodeJS.Platform,
): boolean {
  return (
    isPathWithinRoot(rootReal, candidateReal, platform) &&
    !sameCanon(rootReal, candidateReal, platform)
  );
}

export function isMalformedInternalLiteral(
  raw: string,
  platform: NodeJS.Platform,
): boolean {
  return (
    !raw ||
    raw.length > MAX_INTERNAL_POINTER_BYTES ||
    CONTROL_CHAR_RE.test(raw) ||
    hasWindowsAdsPath(raw, platform) ||
    (platform === "win32" && isWindowsDeviceNamespacePath(raw))
  );
}

export function failInternal(reason: string): GitInternalsFailure {
  return { ok: false, reason };
}

function isUnsafeRegularFileStat(lst: BigIntStats): boolean {
  return (
    lst.isFIFO() ||
    lst.isSocket() ||
    lst.isBlockDevice() ||
    lst.isCharacterDevice() ||
    !lst.isFile() ||
    isHardlinkedRegularFile(lst) ||
    !isValidPreOpenRegularFileIdentity(lst)
  );
}

function isNotFoundCode(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

export function dedupeDirs(
  dirs: readonly (string | undefined)[],
  platform: NodeJS.Platform,
): string[] {
  const out: string[] = [];
  for (const dir of dirs) {
    if (!dir) continue;
    const norm = normalizePlatformPath(dir, platform);
    if (!out.some((existing) => sameCanon(existing, norm, platform))) {
      out.push(norm);
    }
  }
  return out;
}

export async function readTrimmedPointer(
  filePath: string,
): Promise<string | undefined> {
  const readRes = await readConfinedRegularFileAsync(
    filePath,
    MAX_INTERNAL_POINTER_BYTES,
  );
  if (!readRes.ok || readRes.sizeBytes > MAX_INTERNAL_POINTER_BYTES) {
    return undefined;
  }
  return readRes.bytes
    .toString("utf8")
    .replace(/\r?\n$/u, "")
    .trim();
}

/**
 * Verifies every segment under `baseReal` is a real non-symlink directory whose
 * canonical `realpath` stays strictly inside `baseReal`.
 */
export async function isContainedRealDirectory(
  baseReal: string,
  relSegments: readonly string[],
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  const checked = await checkContainedOptionalDirectory(
    baseReal,
    relSegments,
    relSegments.join("/"),
    platform,
  );
  return checked.ok && checked.present;
}

export async function checkContainedOptionalDirectory(
  baseReal: string,
  relSegments: readonly string[],
  label: string,
  platform: NodeJS.Platform,
): Promise<
  | { readonly ok: true; readonly present: false }
  | { readonly ok: true; readonly present: true; readonly dirReal: string }
  | GitInternalsFailure
> {
  const pathApi = pathApiFor(platform);
  const normBase = normalizePlatformPath(baseReal, platform);
  let cur = normBase;
  for (const seg of relSegments) {
    cur = pathApi.join(cur, seg);
    let lst: BigIntStats;
    try {
      lst = await fsp.lstat(cur, { bigint: true });
    } catch (error) {
      if (isNotFoundCode(error)) return { ok: true, present: false };
      return failInternal(`Refusing to run Git: unable to inspect ${label}.`);
    }
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      return failInternal(
        `Refusing to run Git: ${label} must be a real non-symlink directory.`,
      );
    }
  }
  let dirReal: string;
  try {
    dirReal = normalizePlatformPath(await fsp.realpath(cur), platform);
  } catch (error) {
    if (isNotFoundCode(error)) return { ok: true, present: false };
    return failInternal(`Refusing to run Git: unable to resolve ${label}.`);
  }
  if (!isStrictDescendant(normBase, dirReal, platform)) {
    return failInternal(
      `Refusing to run Git: ${label} escapes the verified git directory.`,
    );
  }
  return { ok: true, present: true, dirReal };
}

/**
 * Verifies an optional file under `baseReal` (if present) is a regular,
 * single-link (`nlink === 1n`), non-symlink, non-FIFO file with no symlink
 * parent segments and `realpath` strictly inside `baseReal`.
 */
export async function checkContainedOptionalRegularFile(
  baseReal: string,
  relSegments: readonly string[],
  label: string,
  platform: NodeJS.Platform = process.platform,
  customFailReason?: string,
): Promise<
  | { readonly ok: true; readonly present: false }
  | { readonly ok: true; readonly present: true; readonly fileReal: string }
  | GitInternalsFailure
> {
  const pathApi = pathApiFor(platform);
  const normBase = normalizePlatformPath(baseReal, platform);
  const reject = (defaultMsg: string): GitInternalsFailure =>
    failInternal(customFailReason ?? defaultMsg);

  let cur = normBase;
  for (let i = 0; i < relSegments.length - 1; i += 1) {
    cur = pathApi.join(cur, relSegments[i]!);
    let dirStat: BigIntStats;
    try {
      dirStat = await fsp.lstat(cur, { bigint: true });
    } catch (error) {
      if (isNotFoundCode(error)) return { ok: true, present: false };
      return reject(`Refusing to run Git: unable to inspect ${label}.`);
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return reject(
        `Refusing to run Git: ${label} parent must be a real non-symlink directory.`,
      );
    }
  }

  cur = pathApi.join(cur, relSegments[relSegments.length - 1]!);
  let lst: BigIntStats;
  try {
    lst = await fsp.lstat(cur, { bigint: true });
  } catch (error) {
    if (isNotFoundCode(error)) return { ok: true, present: false };
    return reject(`Refusing to run Git: unable to inspect ${label}.`);
  }
  if (lst.isSymbolicLink()) {
    const resolvedTarget = await fsp
      .realpath(cur)
      .then((r) => normalizePlatformPath(r, platform))
      .catch(() => "");
    if (
      resolvedTarget &&
      !isStrictDescendant(normBase, resolvedTarget, platform)
    ) {
      return reject(
        `Refusing to run Git: ${label} symlink escapes the verified git directory.`,
      );
    }
    return reject(
      `Refusing to run Git: ${label} must be a regular single-link non-symlink file.`,
    );
  }
  if (isUnsafeRegularFileStat(lst)) {
    return reject(
      `Refusing to run Git: ${label} must be a regular single-link non-symlink file.`,
    );
  }
  let fileReal: string;
  try {
    fileReal = normalizePlatformPath(await fsp.realpath(cur), platform);
  } catch {
    return reject(`Refusing to run Git: unable to resolve ${label}.`);
  }
  if (!isStrictDescendant(normBase, fileReal, platform)) {
    return reject(
      `Refusing to run Git: ${label} escapes the verified git directory.`,
    );
  }
  return { ok: true, present: true, fileReal };
}

async function validateContainedSubtreeFiles(
  baseReal: string,
  dirReal: string,
  label: string,
  platform: NodeJS.Platform,
  maxDepth: number,
  maxEntries: number,
  counter?: { visited: number },
): Promise<GitInternalsCheckResult> {
  const pathApi = pathApiFor(platform);
  const stack: { readonly dir: string; readonly depth: number }[] = [
    { dir: dirReal, depth: 0 },
  ];
  const state = counter ?? { visited: 0 };

  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = await fsp.readdir(current.dir, { withFileTypes: true });
    } catch (error) {
      if (isNotFoundCode(error)) continue;
      return failInternal(`Refusing to run Git: unable to scan ${label}.`);
    }
    for (const entry of entries) {
      state.visited += 1;
      if (state.visited > maxEntries) {
        return failInternal(
          `Refusing to run Git: ${label} exceeded safe inspection entry limit.`,
        );
      }
      const childPath = pathApi.join(current.dir, entry.name);
      let lst: BigIntStats;
      try {
        lst = await fsp.lstat(childPath, { bigint: true });
      } catch (error) {
        if (isNotFoundCode(error)) continue;
        return failInternal(
          `Refusing to run Git: unable to inspect ${label} entry.`,
        );
      }
      if (lst.isSymbolicLink()) {
        return failInternal(
          `Refusing to run Git: symlink entry inside ${label} is not permitted.`,
        );
      }
      if (lst.isDirectory()) {
        if (current.depth + 1 > maxDepth) {
          return failInternal(
            `Refusing to run Git: ${label} exceeded safe directory depth limit.`,
          );
        }
        const childReal = normalizePlatformPath(
          await fsp.realpath(childPath).catch(() => ""),
          platform,
        );
        if (!childReal || !isStrictDescendant(baseReal, childReal, platform)) {
          return failInternal(
            `Refusing to run Git: directory inside ${label} escapes git directory.`,
          );
        }
        stack.push({ dir: childReal, depth: current.depth + 1 });
        continue;
      }
      if (isUnsafeRegularFileStat(lst)) {
        return failInternal(
          `Refusing to run Git: ${label} contains a hardlinked or non-regular file.`,
        );
      }
    }
  }
  return { ok: true };
}

async function validateRefsHeadsEntry(
  dirReal: string,
  refsDirReal: string,
  allowReftableStubFile: boolean,
  platform: NodeJS.Platform,
): Promise<GitInternalsCheckResult> {
  const pathApi = pathApiFor(platform);
  const headsPath = pathApi.join(refsDirReal, "heads");
  let lst: BigIntStats;
  try {
    lst = await fsp.lstat(headsPath, { bigint: true });
  } catch (error) {
    if (isNotFoundCode(error)) return { ok: true };
    return failInternal(
      "Refusing to run Git: unable to inspect git refs/heads.",
    );
  }
  if (lst.isSymbolicLink()) {
    return failInternal(
      "Refusing to run Git: git refs/heads must be a real non-symlink directory.",
    );
  }
  if (lst.isDirectory()) {
    const dirCheck = await checkContainedOptionalDirectory(
      dirReal,
      ["refs", "heads"],
      "git refs/heads",
      platform,
    );
    return dirCheck.ok ? { ok: true } : dirCheck;
  }
  if (!allowReftableStubFile) {
    return failInternal(
      "Refusing to run Git: git refs/heads must be a real non-symlink directory.",
    );
  }
  const fileCheck = await checkContainedOptionalRegularFile(
    dirReal,
    ["refs", "heads"],
    "git refs/heads",
    platform,
  );
  if (!fileCheck.ok) return fileCheck;
  if (lst.size > BigInt(MAX_INTERNAL_POINTER_BYTES)) {
    return failInternal(
      "Refusing to run Git: git refs/heads reftable placeholder exceeds safe size limit.",
    );
  }
  return { ok: true };
}

async function validateObjectsSubtree(
  dirReal: string,
  objectsDirReal: string,
  platform: NodeJS.Platform,
  maxLooseEntries: number,
): Promise<GitInternalsCheckResult> {
  const pathApi = pathApiFor(platform);
  let objEntries: Dirent[];
  try {
    objEntries = await fsp.readdir(objectsDirReal, { withFileTypes: true });
  } catch (error) {
    if (isNotFoundCode(error)) return { ok: true };
    return failInternal("Refusing to run Git: unable to scan git objects.");
  }
  if (objEntries.length > 512) {
    return failInternal(
      "Refusing to run Git: git objects top-level exceeded safe entry limit.",
    );
  }
  const looseCounter = { visited: 0 };
  for (const entry of objEntries) {
    const childPath = pathApi.join(objectsDirReal, entry.name);
    let lst: BigIntStats;
    try {
      lst = await fsp.lstat(childPath, { bigint: true });
    } catch (error) {
      if (isNotFoundCode(error)) continue;
      return failInternal(
        "Refusing to run Git: unable to inspect git objects entry.",
      );
    }
    if (lst.isSymbolicLink()) {
      return failInternal(
        "Refusing to run Git: symlink entry inside git objects is not permitted.",
      );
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
        !isStrictDescendant(objectsDirReal, childReal, platform) ||
        !isStrictDescendant(dirReal, childReal, platform)
      ) {
        return failInternal(
          "Refusing to run Git: directory inside git objects escapes git directory.",
        );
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
      return failInternal(
        "Refusing to run Git: git objects exceeded safe inspection entry limit.",
      );
    }
    if (isUnsafeRegularFileStat(lst)) {
      return failInternal(
        "Refusing to run Git: git objects contains a hardlinked or non-regular file.",
      );
    }
  }
  return { ok: true };
}

async function validateWorktreesSubdir(
  dirReal: string,
  commonDirReal: string,
  platform: NodeJS.Platform,
): Promise<GitInternalsCheckResult> {
  const wtDirCheck = await checkContainedOptionalDirectory(
    dirReal,
    ["worktrees"],
    "git worktrees",
    platform,
  );
  if (!wtDirCheck.ok) return wtDirCheck;
  if (!wtDirCheck.present) return { ok: true };

  const pathApi = pathApiFor(platform);
  let entries;
  try {
    entries = await fsp.readdir(wtDirCheck.dirReal, { withFileTypes: true });
  } catch (error) {
    if (isNotFoundCode(error)) return { ok: true };
    return failInternal(
      "Refusing to run Git: unable to inspect git worktrees.",
    );
  }
  if (entries.length > MAX_WORKTREES_SCAN_ENTRIES) {
    return failInternal(
      "Refusing to run Git: git worktrees exceeded safe inspection limit.",
    );
  }

  for (const entry of entries) {
    const childPath = pathApi.join(wtDirCheck.dirReal, entry.name);
    let lst: BigIntStats;
    try {
      lst = await fsp.lstat(childPath, { bigint: true });
    } catch (error) {
      if (isNotFoundCode(error)) continue;
      return failInternal(
        "Refusing to run Git: unable to inspect git worktree admin entry.",
      );
    }
    if (lst.isSymbolicLink()) {
      return failInternal(
        "Refusing to run Git: symlink entry inside git worktrees is not permitted.",
      );
    }
    if (lst.isFile()) {
      if (
        isHardlinkedRegularFile(lst) ||
        !isValidPreOpenRegularFileIdentity(lst)
      ) {
        return failInternal(
          "Refusing to run Git: hardlinked file inside git worktrees is not permitted.",
        );
      }
      continue;
    }
    if (!lst.isDirectory()) {
      return failInternal(
        "Refusing to run Git: non-directory entry inside git worktrees is not permitted.",
      );
    }

    let adminReal: string;
    try {
      adminReal = normalizePlatformPath(
        await fsp.realpath(childPath),
        platform,
      );
    } catch {
      return failInternal(
        "Refusing to run Git: unable to resolve git worktree admin directory.",
      );
    }
    if (!isStrictDescendant(wtDirCheck.dirReal, adminReal, platform)) {
      return failInternal(
        "Refusing to run Git: git worktree admin directory escapes git worktrees.",
      );
    }

    for (const file of WORKTREE_ADMIN_FILES) {
      const checked = await checkContainedOptionalRegularFile(
        adminReal,
        [file],
        `git worktree ${file}`,
        platform,
      );
      if (!checked.ok) return checked;
      if (checked.present && file === "commondir") {
        const rawCommon = await readTrimmedPointer(checked.fileReal);
        if (
          rawCommon === undefined ||
          isMalformedInternalLiteral(rawCommon, platform)
        ) {
          return failInternal(
            "Refusing to run Git: git worktree commondir pointer is invalid.",
          );
        }
        const resolvedCommon = isAbsolutePlatformPath(rawCommon, platform)
          ? rawCommon
          : pathApi.resolve(adminReal, rawCommon);
        let targetCommonReal: string;
        try {
          targetCommonReal = normalizePlatformPath(
            await fsp.realpath(resolvedCommon),
            platform,
          );
        } catch {
          return failInternal(
            "Refusing to run Git: git worktree commondir target cannot be resolved.",
          );
        }
        if (!sameCanon(targetCommonReal, commonDirReal, platform)) {
          return failInternal(
            "Refusing to run Git: git worktree commondir escapes verified repository common gitdir.",
          );
        }
      }
      if (checked.present && file === "gitdir") {
        const rawGitdir = await readTrimmedPointer(checked.fileReal);
        if (
          rawGitdir === undefined ||
          isMalformedInternalLiteral(rawGitdir, platform)
        ) {
          return failInternal(
            "Refusing to run Git: git worktree gitdir pointer is invalid.",
          );
        }
      }
    }

    for (const sub of ["logs", "refs", "reftable"] as const) {
      const subCheck = await checkContainedOptionalDirectory(
        adminReal,
        [sub],
        `git worktree ${sub}`,
        platform,
      );
      if (!subCheck.ok) return subCheck;
      if (subCheck.present && sub === "refs") {
        const walked = await validateContainedSubtreeFiles(
          adminReal,
          subCheck.dirReal,
          "git worktree refs",
          platform,
          MAX_REFS_SCAN_DEPTH,
          MAX_REFS_SCAN_ENTRIES,
        );
        if (!walked.ok) return walked;
      } else if (subCheck.present && sub === "reftable") {
        const walked = await validateContainedSubtreeFiles(
          adminReal,
          subCheck.dirReal,
          "git worktree reftable",
          platform,
          MAX_REFTABLE_SCAN_DEPTH,
          MAX_REFTABLE_SCAN_ENTRIES,
        );
        if (!walked.ok) return walked;
      }
    }
  }
  return { ok: true };
}

async function validateAlternatesFiles(
  dirReal: string,
  allowedAlternateObjectDirs: readonly string[],
  platform: NodeJS.Platform,
): Promise<GitInternalsCheckResult> {
  const pathApi = pathApiFor(platform);
  const altCheck = await checkContainedOptionalRegularFile(
    dirReal,
    ["objects", "info", "alternates"],
    "git objects/info/alternates",
    platform,
  );
  if (!altCheck.ok) return altCheck;

  if (altCheck.present) {
    const readRes = await readConfinedRegularFileAsync(
      altCheck.fileReal,
      MAX_ALTERNATES_FILE_BYTES,
    );
    if (!readRes.ok || readRes.sizeBytes > MAX_ALTERNATES_FILE_BYTES) {
      return failInternal(
        "Refusing to run Git: unable to verify git objects/info/alternates.",
      );
    }
    if (readRes.bytes.includes(0)) {
      return failInternal(
        "Refusing to run Git: git objects/info/alternates contains NUL bytes.",
      );
    }
    const objectsDirReal = normalizePlatformPath(
      pathApi.join(dirReal, "objects"),
      platform,
    );
    const text = readRes.bytes.toString("utf8");
    for (const rawLine of text.split("\n")) {
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (line.length === 0 || line.startsWith("#")) continue;
      if (
        line.startsWith('"') ||
        isMalformedInternalLiteral(line, platform) ||
        line.includes("\uFFFD")
      ) {
        return failInternal(
          "Refusing to run Git: git objects/info/alternates contains an invalid entry.",
        );
      }
      const candidate = isAbsolutePlatformPath(line, platform)
        ? line
        : pathApi.resolve(objectsDirReal, line);
      let candidateLstat: BigIntStats;
      let targetReal: string;
      try {
        candidateLstat = await fsp.lstat(candidate, { bigint: true });
        if (candidateLstat.isSymbolicLink() || !candidateLstat.isDirectory()) {
          return failInternal(
            "Refusing to run Git: git objects/info/alternates target must be a real directory.",
          );
        }
        targetReal = normalizePlatformPath(
          await fsp.realpath(candidate),
          platform,
        );
      } catch {
        return failInternal(
          "Refusing to run Git: git objects/info/alternates target cannot be verified.",
        );
      }
      if (
        !allowedAlternateObjectDirs.some((allowed) =>
          sameCanon(allowed, targetReal, platform),
        )
      ) {
        return failInternal(
          "Refusing to run Git: git objects/info/alternates targets an object directory outside the verified repository.",
        );
      }
    }
  }

  const httpAltCheck = await checkContainedOptionalRegularFile(
    dirReal,
    ["objects", "info", "http-alternates"],
    "git objects/info/http-alternates",
    platform,
  );
  if (!httpAltCheck.ok) return httpAltCheck;
  if (httpAltCheck.present) {
    const readRes = await readConfinedRegularFileAsync(
      httpAltCheck.fileReal,
      MAX_ALTERNATES_FILE_BYTES,
    );
    if (!readRes.ok || readRes.sizeBytes > MAX_ALTERNATES_FILE_BYTES) {
      return failInternal(
        "Refusing to run Git: unable to verify git objects/info/http-alternates.",
      );
    }
    const text = readRes.bytes.toString("utf8");
    for (const rawLine of text.split("\n")) {
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (line.length === 0 || line.startsWith("#")) continue;
      return failInternal(
        "Refusing to run Git: git objects/info/http-alternates is not permitted.",
      );
    }
  }
  return { ok: true };
}

/**
 * Validates internal Git directories, critical single-link control files,
 * bounded `refs/`, `reftable/`, `objects/` (loose fan-out, `pack/`, `info/`),
 * `worktrees/` admin metadata, and `objects/info/alternates` confinement for
 * both `gitDirReal` and `commonDirReal`.
 */
export async function validateGitDirInternals(
  gitDirReal: string,
  commonDirReal: string,
  platform: NodeJS.Platform = process.platform,
  options?: ValidateGitDirInternalsOptions,
): Promise<GitInternalsCheckResult> {
  const pathApi = pathApiFor(platform);
  const normCommon = normalizePlatformPath(commonDirReal, platform);
  const dirs = dedupeDirs([gitDirReal, commonDirReal], platform);
  const allowedAlts = dedupeDirs(
    options?.allowedAlternateObjectDirs ?? [
      pathApi.join(normCommon, "objects"),
    ],
    platform,
  );
  const maxLooseEntries =
    options?.maxLooseObjectEntries ?? MAX_LOOSE_OBJECTS_SCAN_ENTRIES;

  for (const dir of dirs) {
    let objectsDirReal: string | undefined;
    let objectsInfoDirReal: string | undefined;
    let refsDirReal: string | undefined;
    let packDirReal: string | undefined;
    let reftableDirReal: string | undefined;

    for (const segs of INTERNAL_OPTIONAL_DIRS) {
      const label = `git ${segs.join("/")}`;
      const checked = await checkContainedOptionalDirectory(
        dir,
        segs,
        label,
        platform,
      );
      if (!checked.ok) return checked;
      if (checked.present) {
        if (segs.length === 1 && segs[0] === "objects") {
          objectsDirReal = checked.dirReal;
        } else if (segs.length === 1 && segs[0] === "refs") {
          refsDirReal = checked.dirReal;
        } else if (segs.length === 1 && segs[0] === "reftable") {
          reftableDirReal = checked.dirReal;
        } else if (
          segs.length === 2 &&
          segs[0] === "objects" &&
          segs[1] === "pack"
        ) {
          packDirReal = checked.dirReal;
        } else if (
          segs.length === 2 &&
          segs[0] === "objects" &&
          segs[1] === "info"
        ) {
          objectsInfoDirReal = checked.dirReal;
        }
      }
    }

    if (refsDirReal) {
      const hasReftableDir =
        Boolean(reftableDirReal) ||
        (!sameCanon(dir, normCommon, platform) &&
          (await isContainedRealDirectory(normCommon, ["reftable"], platform)));
      const headsCheck = await validateRefsHeadsEntry(
        dir,
        refsDirReal,
        hasReftableDir,
        platform,
      );
      if (!headsCheck.ok) return headsCheck;
    }

    if (objectsDirReal) {
      const objectsCheck = await validateObjectsSubtree(
        dir,
        objectsDirReal,
        platform,
        maxLooseEntries,
      );
      if (!objectsCheck.ok) return objectsCheck;
    }

    for (const entry of INTERNAL_CRITICAL_FILES) {
      const checked = await checkContainedOptionalRegularFile(
        dir,
        entry.segments,
        entry.label,
        platform,
        entry.customFailReason,
      );
      if (!checked.ok) return checked;
    }

    if (refsDirReal) {
      const refsWalk = await validateContainedSubtreeFiles(
        dir,
        refsDirReal,
        "git refs",
        platform,
        MAX_REFS_SCAN_DEPTH,
        MAX_REFS_SCAN_ENTRIES,
      );
      if (!refsWalk.ok) return refsWalk;
    }

    if (reftableDirReal) {
      const reftableWalk = await validateContainedSubtreeFiles(
        dir,
        reftableDirReal,
        "git reftable",
        platform,
        MAX_REFTABLE_SCAN_DEPTH,
        MAX_REFTABLE_SCAN_ENTRIES,
      );
      if (!reftableWalk.ok) return reftableWalk;
    }

    if (packDirReal) {
      const packWalk = await validateContainedSubtreeFiles(
        dir,
        packDirReal,
        "git objects/pack",
        platform,
        MAX_PACK_SCAN_DEPTH,
        MAX_PACK_SCAN_ENTRIES,
      );
      if (!packWalk.ok) return packWalk;
    }

    const wtCheck = await validateWorktreesSubdir(dir, normCommon, platform);
    if (!wtCheck.ok) return wtCheck;

    const altCheck = await validateAlternatesFiles(dir, allowedAlts, platform);
    if (!altCheck.ok) return altCheck;

    if (objectsInfoDirReal) {
      const infoWalk = await validateContainedSubtreeFiles(
        dir,
        objectsInfoDirReal,
        "git objects/info",
        platform,
        MAX_PACK_SCAN_DEPTH,
        MAX_PACK_SCAN_ENTRIES,
      );
      if (!infoWalk.ok) return infoWalk;
    }
  }

  return { ok: true };
}
