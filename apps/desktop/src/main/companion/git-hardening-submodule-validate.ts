import { constants as fsConstants, type BigIntStats } from "node:fs";
import * as fsp from "node:fs/promises";

import {
  isAbsolutePlatformPath,
  isPathWithinRoot,
  isWindowsDeviceNamespacePath,
  normalizePlatformPath,
} from "../local-models-storage.js";
import { parseAndValidateSubmoduleConfigText } from "./git-hardening-config-lexer.js";
import {
  CONTROL_CHAR_RE,
  MAX_INTERNAL_POINTER_BYTES,
  checkContainedOptionalDirectory,
  dedupeDirs,
  failInternal,
  isMalformedInternalLiteral,
  isNotFoundErr,
  isStrictDescendant,
  isUnsafeFileStat,
  matchConfinedPointerPath,
  pathApiFor,
  sameCanon,
  type GitInternalsCheckResult,
  type GitInternalsFailure,
} from "./git-hardening-config-parse.js";
import {
  MAX_DYNAMIC_GIT_DRIVERS,
  UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE,
} from "./git-hardening-policy.js";
import {
  hasWindowsAdsPath,
  isHardlinkedRegularFile,
  isValidPreOpenRegularFileIdentity,
  readConfinedRegularFileAsync,
} from "./workspace-path-guard.js";

const MAX_CONFIG_FILE_BYTES = 256 * 1024;
const MAX_INCLUDE_DEPTH = 10;
const MAX_INCLUDE_FILES = 64;
const MAX_MODULES_CONFIG_DEPTH = 16;
const MAX_MODULES_CONFIG_ENTRIES = 8192;

async function walkRelativeIncludePath(
  originFileReal: string,
  rawSlash: string,
  normRoots: readonly string[],
  platform: NodeJS.Platform,
): Promise<string | undefined> {
  const pathApi = pathApiFor(platform);
  const originDir = normalizePlatformPath(
    pathApi.dirname(originFileReal),
    platform,
  );
  if (!normRoots.some((root) => isPathWithinRoot(root, originDir, platform))) {
    return undefined;
  }
  const rawSegs = rawSlash.split("/").filter((s) => s.length > 0);
  if (rawSegs.length === 0) return undefined;

  let cur = originDir;
  for (let i = 0; i < rawSegs.length; i += 1) {
    const seg = rawSegs[i]!;
    if (seg === ".") continue;
    if (seg === "..") {
      const next = normalizePlatformPath(pathApi.dirname(cur), platform);
      if (!normRoots.some((root) => isPathWithinRoot(root, next, platform))) {
        return undefined;
      }
      cur = next;
      continue;
    }
    cur = pathApi.join(cur, seg);
    let lst: BigIntStats;
    try {
      lst = await fsp.lstat(cur, { bigint: true });
    } catch {
      return undefined;
    }
    if (lst.isSymbolicLink()) return undefined;
    if (i < rawSegs.length - 1) {
      if (!lst.isDirectory()) return undefined;
    } else if (
      isHardlinkedRegularFile(lst) ||
      !isValidPreOpenRegularFileIdentity(lst)
    ) {
      return undefined;
    }
  }
  return cur;
}

