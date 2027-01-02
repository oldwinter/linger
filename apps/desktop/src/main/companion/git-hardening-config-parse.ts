import { constants as fsConstants, type BigIntStats } from "node:fs";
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
import {
  CONFIG_AFFECTING_ENV_KEYS,
  CONTROL_CHAR_RE,
  MAX_DYNAMIC_GIT_DRIVERS,
  STRICT_UTF8_DECODER,
  UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE,
  decodeProbeEntries,
  isAbsWorktreeAnchored,
  parseAndValidateRepoLocalConfigText,
  parseAndValidateSubmoduleConfigText,
  parseCoreWorktreeValuesFromConfigText,
  parseGitIndexGitlinkPaths,
  parseRepoLocalIncludesFromConfigText,
  parseSubmodulePathsFromGitmodulesText,
  validateRepoLocalExtensionsFromConfigText,
} from "./git-hardening-policy.js";
import {
  hasWindowsAdsPath,
  isHardlinkedRegularFile,
  isValidPreOpenRegularFileIdentity,
  readConfinedRegularFileAsync,
} from "./workspace-path-guard.js";

export {
  CONTROL_CHAR_RE,
  decodeProbeEntries,
  isAbsWorktreeAnchored,
  parseAndValidateRepoLocalConfigText,
  parseAndValidateSubmoduleConfigText,
  parseCoreWorktreeValuesFromConfigText,
  parseGitIndexGitlinkPaths,
  parseRepoLocalIncludesFromConfigText,
  parseSubmodulePathsFromGitmodulesText,
  validateRepoLocalExtensionsFromConfigText,
};

export const MAX_INTERNAL_POINTER_BYTES = 4096;
const MAX_ALTERNATES_FILE_BYTES = 64 * 1024;
const MAX_CONFIG_FILE_BYTES = 256 * 1024;
const MAX_INCLUDE_DEPTH = 10;
const MAX_INCLUDE_FILES = 64;
const MAX_MODULES_CONFIG_DEPTH = 16;
const MAX_MODULES_CONFIG_ENTRIES = 8192;

export interface GitInternalsFailure {
  readonly ok: false;
  readonly reason: string;
}

export type GitInternalsCheckResult =
  | { readonly ok: true }
  | GitInternalsFailure;

