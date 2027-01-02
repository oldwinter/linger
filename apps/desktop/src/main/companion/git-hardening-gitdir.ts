import type { BigIntStats } from "node:fs";
import * as fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  isCaseInsensitivePlatform,
  isPathWithinRoot,
  isWindowsDeviceNamespacePath,
  normalizePlatformPath,
} from "../local-models-storage.js";
import {
  isDisallowedWindowsWorkspaceRoot,
  normalizeWorkspacePath,
} from "../workspace-grants.js";
import {
  CONTROL_CHAR_RE,
  parseCoreWorktreeValuesFromConfigText,
} from "./git-hardening-config-parse.js";
import {
  isContainedRealDirectory,
  validateGitDirInternals,
} from "./git-hardening-internals.js";
import {
  readStrictGitDirPointerAsync,
  readStrictPathPointerAsync,
} from "./git-hardening-metadata.js";
import {
  isDotDotCollapseRejection,
  resolvePointerPathNoLexicalCollapseAsync,
} from "./git-hardening-pointer-resolve.js";
import {
  hasSensitiveDirectorySegment,
  hasWindowsAdsPath,
  isDisallowedPosixSystemPath,
  isValidPreOpenRegularFileIdentity,
  readConfinedRegularFileAsync,
  tryNativeRealpathSync,
} from "./workspace-path-guard.js";

export { CONTROL_CHAR_RE, parseCoreWorktreeValuesFromConfigText };

export const MAX_GITDIR_FILE_BYTES = 4096;
const MAX_GIT_CONFIG_PARSE_BYTES = 256 * 1024;
const GIT_HEAD_CONTENT_RE =
  /^(?:ref:[ \t]*refs\/[^\r\n\0]+|[0-9a-fA-F]{40,64})$/u;

export interface RepoDotGitInfo {
  readonly repoRootReal: string;
  readonly gitDirReal: string;
  readonly commonDirReal: string;
  readonly isVerifiedLinkedWorktree: boolean;
}

export type DiscoveredRepoBoundary =
  | {
      readonly kind: "worktree";
      readonly repoRootReal: string;
      readonly gitDirReal: string;
      readonly commonDirReal: string;
      readonly isVerifiedLinkedWorktree: boolean;
    }
  | {
      readonly kind: "standalone";
      readonly gitDirReal: string;
      readonly commonDirReal: string;
    }
  | { readonly kind: "none" }
  | { readonly kind: "unsafe"; readonly reason: string };

export type GitDirOwnershipResult =
  | {
      readonly ok: true;
      readonly commonDirReal: string;
      readonly isVerifiedLinkedWorktree: boolean;
    }
  | { readonly ok: false; readonly reason: string };

export type SafeCommonDirResult =
  | {
      readonly ok: true;
      readonly commonDirReal: string;
      readonly hasCommonDirFile: boolean;
    }
  | { readonly ok: false; readonly reason: string };

interface ReasonFailure {
  readonly ok: false;
  readonly reason: string;
}
const fail = (reason: string): ReasonFailure => ({ ok: false, reason });

export function platformPathApi(platform: NodeJS.Platform): typeof path.posix {
  return platform === "win32" ? path.win32 : path.posix;
}

export function sameCanonicalPath(
  left: string,
  right: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const normLeft = normalizeWorkspacePath(left, platform);
  const normRight = normalizeWorkspacePath(right, platform);
  return isCaseInsensitivePlatform(platform)
    ? normLeft.toLowerCase() === normRight.toLowerCase()
    : normLeft === normRight;
}

export function isSafeRegularFileBigIntStat(stat: BigIntStats): boolean {
  return isValidPreOpenRegularFileIdentity(stat);
}

