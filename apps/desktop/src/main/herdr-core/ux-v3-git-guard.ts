import type { BigIntStats } from "node:fs";
import { lstat, realpath, stat } from "node:fs/promises";
import path from "node:path";

import {
  runHardenedGit,
  type GitHardeningSession,
} from "../companion/git-hardening.js";
import {
  discoverRepoBoundary,
  verifyExternalGitDirOwnership,
} from "../companion/git-hardening-gitdir.js";
import { validateRepoLocalConfigFiles } from "../companion/git-hardening-includes.js";
import {
  isContainedRealDirectory,
  validateGitDirInternals,
} from "../companion/git-hardening-internals.js";
import {
  parseStrictGitDirPointerString,
  parseStrictPathPointerString,
  validateWorkspaceGitControlFiles,
} from "../companion/git-hardening-metadata.js";
import { resolvePointerPathNoLexicalCollapseAsync } from "../companion/git-hardening-pointer-resolve.js";
import {
  isHardlinkedRegularFile,
  isValidPreOpenRegularFileIdentity,
} from "../companion/workspace-path-guard.js";
import { normalizePlatformPath } from "../local-models-storage.js";
import {
  hasContainedRegularFile,
  readBoundedRegularFileUtf8,
} from "./ux-v3-file-io.js";

export const UX_V3_GIT_TIMEOUT_MS = 10_000;

export const UX_V3_GIT_EXEC_BASE = {
  timeout: UX_V3_GIT_TIMEOUT_MS,
  killSignal: "SIGKILL" as const,
  windowsHide: true,
};

const MAX_GIT_REF_FILE_BYTES = 64 * 1024;
const MAX_GIT_PACKED_REFS_BYTES = 8 * 1024 * 1024;