function isNotFoundErr(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function isUnsafeFileStat(lst: BigIntStats): boolean {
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

export async function statKind(
  p: string,
  kind: "dir" | "file",
): Promise<boolean> {
  try {
    const st = await fsp.stat(p);
    return kind === "dir" ? st.isDirectory() : st.isFile();
  } catch {
    return false;
  }
}

export function resolveVerifiedLinkedMainRoot(
  commonDirReal: string,
  isVerifiedLinkedWorktree: boolean | undefined,
  platform: NodeJS.Platform,
): string | undefined {
  if (!isVerifiedLinkedWorktree) return undefined;
  const pathApi = pathApiFor(platform);
  const normCommon = normalizePlatformPath(commonDirReal, platform);
  const base = pathApi.basename(normCommon);
  if (
    (isCaseInsensitivePlatform(platform) ? base.toLowerCase() : base) !== ".git"
  ) {
    return undefined;
  }
  const parent = normalizePlatformPath(pathApi.dirname(normCommon), platform);
  return parent && !sameCanon(parent, normCommon, platform)
    ? parent
    : undefined;
}

export function probeSessionCacheKey(
  cwd: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): string {
  const pathApi = pathApiFor(platform);
  const normalizedCwd = pathApi.resolve(cwd);
  const envParts: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    const upper = key.toUpperCase();
    if (upper.startsWith("GIT_") || CONFIG_AFFECTING_ENV_KEYS.has(upper)) {
      envParts.push(`${key}=${value ?? ""}`);
    }
  }
  envParts.sort();
  return `${platform}\0${timeoutMs}\0${normalizedCwd}\0${envParts.join("\0")}`;
}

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
      if (isNotFoundErr(error)) return { ok: true, present: false };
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
    if (isNotFoundErr(error)) return { ok: true, present: false };
    return failInternal(`Refusing to run Git: unable to resolve ${label}.`);
  }
  if (!isStrictDescendant(normBase, dirReal, platform)) {
    return failInternal(
      `Refusing to run Git: ${label} escapes the verified git directory.`,
    );
  }
  return { ok: true, present: true, dirReal };
}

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
      if (isNotFoundErr(error)) return { ok: true, present: false };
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
    if (isNotFoundErr(error)) return { ok: true, present: false };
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
  if (isUnsafeFileStat(lst)) {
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

export async function validateRefsHeadsEntry(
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
    if (isNotFoundErr(error)) return { ok: true };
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

export async function readOptionalAlternatesText(
  dirReal: string,
  fileName: "alternates" | "http-alternates",
  platform: NodeJS.Platform,
): Promise<
  { readonly ok: true; readonly text?: string } | GitInternalsFailure
> {
  const label = `git objects/info/${fileName}`;
  const checked = await checkContainedOptionalRegularFile(
    dirReal,
    ["objects", "info", fileName],
    label,
    platform,
  );
  if (!checked.ok) return checked;
  if (!checked.present) return { ok: true };
  const readRes = await readConfinedRegularFileAsync(
    checked.fileReal,
    MAX_ALTERNATES_FILE_BYTES,
  );
  if (!readRes.ok || readRes.sizeBytes > MAX_ALTERNATES_FILE_BYTES) {
    return failInternal(`Refusing to run Git: unable to verify ${label}.`);
  }
  if (readRes.bytes.includes(0) || readRes.bytes.includes(13)) {
    return failInternal(
      `Refusing to run Git: ${label} contains disallowed control bytes.`,
    );
  }
  try {
    return { ok: true, text: STRICT_UTF8_DECODER.decode(readRes.bytes) };
  } catch {
    return failInternal(`Refusing to run Git: ${label} is not valid UTF-8.`);
  }
}

/**
 * Validates that a repo-local `[include] path` target resolves to a readable,
 * single-link regular file strictly inside `allowedRoots` with zero symlinks
 * along any intermediate or leaf path segment. Every failure returns the exact
 * same sanitized message to prevent file existence/syntax oracles.
 */
export async function validateConfinedIncludeTarget(
  originFileReal: string,
  rawIncludePath: string,
  allowedRoots: readonly string[],
  platform: NodeJS.Platform = process.platform,
): Promise<
  { readonly ok: true; readonly targetReal: string } | GitInternalsFailure
> {
  const reject = (): GitInternalsFailure =>
    failInternal(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
  if (
    !rawIncludePath ||
    rawIncludePath.length > MAX_INTERNAL_POINTER_BYTES ||
    rawIncludePath.startsWith("~") ||
    CONTROL_CHAR_RE.test(rawIncludePath) ||
    rawIncludePath.includes("\uFFFD") ||
    hasWindowsAdsPath(rawIncludePath, platform) ||
    (platform === "win32" && isWindowsDeviceNamespacePath(rawIncludePath))
  ) {
    return reject();
  }

  const pathApi = pathApiFor(platform);
  const normRoots = dedupeDirs(allowedRoots, platform);
  if (normRoots.length === 0) return reject();

  const rawSlash =
    platform === "win32" ? rawIncludePath.replace(/\\/gu, "/") : rawIncludePath;
  if (rawSlash.endsWith("/")) return reject();

  let leafPath: string;
  if (!isAbsolutePlatformPath(rawIncludePath, platform)) {
    const originDir = normalizePlatformPath(
      pathApi.dirname(originFileReal),
      platform,
    );
    if (
      !normRoots.some((root) => isPathWithinRoot(root, originDir, platform))
    ) {
      return reject();
    }
    const rawSegs = rawSlash.split("/").filter((s) => s.length > 0);
    if (rawSegs.length === 0) return reject();

    let cur = originDir;
    for (let i = 0; i < rawSegs.length; i += 1) {
      const seg = rawSegs[i]!;
      if (seg === ".") continue;
      if (seg === "..") {
        const next = normalizePlatformPath(pathApi.dirname(cur), platform);
        if (!normRoots.some((root) => isPathWithinRoot(root, next, platform))) {
          return reject();
        }
        cur = next;
        continue;
      }
      cur = pathApi.join(cur, seg);
      let lst: BigIntStats;
      try {
        lst = await fsp.lstat(cur, { bigint: true });
      } catch {
        return reject();
      }
      if (lst.isSymbolicLink()) return reject();
      if (i < rawSegs.length - 1) {
        if (!lst.isDirectory()) return reject();
      } else if (
        isHardlinkedRegularFile(lst) ||
        !isValidPreOpenRegularFileIdentity(lst)
      ) {
        return reject();
      }
    }
    leafPath = cur;
  } else {
    const rawSegs = rawSlash.split("/").filter((s) => s.length > 0);
    if (rawSegs.some((s) => s === "..")) return reject();
    leafPath = pathApi.normalize(rawIncludePath);
  }

  let leafStat: BigIntStats;
  let targetReal: string;
  try {
    leafStat = await fsp.lstat(leafPath, { bigint: true });
    if (
      leafStat.isSymbolicLink() ||
      isHardlinkedRegularFile(leafStat) ||
      !isValidPreOpenRegularFileIdentity(leafStat)
    ) {
      return reject();
    }
    targetReal = normalizePlatformPath(await fsp.realpath(leafPath), platform);
  } catch {
    return reject();
  }

  const matchedRoot = normRoots.find((root) =>
    isStrictDescendant(root, targetReal, platform),
  );
  if (!matchedRoot) return reject();

  let walk = leafPath;
  let reachedRoot = false;
  for (let depth = 0; depth < 256; depth += 1) {
    let st: BigIntStats;
    let walkReal: string;
    try {
      st = await fsp.lstat(walk, { bigint: true });
      if (st.isSymbolicLink()) return reject();
      walkReal = normalizePlatformPath(await fsp.realpath(walk), platform);
    } catch {
      return reject();
    }
    if (sameCanon(walkReal, matchedRoot, platform)) {
      reachedRoot = true;
      break;
    }
    if (!isPathWithinRoot(matchedRoot, walkReal, platform)) {
      return reject();
    }
    const parent = pathApi.dirname(walk);
    if (parent === walk) break;
    walk = parent;
  }
  if (!reachedRoot) return reject();

  try {
    await fsp.access(targetReal, fsConstants.R_OK);
  } catch {
    return reject();
  }
  return { ok: true, targetReal };
}

export type SubmoduleWorktreeValidator = (
  rawWorktree: string,
  originDir: string,
  moduleDirReal: string,
  ownerRootReal: string | undefined,
  gitDirs: readonly string[],
  platform: NodeJS.Platform,
) => Promise<GitInternalsCheckResult>;

export async function validateSingleSubmoduleConfigQueue(
  seedFiles: readonly string[],
  moduleDirReal: string,
  ownerRootReal: string | undefined,
  gitDirs: readonly string[],
  platform: NodeJS.Platform,
  validateWorktree: SubmoduleWorktreeValidator,
): Promise<GitInternalsCheckResult> {
  const reject = (): GitInternalsFailure =>
    failInternal(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
  const allowedRoots = dedupeDirs([moduleDirReal, ownerRootReal], platform);
  const queue = seedFiles.map((fileReal) => ({ fileReal, depth: 0 }));
  let processed = 0;
  let checkedWorktrees = 0;
  while (queue.length > 0) {
    const item = queue.shift()!;
    if (++processed > MAX_INCLUDE_FILES) return reject();
    const readRes = await readConfinedRegularFileAsync(
      item.fileReal,
      MAX_CONFIG_FILE_BYTES,
    );
    if (
      !readRes.ok ||
      readRes.sizeBytes > MAX_CONFIG_FILE_BYTES ||
      readRes.bytes.includes(0)
    ) {
      return reject();
    }
    const parsed = parseAndValidateSubmoduleConfigText(
      readRes.bytes.toString("utf8"),
    );
    if (!parsed.ok) return reject();
    if (parsed.coreWorktreeValues.length > 0) {
      const originDir = normalizePlatformPath(
        pathApiFor(platform).dirname(item.fileReal),
        platform,
      );
      for (const rawWt of parsed.coreWorktreeValues) {
        if (++checkedWorktrees > MAX_DYNAMIC_GIT_DRIVERS) return reject();
        const checkedWt = await validateWorktree(
          rawWt,
          originDir,
          moduleDirReal,
          ownerRootReal,
          gitDirs,
          platform,
        );
        if (!checkedWt.ok) return checkedWt;
      }
    }
    for (const rawInc of parsed.includePaths) {
      if (item.depth >= MAX_INCLUDE_DEPTH) return reject();
      const target = await validateConfinedIncludeTarget(
        item.fileReal,
        rawInc,
        allowedRoots,
        platform,
      );
      if (!target.ok) return target;
      queue.push({ fileReal: target.targetReal, depth: item.depth + 1 });
    }
  }
  return { ok: true };
}

export async function validateSubmoduleConfigTree(
  baseGitDirReal: string,
  ownerRootReal: string | undefined,
  gitDirs: readonly string[],
  platform: NodeJS.Platform,
  validateWorktree: SubmoduleWorktreeValidator,
): Promise<GitInternalsCheckResult> {
  const modDir = await checkContainedOptionalDirectory(
    baseGitDirReal,
    ["modules"],
    "git modules",
    platform,
  );
  if (!modDir.ok) return modDir;
  if (!modDir.present) return { ok: true };

  const api = pathApiFor(platform);
  const stack: { readonly dir: string; readonly depth: number }[] = [
    { dir: modDir.dirReal, depth: 0 },
  ];
  let visited = 0;
  while (stack.length > 0) {
    const cur = stack.pop()!;
    let entries;
    try {
      entries = await fsp.readdir(cur.dir, { withFileTypes: true });
    } catch (error) {
      if (isNotFoundErr(error)) continue;
      return failInternal(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
    }
    const seedConfigs: string[] = [];
    for (const entry of entries) {
      if (++visited > MAX_MODULES_CONFIG_ENTRIES) {
        return failInternal(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
      }
      const childPath = api.join(cur.dir, entry.name);
      let lst: BigIntStats;
      try {
        lst = await fsp.lstat(childPath, { bigint: true });
      } catch (error) {
        if (isNotFoundErr(error)) continue;
        return failInternal(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
      }
      if (lst.isSymbolicLink()) {
        return failInternal(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
      }
      if (lst.isDirectory()) {
        if (cur.depth + 1 > MAX_MODULES_CONFIG_DEPTH) {
          return failInternal(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
        }
        const childReal = normalizePlatformPath(
          await fsp.realpath(childPath).catch(() => ""),
          platform,
        );
        if (
          !childReal ||
          !isStrictDescendant(baseGitDirReal, childReal, platform)
        ) {
          return failInternal(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
        }
        stack.push({ dir: childReal, depth: cur.depth + 1 });
        continue;
      }
      const lower = entry.name.toLowerCase();
      if (lower === "config" || lower === "config.worktree") {
        if (isUnsafeFileStat(lst)) {
          return failInternal(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
        }
        const fileReal = normalizePlatformPath(
          await fsp.realpath(childPath).catch(() => ""),
          platform,
        );
        if (
          !fileReal ||
          !isStrictDescendant(baseGitDirReal, fileReal, platform)
        ) {
          return failInternal(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
        }
        seedConfigs.push(fileReal);
      }
    }
    if (seedConfigs.length > 0) {
      const checked = await validateSingleSubmoduleConfigQueue(
        seedConfigs,
        cur.dir,
        ownerRootReal,
        gitDirs,
        platform,
        validateWorktree,
      );
      if (!checked.ok) return checked;
    }
  }
  return { ok: true };
}

export interface GitmodulesValidationDeps {
  readonly resolvePointer: (
    baseReal: string,
    rawTarget: string,
    platform: NodeJS.Platform,
  ) => Promise<
    | {
        readonly ok: true;
        readonly resolvedReal: string;
        readonly leafWasSymlink: boolean;
        readonly traversedNonRootSymlink: boolean;
      }
    | { readonly ok: false; readonly kind: string }
  >;
  readonly readGitDirPointer: (
    filePath: string,
    maxBytes: number,
  ) => Promise<string | undefined>;
  readonly validateWorktree: SubmoduleWorktreeValidator;
  readonly validateInlineGitDirInternals: (
    subGitDirReal: string,
  ) => Promise<GitInternalsCheckResult>;
}

const MAX_INLINE_SUBMODULE_GITDIRS = 64;
const MAX_INDEX_SCAN_BYTES = 64 * 1024 * 1024;

async function collectIndexGitlinks(
  gitDirReal: string,
  hashBytes: 20 | 32,
  platform: NodeJS.Platform,
  out: Set<string>,
): Promise<GitInternalsCheckResult> {
  const readOne = async (
    name: string,
  ): Promise<
    | { readonly ok: true; readonly sharedIndexOid?: string }
    | GitInternalsFailure
  > => {
    const chk = await checkContainedOptionalRegularFile(
      gitDirReal,
      [name],
      `git ${name}`,
      platform,
    );
    if (!chk.ok) return chk;
    if (!chk.present) return { ok: true };
    const r = await readConfinedRegularFileAsync(
      chk.fileReal,
      MAX_INDEX_SCAN_BYTES,
    );
    if (!r.ok || r.sizeBytes > MAX_INDEX_SCAN_BYTES) {
      return failInternal(`Refusing to run Git: unable to read git ${name}.`);
    }
    const parsed = parseGitIndexGitlinkPaths(r.bytes, hashBytes);
    if (!parsed.ok) return parsed;
    for (const gl of parsed.gitlinks) out.add(gl);
    return { ok: true, sharedIndexOid: parsed.sharedIndexOid };
  };
  const primary = await readOne("index");
  if (!primary.ok) return primary;
  if (primary.sharedIndexOid) {
    const shared = await readOne(`sharedindex.${primary.sharedIndexOid}`);
    if (!shared.ok) return shared;
  }
  return { ok: true };
}

export async function validateGitmodulesEntries(
  repoRootReal: string,
  gitDirReal: string,
  gitDirs: readonly string[],
  hashBytes: 20 | 32,
  platform: NodeJS.Platform,
  deps: GitmodulesValidationDeps,
): Promise<GitInternalsCheckResult> {
  const candidatePaths = new Set<string>();
  const idxRes = await collectIndexGitlinks(
    gitDirReal,
    hashBytes,
    platform,
    candidatePaths,
  );
  if (!idxRes.ok) return idxRes;
  const checked = await checkContainedOptionalRegularFile(
    repoRootReal,
    [".gitmodules"],
    ".gitmodules",
    platform,
    UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE,
  );
  if (!checked.ok) return checked;
  if (checked.present) {
    const readRes = await readConfinedRegularFileAsync(
      checked.fileReal,
      MAX_CONFIG_FILE_BYTES,
    );
    if (
      !readRes.ok ||
      readRes.sizeBytes > MAX_CONFIG_FILE_BYTES ||
      readRes.bytes.includes(0)
    ) {
      return failInternal(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
    }
    const parsed = parseSubmodulePathsFromGitmodulesText(
      readRes.bytes.toString("utf8"),
    );
    if (!parsed.ok) return parsed;
    for (const p of parsed.paths) candidatePaths.add(p);
  }
  if (candidatePaths.size === 0) return { ok: true };

  const api = pathApiFor(platform);
  const visitedInline = new Set<string>();
  for (const relPath of candidatePaths) {
    if (
      isAbsolutePlatformPath(relPath, platform) ||
      relPath.startsWith("~") ||
      isMalformedInternalLiteral(relPath, platform)
    ) {
      return failInternal(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
    }
    const subRes = await deps.resolvePointer(repoRootReal, relPath, platform);
    if (!subRes.ok) {
      if (subRes.kind === "not_found") continue;
      return failInternal(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
    }
    if (
      subRes.leafWasSymlink ||
      subRes.traversedNonRootSymlink ||
      !isStrictDescendant(repoRootReal, subRes.resolvedReal, platform) ||
      gitDirs.some((gd) => isPathWithinRoot(gd, subRes.resolvedReal, platform))
    ) {
      return failInternal(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
    }
    const subDotGit = api.join(subRes.resolvedReal, ".git");
    let lst: BigIntStats;
    try {
      lst = await fsp.lstat(subDotGit, { bigint: true });
    } catch (error) {
      if (isNotFoundErr(error)) continue;
      return failInternal(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
    }
    if (lst.isSymbolicLink()) {
      return failInternal(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
    }
    let subGdToCheck: string | undefined;
    if (lst.isFile()) {
      if (isUnsafeFileStat(lst)) {
        return failInternal(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
      }
      const rawPtr = await deps.readGitDirPointer(
        subDotGit,
        MAX_INTERNAL_POINTER_BYTES,
      );
      if (!rawPtr || isMalformedInternalLiteral(rawPtr, platform)) {
        return failInternal(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
      }
      const ptrRes = await deps.resolvePointer(
        subRes.resolvedReal,
        rawPtr,
        platform,
      );
      if (
        !ptrRes.ok ||
        ptrRes.leafWasSymlink ||
        ptrRes.traversedNonRootSymlink
      ) {
        return failInternal(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
      }
      const inValidatedModules = gitDirs.some((gd) =>
        isStrictDescendant(
          api.join(gd, "modules"),
          ptrRes.resolvedReal,
          platform,
        ),
      );
      const inGitDir = gitDirs.some((gd) =>
        isStrictDescendant(gd, ptrRes.resolvedReal, platform),
      );
      const inRepo = isStrictDescendant(
        repoRootReal,
        ptrRes.resolvedReal,
        platform,
      );
      if (!inGitDir && !inRepo) {
        return failInternal(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
      }
      if (!inValidatedModules) subGdToCheck = ptrRes.resolvedReal;
    } else if (lst.isDirectory()) {
      const subGd = normalizePlatformPath(
        await fsp.realpath(subDotGit).catch(() => ""),
        platform,
      );
      if (!subGd || !isStrictDescendant(repoRootReal, subGd, platform)) {
        return failInternal(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
      }
      subGdToCheck = subGd;
    } else {
      return failInternal(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
    }
    if (subGdToCheck) {
      const key =
        platform === "win32" || platform === "darwin"
          ? subGdToCheck.toLowerCase()
          : subGdToCheck;
      if (visitedInline.has(key)) continue;
      if (visitedInline.size >= MAX_INLINE_SUBMODULE_GITDIRS) {
        return failInternal(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
      }
      visitedInline.add(key);
      if (
        await fsp.lstat(api.join(subGdToCheck, "commondir")).then(
          () => true,
          () => false,
        )
      ) {
        return failInternal(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
      }
      const seeds: string[] = [];
      for (const name of ["config", "config.worktree"] as const) {
        const cf = await checkContainedOptionalRegularFile(
          subGdToCheck,
          [name],
          `submodule ${name}`,
          platform,
          UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE,
        );
        if (!cf.ok) return cf;
        if (cf.present) seeds.push(cf.fileReal);
      }
      const subGitDirs = dedupeDirs([...gitDirs, subGdToCheck], platform);
      if (seeds.length > 0) {
        const q = await validateSingleSubmoduleConfigQueue(
          seeds,
          subGdToCheck,
          repoRootReal,
          subGitDirs,
          platform,
          deps.validateWorktree,
        );
        if (!q.ok) return q;
      }
      const nestedMods = await validateSubmoduleConfigTree(
        subGdToCheck,
        subRes.resolvedReal,
        subGitDirs,
        platform,
        deps.validateWorktree,
      );
      if (!nestedMods.ok) return nestedMods;
      const internalsRes =
        await deps.validateInlineGitDirInternals(subGdToCheck);
      if (!internalsRes.ok) return internalsRes;
    }
  }
  return { ok: true };
}