export function isMalformedPathLiteral(
  raw: string,
  platform: NodeJS.Platform,
): boolean {
  return (
    !raw ||
    raw.length > MAX_GITDIR_FILE_BYTES ||
    CONTROL_CHAR_RE.test(raw) ||
    hasWindowsAdsPath(raw, platform) ||
    (platform === "win32" && isWindowsDeviceNamespacePath(raw))
  );
}

/**
 * Reports whether `targetPath` names a disallowed OS, home, temp root, or
 * sensitive credential/metadata directory for a worktree root or redirect.
 */
export function isDisallowedWorktreeTarget(
  targetPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const trimmed = targetPath.trim();
  if (
    !trimmed ||
    CONTROL_CHAR_RE.test(targetPath) ||
    isDisallowedWindowsWorkspaceRoot(trimmed) ||
    hasWindowsAdsPath(trimmed, platform) ||
    hasSensitiveDirectorySegment(trimmed)
  ) {
    return true;
  }

  const rawTmpDir = os.tmpdir();
  const tmpReal = normalizeWorkspacePath(
    tryNativeRealpathSync(rawTmpDir),
    platform,
  );
  const allowedTempBasesLower = [
    tmpReal.replace(/\\/gu, "/").replace(/\/+$/u, "").toLowerCase(),
    rawTmpDir.replace(/\\/gu, "/").replace(/\/+$/u, "").toLowerCase(),
  ];

  if (
    trimmed.startsWith("/") &&
    !trimmed.startsWith("//") &&
    isDisallowedPosixSystemPath(trimmed, allowedTempBasesLower)
  ) {
    return true;
  }

  const normalized = normalizeWorkspacePath(trimmed, platform);
  if (isDisallowedWindowsWorkspaceRoot(normalized)) return true;

  const pathApi = platformPathApi(platform);
  const parsedRoot = pathApi.parse(normalized).root;
  const canonicalRoot =
    parsedRoot.length > 1 ? parsedRoot.replace(/[\\/]+$/u, "") : parsedRoot;
  if (
    normalized === parsedRoot ||
    (canonicalRoot.length > 0 &&
      sameCanonicalPath(normalized, canonicalRoot, platform))
  ) {
    return true;
  }

  const homeReal = normalizeWorkspacePath(
    tryNativeRealpathSync(os.homedir()),
    platform,
  );
  if (
    sameCanonicalPath(normalized, homeReal, platform) ||
    sameCanonicalPath(normalized, tmpReal, platform) ||
    hasSensitiveDirectorySegment(normalized)
  ) {
    return true;
  }
  return isDisallowedPosixSystemPath(normalized, allowedTempBasesLower);
}

export async function lstatPresence(
  targetPath: string,
): Promise<"present" | "absent" | "error"> {
  try {
    await fsp.lstat(targetPath);
    return "present";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "ENOENT" || code === "ENOTDIR" ? "absent" : "error";
  }
}

async function hasGitObjectAndRefDirs(
  dirReal: string,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  return (
    (await isContainedRealDirectory(dirReal, ["objects"], platform)) &&
    ((await isContainedRealDirectory(dirReal, ["refs"], platform)) ||
      (await isContainedRealDirectory(dirReal, ["reftable"], platform)))
  );
}

async function hasValidHeadFile(dirReal: string): Promise<boolean> {
  const head = await readStrictPathPointerAsync(
    path.join(dirReal, "HEAD"),
    MAX_GITDIR_FILE_BYTES,
  );
  return head !== undefined && GIT_HEAD_CONTENT_RE.test(head);
}

export async function hasPlausibleGitDirStructure(
  dirReal: string,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  return (
    (await hasValidHeadFile(dirReal)) &&
    hasGitObjectAndRefDirs(dirReal, platform)
  );
}