function isPathWithinDir(realBaseDir: string, candidatePath: string): boolean {
  const rel = path.relative(realBaseDir, candidatePath);
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function isValidGitRefName(ref: string): boolean {
  if (!ref || ref.length > 1024) return false;
  if (
    ref === "@" ||
    ref.startsWith("-") ||
    ref.startsWith("/") ||
    ref.endsWith("/") ||
    ref.endsWith(".") ||
    ref.includes("//") ||
    ref.includes("..") ||
    ref.includes("@{")
  ) {
    return false;
  }
  for (let i = 0; i < ref.length; i += 1) {
    const code = ref.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return false;
    const ch = ref[i]!;
    if (
      ch === "~" ||
      ch === "^" ||
      ch === ":" ||
      ch === "?" ||
      ch === "*" ||
      ch === "[" ||
      ch === "\\"
    ) {
      return false;
    }
  }
  for (const seg of ref.split("/")) {
    if (!seg || seg.startsWith(".") || seg.endsWith(".lock")) {
      return false;
    }
  }
  return true;
}

async function readContainedRefFile(
  realBaseDir: string,
  relRefPath: string,
  maxBytes: number = MAX_GIT_REF_FILE_BYTES,
): Promise<string | null> {
  const fullPath = path.resolve(realBaseDir, ...relRefPath.split("/"));
  if (!isPathWithinDir(realBaseDir, fullPath)) {
    throw new Error("Git ref path escapes repository git directory");
  }
  let realTarget: string;
  try {
    realTarget = await realpath(fullPath);
  } catch {
    return null;
  }
  if (!isPathWithinDir(realBaseDir, realTarget)) {
    throw new Error("Git ref symlink escapes repository git directory");
  }
  return readBoundedRegularFileUtf8(realTarget, maxBytes);
}

async function isResolvedDirectory(
  realBaseDir: string,
  relName: string,
): Promise<boolean> {
  const fullPath = path.resolve(realBaseDir, relName);
  if (!isPathWithinDir(realBaseDir, fullPath)) return false;
  const linfo = await lstat(fullPath).catch(() => null);
  if (!linfo || linfo.isSymbolicLink() || !linfo.isDirectory()) return false;
  const realTarget = await realpath(fullPath).catch(() => null);
  if (!realTarget || !isPathWithinDir(realBaseDir, realTarget)) return false;
  const targetInfo = await stat(realTarget).catch(() => null);
  return Boolean(targetInfo?.isDirectory());
}

async function isPlausibleCommonGitDir(
  realDir: string,
  checkRegularFile: typeof hasContainedRegularFile = hasContainedRegularFile,
): Promise<boolean> {
  const dirInfo = await stat(realDir).catch(() => null);
  if (!dirInfo?.isDirectory()) return false;
  if (!(await isResolvedDirectory(realDir, "objects"))) return false;
  if (
    await checkRegularFile(
      realDir,
      "HEAD",
      MAX_GIT_REF_FILE_BYTES,
      isPathWithinDir,
    )
  ) {
    return true;
  }
  return checkRegularFile(
    realDir,
    "packed-refs",
    MAX_GIT_PACKED_REFS_BYTES,
    isPathWithinDir,
  );
}

async function assertRegularOrAbsentControlFile(
  targetPath: string,
  label: string,
): Promise<void> {
  let lst: BigIntStats;
  try {
    lst = await lstat(targetPath, { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return;
    throw new Error(`Refusing to run Git: unable to inspect ${label}`, {
      cause: error,
    });
  }
  if (
    lst.isSymbolicLink() ||
    lst.isFIFO() ||
    lst.isSocket() ||
    lst.isBlockDevice() ||
    lst.isCharacterDevice() ||
    !lst.isFile() ||
    isHardlinkedRegularFile(lst) ||
    !isValidPreOpenRegularFileIdentity(lst)
  ) {
    throw new Error(
      `Refusing to run Git: ${label} must be a regular single-link non-symlink file`,
    );
  }
}

async function assertSafeValidatedGitRepo(
  repoRootReal: string | undefined,
  gitDirReal: string,
  commonDirReal: string,
  isVerifiedLinkedWorktree = false,
): Promise<void> {
  if (repoRootReal) {
    await assertRegularOrAbsentControlFile(
      path.join(repoRootReal, ".gitattributes"),
      ".gitattributes",
    );
    await assertRegularOrAbsentControlFile(
      path.join(repoRootReal, ".gitignore"),
      ".gitignore",
    );
    const wsControlRes = await validateWorkspaceGitControlFiles(
      repoRootReal,
      process.platform,
    );
    if (!wsControlRes.ok) {
      throw new Error(wsControlRes.reason);
    }
  }
  const internals = await validateGitDirInternals(
    gitDirReal,
    commonDirReal,
    process.platform,
  );
  if (!internals.ok) {
    throw new Error(internals.reason);
  }
  const cfgCheck = await validateRepoLocalConfigFiles({
    repoRootReal,
    gitDirReal,
    commonDirReal,
    isVerifiedLinkedWorktree,
    platform: process.platform,
  });
  if (!cfgCheck.ok) {
    throw new Error(cfgCheck.reason);
  }
}

async function assertSafeExtraShadowGitDir(
  extraGitDir: string,
  allowedCommonDirReal: string | undefined,
): Promise<void> {
  let lst: BigIntStats;
  try {
    lst = await lstat(extraGitDir, { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return;
    throw new Error("Refusing to run Git: unable to inspect shadow GIT_DIR", {
      cause: error,
    });
  }
  if (lst.isSymbolicLink() || !lst.isDirectory()) {
    throw new Error(
      "Refusing to run Git: shadow GIT_DIR must be a real non-symlink directory",
    );
  }
  const extraGitDirReal = normalizePlatformPath(
    await realpath(extraGitDir),
    process.platform,
  );
  const allowedAlternateObjectDirs = [path.join(extraGitDirReal, "objects")];
  if (allowedCommonDirReal) {
    allowedAlternateObjectDirs.push(path.join(allowedCommonDirReal, "objects"));
  }
  const internals = await validateGitDirInternals(
    extraGitDirReal,
    extraGitDirReal,
    process.platform,
    { allowedAlternateObjectDirs },
  );
  if (!internals.ok) {
    throw new Error(internals.reason);
  }
  const cfgCheck = await validateRepoLocalConfigFiles({
    gitDirReal: extraGitDirReal,
    commonDirReal: extraGitDirReal,
    platform: process.platform,
  });
  if (!cfgCheck.ok) {
    throw new Error(cfgCheck.reason);
  }
}

function extractSubprocessGitDir(
  extraGitDirOrEnv?: string | Readonly<Record<string, string | undefined>>,
): string | undefined {
  if (typeof extraGitDirOrEnv === "string") return extraGitDirOrEnv;
  if (!extraGitDirOrEnv) return undefined;
  for (const [key, value] of Object.entries(extraGitDirOrEnv)) {
    if (key.toUpperCase() === "GIT_DIR" && value) return value;
  }
  return undefined;
}

/**
 * Non-blocking `lstat` pre-check before any `ux-v3` Git invocation. Enforces
 * repository `.git` boundary, internal directories, single-link control files,
 * confined `objects/info/alternates` (permitting a verified shadow repo's
 * alternate pointing strictly to its own verified repository's `commonDir`),
 * and confined repo-local `[include]` targets.
 */
export async function assertSafeUxV3GitControlFiles(
  cwd: string,
  extraGitDirOrEnv?: string | Readonly<Record<string, string | undefined>>,
): Promise<void> {
  const cwdReal = normalizePlatformPath(await realpath(cwd), process.platform);
  await assertRegularOrAbsentControlFile(
    path.join(cwdReal, ".gitattributes"),
    ".gitattributes",
  );
  await assertRegularOrAbsentControlFile(
    path.join(cwdReal, ".gitignore"),
    ".gitignore",
  );
  const boundary = await discoverRepoBoundary(cwdReal, process.platform);
  if (boundary.kind === "unsafe") {
    throw new Error(boundary.reason);
  }
  let verifiedCommonDirReal: string | undefined;
  if (boundary.kind === "worktree" || boundary.kind === "standalone") {
    verifiedCommonDirReal = boundary.commonDirReal;
    await assertSafeValidatedGitRepo(
      boundary.kind === "worktree" ? boundary.repoRootReal : undefined,
      boundary.gitDirReal,
      boundary.commonDirReal,
      boundary.kind === "worktree" && boundary.isVerifiedLinkedWorktree,
    );
  }
  const extraGitDir = extractSubprocessGitDir(extraGitDirOrEnv);
  if (extraGitDir) {
    await assertSafeExtraShadowGitDir(extraGitDir, verifiedCommonDirReal);
  }
}

/**
 * Resolves and validates `(gitDir, commonDir)` for `ux-v3` checkpoint and
 * landed-check flows with non-symlink, single-link, bidirectional ownership,
 * and FIFO control-file enforcement.
 */
export async function resolveSafeUxV3GitDirs(
  repoRoot: string,
  checkRegularFile: typeof hasContainedRegularFile = hasContainedRegularFile,
): Promise<{ readonly gitDir: string; readonly commonDir: string }> {
  const repoRootReal = await realpath(repoRoot);
  const dotGit = path.join(repoRootReal, ".git");
  const info = await lstat(dotGit, { bigint: true });
  if (info.isSymbolicLink()) {
    throw new Error("Not a valid git directory: symlink .git is not permitted");
  }

  if (info.isDirectory()) {
    const realGitDir = await realpath(dotGit);
    const gitDirInfo = await stat(realGitDir).catch(() => null);
    if (
      !gitDirInfo?.isDirectory() ||
      !(await checkRegularFile(
        realGitDir,
        "HEAD",
        MAX_GIT_REF_FILE_BYTES,
        isPathWithinDir,
      ))
    ) {
      throw new Error("Not a valid git directory");
    }
    const commonLstat = await lstat(path.join(realGitDir, "commondir"), {
      bigint: true,
    }).catch(() => null);
    if (commonLstat) {
      await readContainedRefFile(realGitDir, "commondir");
      throw new Error(
        "Not a valid git common directory: commondir is not allowed in a .git directory",
      );
    }
    if (!(await isPlausibleCommonGitDir(realGitDir, checkRegularFile))) {
      throw new Error("Not a valid git common directory");
    }
    await assertSafeValidatedGitRepo(repoRootReal, realGitDir, realGitDir);
    return { gitDir: realGitDir, commonDir: realGitDir };
  }

  if (!info.isFile()) {
    throw new Error("Not a valid git directory: unsupported .git entry type");
  }
  if (
    isHardlinkedRegularFile(info) ||
    !isValidPreOpenRegularFileIdentity(info)
  ) {
    throw new Error(
      "Not a valid git directory: hardlinked .git is not permitted",
    );
  }
  const rawFile = await readBoundedRegularFileUtf8(
    dotGit,
    MAX_GIT_REF_FILE_BYTES,
  );
  const target = parseStrictGitDirPointerString(rawFile);
  if (!target) {
    throw new Error("Not a valid git directory: invalid .git gitdir pointer");
  }
  const resolvedGitDir = await resolvePointerPathNoLexicalCollapseAsync(
    repoRootReal,
    target,
    process.platform,
  );
  if (!resolvedGitDir.ok) {
    throw new Error(`Not a valid git directory: ${resolvedGitDir.reason}`);
  }
  const realGitDir = resolvedGitDir.resolvedReal;
  const gitDirInfo = await stat(realGitDir).catch(() => null);
  if (
    !gitDirInfo?.isDirectory() ||
    !(await checkRegularFile(
      realGitDir,
      "HEAD",
      MAX_GIT_REF_FILE_BYTES,
      isPathWithinDir,
    ))
  ) {
    throw new Error("Not a valid git directory");
  }

  const owned = await verifyExternalGitDirOwnership(
    repoRootReal,
    realGitDir,
    process.platform,
  );
  if (!owned.ok) {
    throw new Error(`Not a valid git directory: ${owned.reason}`);
  }
  const realCommonDir = owned.commonDirReal;
  if (!(await isPlausibleCommonGitDir(realCommonDir, checkRegularFile))) {
    throw new Error("Not a valid git common directory");
  }
  await assertSafeValidatedGitRepo(
    repoRootReal,
    realGitDir,
    realCommonDir,
    owned.isVerifiedLinkedWorktree,
  );
  return { gitDir: realGitDir, commonDir: realCommonDir };
}

function isHexOid(s: string): boolean {
  return /^[0-9a-f]{40,64}$/iu.test(s);
}

/**
 * Reports whether an already-validated `(gitDir, commonDir)` repository uses
 * Git's Reftable ref storage backend.
 */
export async function isReftableRepoAsync(
  gitDir: string,
  commonDir: string,
): Promise<boolean> {
  const realGitDir = await realpath(gitDir);
  if (
    await isContainedRealDirectory(realGitDir, ["reftable"], process.platform)
  ) {
    return true;
  }
  const realCommonDir =
    commonDir === gitDir ? realGitDir : await realpath(commonDir);
  if (
    realCommonDir !== realGitDir &&
    (await isContainedRealDirectory(
      realCommonDir,
      ["reftable"],
      process.platform,
    ))
  ) {
    return true;
  }
  const rawHead = await readContainedRefFile(realGitDir, "HEAD");
  return parseStrictPathPointerString(rawHead) === "ref: refs/heads/.invalid";
}

/**
 * Resolves the current HEAD branch name (or detached commit OID) for a
 * validated Reftable repository using hardened read-only Git commands.
 */
export async function readHeadBranchReftableAsync(
  absRepo: string,
  probeSession: GitHardeningSession,
): Promise<string> {
  await assertSafeUxV3GitControlFiles(absRepo);
  const symRes = await runHardenedGit(
    absRepo,
    ["symbolic-ref", "--short", "HEAD"],
    {
      timeoutMs: UX_V3_GIT_TIMEOUT_MS,
      maxBuffer: MAX_GIT_REF_FILE_BYTES,
      probeSession,
    },
  );
  if (symRes.ok) {
    const branch = symRes.stdout.replace(/\r?\n$/u, "");
    if (!branch || !isValidGitRefName(branch)) {
      throw new Error("Invalid symbolic HEAD ref");
    }
    return branch;
  }
  if (symRes.blocked) {
    throw new Error(
      symRes.reason ?? "Repository Git configuration was blocked.",
    );
  }
  // Detached HEAD fails `symbolic-ref`; resolve commit OID to match files-backend semantics.
  const revRes = await runHardenedGit(
    absRepo,
    ["rev-parse", "--verify", "--end-of-options", "HEAD^{commit}"],
    {
      timeoutMs: UX_V3_GIT_TIMEOUT_MS,
      maxBuffer: MAX_GIT_REF_FILE_BYTES,
      probeSession,
    },
  );
  if (revRes.ok) {
    const oid = revRes.stdout.trim();
    if (isHexOid(oid)) return oid.toLowerCase();
  }
  if (!revRes.ok && revRes.blocked) {
    throw new Error(
      revRes.reason ?? "Repository Git configuration was blocked.",
    );
  }
  throw new Error("Git HEAD not found");
}

/**
 * Resolves a validated ref name or commit OID to its commit SHA for a
 * validated Reftable repository using hardened read-only `git rev-parse`.
 */
export async function resolveRefReftableAsync(
  absRepo: string,
  ref: string,
  probeSession: GitHardeningSession,
): Promise<string> {
  const trimmed = ref.trim();
  if (isHexOid(trimmed)) return trimmed.toLowerCase();
  if (!isValidGitRefName(trimmed)) {
    throw new Error("Invalid git ref name");
  }
  await assertSafeUxV3GitControlFiles(absRepo);
  const res = await runHardenedGit(
    absRepo,
    ["rev-parse", "--verify", "--end-of-options", `${trimmed}^{commit}`],
    {
      timeoutMs: UX_V3_GIT_TIMEOUT_MS,
      maxBuffer: MAX_GIT_REF_FILE_BYTES,
      probeSession,
    },
  );
  if (!res.ok) {
    if (res.blocked) {
      throw new Error(
        res.reason ?? "Repository Git configuration was blocked.",
      );
    }
    throw new Error(`Ref not found: ${trimmed}`);
  }
  const oid = res.stdout.trim();
  if (!isHexOid(oid)) {
    throw new Error(`Ref not found: ${trimmed}`);
  }
  return oid.toLowerCase();
}

/**
 * Detects the default base branch (`main` or `master`) for a validated
 * Reftable repository using hardened read-only `git rev-parse`.
 */
export async function detectReftableBaseRefAsync(
  absRepo: string,
  probeSession: GitHardeningSession,
): Promise<string> {
  await assertSafeUxV3GitControlFiles(absRepo);
  for (const cand of ["main", "master"]) {
    const res = await runHardenedGit(
      absRepo,
      ["rev-parse", "--verify", "--end-of-options", `${cand}^{commit}`],
      {
        timeoutMs: UX_V3_GIT_TIMEOUT_MS,
        maxBuffer: MAX_GIT_REF_FILE_BYTES,
        probeSession,
      },
    );
    if (res.ok && isHexOid(res.stdout.trim())) return cand;
    if (!res.ok && res.blocked) {
      throw new Error(
        res.reason ?? "Repository Git configuration was blocked.",
      );
    }
  }
  return "main";
}