async function verifyConfinedIncludeAncestors(
  leafPath: string,
  matchedRoot: string,
  platform: NodeJS.Platform,
): Promise<boolean> {
  const pathApi = pathApiFor(platform);
  let walk = leafPath;
  for (let depth = 0; depth < 256; depth += 1) {
    let st: BigIntStats;
    let walkReal: string;
    try {
      st = await fsp.lstat(walk, { bigint: true });
      if (st.isSymbolicLink()) return false;
      walkReal = normalizePlatformPath(await fsp.realpath(walk), platform);
    } catch {
      return false;
    }
    if (sameCanon(walkReal, matchedRoot, platform)) return true;
    if (!isPathWithinRoot(matchedRoot, walkReal, platform)) return false;
    const parent = pathApi.dirname(walk);
    if (parent === walk) break;
    walk = parent;
  }
  return false;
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

  let leafPath: string | undefined;
  if (!isAbsolutePlatformPath(rawIncludePath, platform)) {
    leafPath = await walkRelativeIncludePath(
      originFileReal,
      rawSlash,
      normRoots,
      platform,
    );
    if (!leafPath) return reject();
  } else {
    const rawSegs = rawSlash.split("/").filter((s) => s.length > 0);
    if (rawSegs.some((s) => s === "..")) return reject();
    leafPath = pathApi.normalize(rawIncludePath);
  }

  let targetReal: string;
  try {
    const leafStat = await fsp.lstat(leafPath, { bigint: true });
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
  if (
    !(await verifyConfinedIncludeAncestors(leafPath, matchedRoot, platform))
  ) {
    return reject();
  }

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

export async function resolveLexicallyConfinedPointerDir(
  baseReal: string,
  rawTarget: string | undefined,
  allowedRoots: readonly string[],
  platform: NodeJS.Platform,
  allowCrossRoot: boolean,
): Promise<
  { readonly dirReal: string; readonly stat: BigIntStats } | undefined
> {
  const normRoots = dedupeDirs(allowedRoots, platform);
  const matched = matchConfinedPointerPath(
    baseReal,
    rawTarget,
    normRoots,
    platform,
    allowCrossRoot,
  );
  if (!matched) return undefined;
  const api = pathApiFor(platform);
  let cur = matched.startDir;
  let stat: BigIntStats | undefined;
  for (const seg of matched.segs) {
    if (seg === ".") continue;
    if (seg === "..") {
      cur = normalizePlatformPath(api.dirname(cur), platform);
      stat = undefined;
      continue;
    }
    cur = api.join(cur, seg);
    stat = await fsp.lstat(cur, { bigint: true }).catch(() => undefined);
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return undefined;
  }
  stat ??= await fsp.lstat(cur, { bigint: true }).catch(() => undefined);
  if (
    !stat ||
    stat.isSymbolicLink() ||
    !stat.isDirectory() ||
    stat.dev < 0n ||
    BigInt.asUintN(64, stat.ino) === 0n
  ) {
    return undefined;
  }
  const dirReal = normalizePlatformPath(
    await fsp.realpath(cur).catch(() => ""),
    platform,
  );
  return dirReal &&
    sameCanon(dirReal, cur, platform) &&
    normRoots.some((r) => isPathWithinRoot(r, dirReal, platform))
    ? { dirReal, stat }
    : undefined;
}

export async function validateStandaloneNestedDotGit(
  normRoot: string,
  parentDir: string,
  childPath: string,
  lst: BigIntStats,
  platform: NodeJS.Platform,
  readGitDirPtr: (p: string, max: number) => Promise<string | undefined>,
  readPathPtr: (p: string, max: number) => Promise<string | undefined>,
): Promise<boolean> {
  const api = pathApiFor(platform);
  const max = MAX_INTERNAL_POINTER_BYTES;
  const statOpt = (p: string) =>
    fsp.lstat(p, { bigint: true }).then(
      (s) => ({ ok: true, s }),
      (e) => ({ ok: isNotFoundErr(e), s: null }),
    );
  const real = (p: string) =>
    fsp.realpath(p).then(
      (r) => normalizePlatformPath(r, platform),
      () => "",
    );
  if (lst.isDirectory()) {
    const c = await statOpt(api.join(childPath, "commondir"));
    if (!c.ok || c.s) return false;
    const h = await statOpt(api.join(childPath, "HEAD"));
    return h.ok && (!h.s || (!h.s.isSymbolicLink() && !isUnsafeFileStat(h.s)));
  }
  const canonRoot = (await real(normRoot)) || normRoot;
  const parentReal = await real(parentDir);
  if (!parentReal || !isPathWithinRoot(canonRoot, parentReal, platform)) {
    return false;
  }
  const rootDotGit = api.join(canonRoot, ".git");
  const roots = [canonRoot];
  const rSt = (await statOpt(rootDotGit)).s;
  const dirPtr = async (base: string, ptr?: string) => {
    if (
      !ptr ||
      ptr.startsWith("~") ||
      isMalformedInternalLiteral(ptr, platform)
    )
      return "";
    const cand = api.resolve(base, ptr);
    const st = (await statOpt(cand)).s;
    return st && !st.isSymbolicLink() && st.isDirectory() ? real(cand) : "";
  };
  if (rSt && !rSt.isSymbolicLink() && rSt.isFile() && !isUnsafeFileStat(rSt)) {
    const rGd = await dirPtr(canonRoot, await readGitDirPtr(rootDotGit, max));
    if (rGd) {
      roots.push(rGd);
      const rC = await dirPtr(
        rGd,
        await readPathPtr(api.join(rGd, "commondir"), max),
      );
      if (rC) roots.push(rC);
    }
  }
  const resolveDir = (b: string, raw: string | undefined, cross: boolean) =>
    resolveLexicallyConfinedPointerDir(b, raw, roots, platform, cross);
  const res = await resolveDir(
    parentReal,
    await readGitDirPtr(childPath, max),
    true,
  );
  if (!res || sameCanon(rootDotGit, res.dirReal, platform)) return false;
  if (roots.some((r) => sameCanon(r, res.dirReal, platform))) return false;
  const h = (await statOpt(api.join(res.dirReal, "HEAD"))).s;
  if (!h || h.isSymbolicLink() || isUnsafeFileStat(h)) return false;
  const c = await statOpt(api.join(res.dirReal, "commondir"));
  if (!c.ok || !c.s) return c.ok;
  if (c.s.isSymbolicLink() || isUnsafeFileStat(c.s)) return false;
  const cRaw = await readPathPtr(api.join(res.dirReal, "commondir"), max);
  const cRes = await resolveDir(res.dirReal, cRaw, false);
  return Boolean(cRes && !sameCanon(cRes.dirReal, res.dirReal, platform));
}