async function looksLikeAnyGitDir(dirReal: string): Promise<boolean> {
  const head = await lstatPresence(path.join(dirReal, "HEAD"));
  if (head === "absent") return false;
  if (head === "error") return true;
  if ((await lstatPresence(path.join(dirReal, "commondir"))) !== "absent") {
    return true;
  }
  const hasObjects =
    (await lstatPresence(path.join(dirReal, "objects"))) !== "absent";
  const hasRefs =
    (await lstatPresence(path.join(dirReal, "refs"))) !== "absent" ||
    (await lstatPresence(path.join(dirReal, "reftable"))) !== "absent";
  return hasObjects && hasRefs;
}

async function isSafeStandaloneGitDir(
  dirReal: string,
  platform: NodeJS.Platform,
): Promise<boolean> {
  if (isDisallowedWorktreeTarget(dirReal, platform)) return false;
  if ((await lstatPresence(path.join(dirReal, "commondir"))) !== "absent") {
    return false;
  }
  if (!(await hasPlausibleGitDirStructure(dirReal, platform))) return false;
  const internals = await validateGitDirInternals(dirReal, dirReal, platform);
  return internals.ok;
}

async function resolveConfigCoreWorktreeSingleRoot(
  gitDirReal: string,
  platform: NodeJS.Platform,
): Promise<
  { readonly ok: true; readonly worktreeRootReal: string } | ReasonFailure
> {
  const pathApi = platformPathApi(platform);
  const readRes = await readConfinedRegularFileAsync(
    pathApi.join(gitDirReal, "config"),
    MAX_GIT_CONFIG_PARSE_BYTES,
  );
  if (!readRes.ok || readRes.sizeBytes > MAX_GIT_CONFIG_PARSE_BYTES) {
    return fail(
      "Refusing to run Git: external gitdir config must be a regular single-link file.",
    );
  }
  const parsed = parseCoreWorktreeValuesFromConfigText(
    readRes.bytes.toString("utf8"),
  );
  if (!parsed.ok) return parsed;
  if (parsed.values.length === 0) {
    return fail(
      "Refusing to run Git: external gitdir config does not declare core.worktree ownership.",
    );
  }

  let matchedRoot: string | undefined;
  for (const rawVal of parsed.values) {
    if (
      isMalformedPathLiteral(rawVal, platform) ||
      rawVal.startsWith("~") ||
      isDisallowedWorktreeTarget(rawVal, platform)
    ) {
      return fail(
        "Refusing to run Git: external gitdir core.worktree value is disallowed.",
      );
    }
    const resolved = await resolvePointerPathNoLexicalCollapseAsync(
      gitDirReal,
      rawVal,
      platform,
    );
    if (!resolved.ok) {
      return fail(
        isDotDotCollapseRejection(resolved)
          ? resolved.reason
          : "Refusing to run Git: external gitdir core.worktree target cannot be resolved.",
      );
    }
    let resolvedReal: string;
    try {
      if (!(await fsp.stat(resolved.resolvedReal)).isDirectory()) {
        return fail(
          "Refusing to run Git: external gitdir core.worktree target is not a directory.",
        );
      }
      resolvedReal = resolved.resolvedReal;
    } catch {
      return fail(
        "Refusing to run Git: external gitdir core.worktree target cannot be resolved.",
      );
    }
    if (isDisallowedWorktreeTarget(resolvedReal, platform)) {
      return fail(
        "Refusing to run Git: external gitdir core.worktree resolves to a disallowed directory.",
      );
    }
    if (
      matchedRoot !== undefined &&
      !sameCanonicalPath(matchedRoot, resolvedReal, platform)
    ) {
      return fail(
        "Refusing to run Git: external gitdir declares conflicting core.worktree paths.",
      );
    }
    matchedRoot = resolvedReal;
  }
  return matchedRoot
    ? { ok: true, worktreeRootReal: matchedRoot }
    : fail("Refusing to run Git: external gitdir core.worktree is missing.");
}

export async function readSafeCommonDir(
  gitDirReal: string,
  platform: NodeJS.Platform,
): Promise<SafeCommonDirResult> {
  const commonDirFile = path.join(gitDirReal, "commondir");
  let lst: BigIntStats;
  try {
    lst = await fsp.lstat(commonDirFile, { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return (await hasPlausibleGitDirStructure(gitDirReal, platform))
        ? { ok: true, commonDirReal: gitDirReal, hasCommonDirFile: false }
        : fail(
            "Refusing to run Git: repository git directory structure could not be verified.",
          );
    }
    return fail(
      "Refusing to run Git: unable to verify repository commondir metadata.",
    );
  }
  if (
    !isSafeRegularFileBigIntStat(lst) ||
    lst.size <= 0n ||
    lst.size > BigInt(MAX_GITDIR_FILE_BYTES)
  ) {
    return fail(
      "Refusing to run Git: repository commondir pointer is invalid or unsafe.",
    );
  }
  const target = await readStrictPathPointerAsync(
    commonDirFile,
    MAX_GITDIR_FILE_BYTES,
  );
  if (target === undefined || isMalformedPathLiteral(target, platform)) {
    return fail(
      "Refusing to run Git: repository commondir pointer is unreadable or malformed.",
    );
  }
  const resolved = await resolvePointerPathNoLexicalCollapseAsync(
    gitDirReal,
    target,
    platform,
  );
  if (!resolved.ok) {
    return fail(
      isDotDotCollapseRejection(resolved)
        ? resolved.reason
        : "Refusing to run Git: repository commondir target does not exist.",
    );
  }
  let commonDirReal: string;
  try {
    if (!(await fsp.stat(resolved.resolvedReal)).isDirectory()) {
      return fail(
        "Refusing to run Git: repository commondir target is not a directory.",
      );
    }
    commonDirReal = resolved.resolvedReal;
  } catch {
    return fail(
      "Refusing to run Git: repository commondir target does not exist.",
    );
  }
  if (
    (await lstatPresence(path.join(commonDirReal, "commondir"))) !== "absent"
  ) {
    return fail(
      "Refusing to run Git: nested commondir indirection is not permitted.",
    );
  }
  return (await hasPlausibleGitDirStructure(commonDirReal, platform))
    ? { ok: true, commonDirReal, hasCommonDirFile: true }
    : fail(
        "Refusing to run Git: repository commondir target is not a valid Git directory.",
      );
}

async function verifyLinkedWorktreeOwnership(
  repoRootReal: string,
  gitDirReal: string,
  platform: NodeJS.Platform,
): Promise<GitDirOwnershipResult> {
  const pathApi = platformPathApi(platform);
  const commonRes = await readSafeCommonDir(gitDirReal, platform);
  if (!commonRes.ok) return commonRes;
  if (
    !commonRes.hasCommonDirFile ||
    sameCanonicalPath(commonRes.commonDirReal, gitDirReal, platform)
  ) {
    return fail(
      "Refusing to run Git: linked worktree must reference a distinct common gitdir.",
    );
  }

  const worktreesDir = pathApi.join(commonRes.commonDirReal, "worktrees");
  try {
    const wtDirLstat = await fsp.lstat(worktreesDir);
    const gitDirLstat = await fsp.lstat(gitDirReal);
    if (
      wtDirLstat.isSymbolicLink() ||
      !wtDirLstat.isDirectory() ||
      gitDirLstat.isSymbolicLink() ||
      !gitDirLstat.isDirectory()
    ) {
      return fail("Refusing to run Git: linked worktree admin dir is unsafe.");
    }
    const wtDirReal = normalizePlatformPath(
      await fsp.realpath(worktreesDir),
      platform,
    );
    if (!sameCanonicalPath(pathApi.dirname(gitDirReal), wtDirReal, platform)) {
      return fail(
        "Refusing to run Git: linked worktree gitdir must reside directly under commondir/worktrees.",
      );
    }
  } catch {
    return fail(
      "Refusing to run Git: unable to verify linked worktree admin directory.",
    );
  }

  if (!(await hasValidHeadFile(gitDirReal))) {
    return fail(
      "Refusing to run Git: linked worktree HEAD is missing or unsafe.",
    );
  }

  const backRaw = await readStrictPathPointerAsync(
    pathApi.join(gitDirReal, "gitdir"),
    MAX_GITDIR_FILE_BYTES,
  );
  if (backRaw === undefined || isMalformedPathLiteral(backRaw, platform)) {
    return fail(
      "Refusing to run Git: linked worktree gitdir back-pointer is missing or unsafe.",
    );
  }
  const backResolved = await resolvePointerPathNoLexicalCollapseAsync(
    gitDirReal,
    backRaw,
    platform,
  );
  if (!backResolved.ok) {
    return fail(
      isDotDotCollapseRejection(backResolved)
        ? backResolved.reason
        : "Refusing to run Git: linked worktree back-pointer target cannot be resolved.",
    );
  }
  if (backResolved.leafWasSymlink) {
    return fail(
      "Refusing to run Git: linked worktree back-pointer must target a non-symlink .git file.",
    );
  }
  const backReal = backResolved.resolvedReal;
  const backBase = pathApi.basename(backReal);
  if (
    (isCaseInsensitivePlatform(platform)
      ? backBase.toLowerCase()
      : backBase) !== ".git"
  ) {
    return fail(
      "Refusing to run Git: linked worktree back-pointer must target a .git file.",
    );
  }
  if (
    !sameCanonicalPath(backReal, pathApi.join(repoRootReal, ".git"), platform)
  ) {
    return fail(
      "Refusing to run Git: linked worktree gitdir back-pointer does not match workspace .git.",
    );
  }
  const internals = await validateGitDirInternals(
    gitDirReal,
    commonRes.commonDirReal,
    platform,
  );
  if (!internals.ok) return internals;
  return {
    ok: true,
    commonDirReal: commonRes.commonDirReal,
    isVerifiedLinkedWorktree: true,
  };
}

async function verifySubmoduleParentBoundaries(
  repoRootReal: string,
  gitDirReal: string,
  platform: NodeJS.Platform,
): Promise<{ readonly ok: true } | ReasonFailure> {
  const pathApi = platformPathApi(platform);
  const fold = (s: string) =>
    isCaseInsensitivePlatform(platform) ? s.toLowerCase() : s;
  let cur = pathApi.dirname(gitDirReal);
  for (;;) {
    const parent = pathApi.dirname(cur);
    if (parent === cur) break;
    if (
      fold(pathApi.basename(cur)) === "modules" &&
      (await looksLikeAnyGitDir(parent))
    ) {
      const parentCommon = await lstatPresence(
        pathApi.join(parent, "commondir"),
      );
      if (parentCommon === "error") {
        return fail(
          "Refusing to run Git: unable to verify submodule parent repository.",
        );
      }
      if (fold(pathApi.basename(parent)) === ".git") {
        if (parentCommon !== "absent") {
          return fail(
            "Refusing to run Git: submodule parent .git directory must not contain commondir.",
          );
        }
        const parentRoot = normalizePlatformPath(
          pathApi.dirname(parent),
          platform,
        );
        const lst = await fsp.lstat(parent).catch(() => null);
        if (
          !lst ||
          lst.isSymbolicLink() ||
          !lst.isDirectory() ||
          isDisallowedWorktreeTarget(parentRoot, platform) ||
          !(await hasPlausibleGitDirStructure(parent, platform)) ||
          !isPathWithinRoot(parentRoot, repoRootReal, platform) ||
          sameCanonicalPath(parentRoot, repoRootReal, platform)
        ) {
          return fail(
            "Refusing to run Git: submodule checkout escapes verified parent repository.",
          );
        }
      } else if (parentCommon === "present") {
        const backRaw = await readStrictPathPointerAsync(
          pathApi.join(parent, "gitdir"),
          MAX_GITDIR_FILE_BYTES,
        );
        if (!backRaw || isMalformedPathLiteral(backRaw, platform)) {
          return fail(
            "Refusing to run Git: submodule parent linked worktree back-pointer is invalid.",
          );
        }
        const backResolved = await resolvePointerPathNoLexicalCollapseAsync(
          parent,
          backRaw,
          platform,
        );
        const backDotGitReal =
          backResolved.ok && !backResolved.leafWasSymlink
            ? backResolved.resolvedReal
            : "";
        const parentRoot = backDotGitReal
          ? normalizePlatformPath(pathApi.dirname(backDotGitReal), platform)
          : "";
        const linkedCheck = parentRoot
          ? await verifyLinkedWorktreeOwnership(parentRoot, parent, platform)
          : fail("invalid parent");
        if (
          !linkedCheck.ok ||
          isDisallowedWorktreeTarget(parentRoot, platform) ||
          !isPathWithinRoot(parentRoot, repoRootReal, platform) ||
          sameCanonicalPath(parentRoot, repoRootReal, platform)
        ) {
          return fail(
            "Refusing to run Git: submodule checkout escapes verified parent linked worktree.",
          );
        }
      } else {
        const cfgRoot = await resolveConfigCoreWorktreeSingleRoot(
          parent,
          platform,
        );
        if (
          !cfgRoot.ok ||
          !isPathWithinRoot(cfgRoot.worktreeRootReal, repoRootReal, platform) ||
          sameCanonicalPath(cfgRoot.worktreeRootReal, repoRootReal, platform)
        ) {
          return fail(
            "Refusing to run Git: submodule checkout escapes verified parent gitdir.",
          );
        }
      }
    }
    cur = parent;
  }
  return { ok: true };
}

/**
 * Verifies bidirectional ownership between `<repoRootReal>/.git` (a regular
 * single-link `gitdir:` file) and `gitDirReal`.
 */
export async function verifyExternalGitDirOwnership(
  repoRootReal: string,
  gitDirReal: string,
  platform: NodeJS.Platform = process.platform,
): Promise<GitDirOwnershipResult> {
  const commonPresence = await lstatPresence(
    path.join(gitDirReal, "commondir"),
  );
  if (commonPresence === "error") {
    return fail(
      "Refusing to run Git: unable to inspect gitdir commondir metadata.",
    );
  }
  const strictlyInsideRepo =
    isPathWithinRoot(repoRootReal, gitDirReal, platform) &&
    !sameCanonicalPath(repoRootReal, gitDirReal, platform);
  if (strictlyInsideRepo && commonPresence === "absent") {
    if (!(await hasPlausibleGitDirStructure(gitDirReal, platform))) {
      return fail(
        "Refusing to run Git: in-workspace gitdir structure could not be verified.",
      );
    }
    const internals = await validateGitDirInternals(
      gitDirReal,
      gitDirReal,
      platform,
    );
    if (!internals.ok) return internals;
    return {
      ok: true,
      commonDirReal: gitDirReal,
      isVerifiedLinkedWorktree: false,
    };
  }
  if (isDisallowedWorktreeTarget(repoRootReal, platform)) {
    return fail(
      "Refusing to run Git: repository root is a disallowed directory.",
    );
  }
  if (commonPresence === "present") {
    return verifyLinkedWorktreeOwnership(repoRootReal, gitDirReal, platform);
  }
  if (!(await hasPlausibleGitDirStructure(gitDirReal, platform))) {
    return fail(
      "Refusing to run Git: external gitdir structure could not be verified.",
    );
  }
  const cfgRoot = await resolveConfigCoreWorktreeSingleRoot(
    gitDirReal,
    platform,
  );
  if (!cfgRoot.ok) return cfgRoot;
  if (!sameCanonicalPath(cfgRoot.worktreeRootReal, repoRootReal, platform)) {
    return fail(
      "Refusing to run Git: external gitdir core.worktree does not match workspace root.",
    );
  }
  const parentCheck = await verifySubmoduleParentBoundaries(
    repoRootReal,
    gitDirReal,
    platform,
  );
  if (!parentCheck.ok) return parentCheck;
  const internals = await validateGitDirInternals(
    gitDirReal,
    gitDirReal,
    platform,
  );
  if (!internals.ok) return internals;
  return {
    ok: true,
    commonDirReal: gitDirReal,
    isVerifiedLinkedWorktree: false,
  };
}

type DotGitEntryInspection =
  | { readonly kind: "absent" }
  | { readonly kind: "unsafe"; readonly reason: string }
  | {
      readonly kind: "valid";
      readonly gitDirReal: string;
      readonly commonDirReal: string;
      readonly isVerifiedLinkedWorktree: boolean;
    };

async function inspectDotGitEntry(
  repoRootReal: string,
  platform: NodeJS.Platform = process.platform,
): Promise<DotGitEntryInspection> {
  const unsafe = (reason: string): DotGitEntryInspection => ({
    kind: "unsafe",
    reason,
  });
  const pathApi = platformPathApi(platform);
  const dotGit = pathApi.join(repoRootReal, ".git");
  let lst: BigIntStats;
  try {
    lst = await fsp.lstat(dotGit, { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "ENOENT" || code === "ENOTDIR"
      ? { kind: "absent" }
      : unsafe("Refusing to run Git: unable to inspect repository .git entry.");
  }
  if (lst.isSymbolicLink()) {
    return unsafe("Refusing to run Git: .git symlink is not permitted.");
  }
  if (lst.isDirectory()) {
    if ((await lstatPresence(pathApi.join(dotGit, "commondir"))) !== "absent") {
      return unsafe(
        "Refusing to run Git: .git directory must not contain a commondir file.",
      );
    }
    if (!(await looksLikeAnyGitDir(dotGit))) return { kind: "absent" };
    try {
      const headLstat = await fsp.lstat(pathApi.join(dotGit, "HEAD"), {
        bigint: true,
      });
      if (!isSafeRegularFileBigIntStat(headLstat)) {
        return unsafe(
          "Refusing to run Git: .git/HEAD must be a regular single-link file.",
        );
      }
      const gitDirReal = normalizePlatformPath(
        await fsp.realpath(dotGit),
        platform,
      );
      if (
        !sameCanonicalPath(
          gitDirReal,
          pathApi.join(repoRootReal, ".git"),
          platform,
        )
      ) {
        return unsafe(
          "Refusing to run Git: .git directory resolved outside repository root.",
        );
      }
      if (!(await hasGitObjectAndRefDirs(gitDirReal, platform))) {
        return unsafe(
          "Refusing to run Git: .git objects or refs directory is invalid or a symlink.",
        );
      }
      const internals = await validateGitDirInternals(
        gitDirReal,
        gitDirReal,
        platform,
      );
      if (!internals.ok) return unsafe(internals.reason);
      return {
        kind: "valid",
        gitDirReal,
        commonDirReal: gitDirReal,
        isVerifiedLinkedWorktree: false,
      };
    } catch {
      return unsafe("Refusing to run Git: unable to verify .git directory.");
    }
  }
  if (
    !isSafeRegularFileBigIntStat(lst) ||
    lst.size <= 0n ||
    lst.size > BigInt(MAX_GITDIR_FILE_BYTES)
  ) {
    return unsafe(
      "Refusing to run Git: .git must be a directory or a single-link regular gitdir file.",
    );
  }
  const target = await readStrictGitDirPointerAsync(
    dotGit,
    MAX_GITDIR_FILE_BYTES,
  );
  if (target === undefined) {
    return unsafe("Refusing to run Git: invalid .git gitdir pointer file.");
  }
  if (isMalformedPathLiteral(target, platform)) {
    return unsafe("Refusing to run Git: malformed .git gitdir pointer target.");
  }
  const resolved = await resolvePointerPathNoLexicalCollapseAsync(
    repoRootReal,
    target,
    platform,
  );
  if (!resolved.ok) {
    return unsafe(
      isDotDotCollapseRejection(resolved)
        ? resolved.reason
        : "Refusing to run Git: .git gitdir target cannot be resolved.",
    );
  }
  let gitDirReal: string;
  try {
    if (!(await fsp.stat(resolved.resolvedReal)).isDirectory()) {
      return unsafe(
        "Refusing to run Git: .git gitdir target is not a directory.",
      );
    }
    gitDirReal = resolved.resolvedReal;
  } catch {
    return unsafe(
      "Refusing to run Git: .git gitdir target cannot be resolved.",
    );
  }
  const owned = await verifyExternalGitDirOwnership(
    repoRootReal,
    gitDirReal,
    platform,
  );
  if (!owned.ok) return unsafe(owned.reason);
  return {
    kind: "valid",
    gitDirReal,
    commonDirReal: owned.commonDirReal,
    isVerifiedLinkedWorktree: owned.isVerifiedLinkedWorktree,
  };
}

/**
 * Pure-FS verification of `<repoRootReal>/.git` enforcing non-symlink,
 * single-link regular `.git` files and bidirectional gitdir/commondir ownership.
 */
export async function readSafeDotGitDir(
  repoRootReal: string,
  platform: NodeJS.Platform = process.platform,
): Promise<string | undefined> {
  const inspected = await inspectDotGitEntry(repoRootReal, platform);
  return inspected.kind === "valid" ? inspected.gitDirReal : undefined;
}

export async function discoverRepoBoundary(
  startDirReal: string,
  platform: NodeJS.Platform = process.platform,
): Promise<DiscoveredRepoBoundary> {
  const startNorm = normalizePlatformPath(startDirReal, platform);
  const pathApi = platformPathApi(platform);
  let dir = startNorm;
  for (;;) {
    const dotGit = await inspectDotGitEntry(dir, platform);
    if (dotGit.kind === "unsafe") {
      return { kind: "unsafe", reason: dotGit.reason };
    }
    if (dotGit.kind === "valid") {
      try {
        const repoRootReal = normalizePlatformPath(
          await fsp.realpath(dir),
          platform,
        );
        return {
          kind: "worktree",
          repoRootReal,
          gitDirReal: dotGit.gitDirReal,
          commonDirReal: dotGit.commonDirReal,
          isVerifiedLinkedWorktree: dotGit.isVerifiedLinkedWorktree,
        };
      } catch {
        return {
          kind: "unsafe",
          reason: "Refusing to run Git: unable to resolve repository root.",
        };
      }
    }
    if (await looksLikeAnyGitDir(dir)) {
      if (
        sameCanonicalPath(dir, startNorm, platform) &&
        (await isSafeStandaloneGitDir(dir, platform))
      ) {
        return { kind: "standalone", gitDirReal: dir, commonDirReal: dir };
      }
      return {
        kind: "unsafe",
        reason: "Refusing to run Git: unsafe standalone git directory.",
      };
    }
    const parent = pathApi.dirname(dir);
    if (parent === dir) return { kind: "none" };
    dir = parent;
  }
}

export async function findNearestRepoDotGit(
  startDirReal: string,
  platform: NodeJS.Platform = process.platform,
): Promise<RepoDotGitInfo | undefined> {
  const boundary = await discoverRepoBoundary(startDirReal, platform);
  return boundary.kind === "worktree"
    ? {
        repoRootReal: boundary.repoRootReal,
        gitDirReal: boundary.gitDirReal,
        commonDirReal: boundary.commonDirReal,
        isVerifiedLinkedWorktree: boundary.isVerifiedLinkedWorktree,
      }
    : undefined;
}
