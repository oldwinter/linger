import type { Stats } from "node:fs";
import * as fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  isAbsolutePlatformPath,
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
  KNOWN_GIT_CONFIG_SCOPES,
  MAX_DYNAMIC_GIT_DRIVERS,
  REPO_LOCAL_CONFIG_SCOPES,
} from "./git-hardening-policy.js";
import {
  hasSensitiveDirectorySegment,
  hasWindowsAdsPath,
  isDisallowedPosixSystemPath,
  isHardlinkedRegularFile,
  readConfinedRegularFileAsync,
  tryNativeRealpathSync,
} from "./workspace-path-guard.js";

const MAX_GITDIR_FILE_BYTES = 4096;
const GIT_HEAD_CONTENT_RE =
  /^(?:ref:[ \t]*refs\/[^\r\n\0]+|[0-9a-fA-F]{40,64})$/u;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/u;
const DOT_GIT_RELATIVE_ORIGIN_RE = /^(?:\.[\\/])?\.git(?:[\\/]|$)/u;

function platformPathApi(platform: NodeJS.Platform): typeof path.posix {
  return platform === "win32" ? path.win32 : path.posix;
}

export interface RepoDotGitInfo {
  readonly repoRootReal: string;
  readonly gitDirReal: string;
}

export type CoreWorktreeValidationResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

export interface ValidateRepoLocalCoreWorktreeOptions {
  readonly cwd: string;
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly timeout: number;
  readonly execConfigProbe: (
    cwd: string,
    platform: NodeJS.Platform,
    env: NodeJS.ProcessEnv,
    timeout: number,
    modeArgs: readonly string[],
  ) => Promise<{ readonly stdout: Buffer; readonly stderr: Buffer }>;
  readonly decodeProbeEntries: (
    rawStdout: Buffer | string,
  ) =>
    | { readonly ok: true; readonly entries: readonly string[] }
    | { readonly ok: false; readonly reason: string };
  readonly resolveOriginFile: (
    cwd: string,
    originRaw: string,
  ) => Promise<string | undefined>;
  readonly formatExecDetail: (error: unknown, fallback: string) => string;
}

function sameCanonicalPath(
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

/**
 * Reports whether `targetPath` names a disallowed OS, home, temp root, or
 * sensitive credential/metadata directory for a `core.worktree` redirect.
 */
export function isDisallowedWorktreeTarget(
  targetPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const trimmed = targetPath.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(targetPath)) return true;
  if (isDisallowedWindowsWorkspaceRoot(trimmed)) return true;
  if (hasWindowsAdsPath(trimmed, platform)) return true;
  if (hasSensitiveDirectorySegment(trimmed)) return true;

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

  const pathApi = platform === "win32" ? path.win32 : path.posix;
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
    sameCanonicalPath(normalized, tmpReal, platform)
  ) {
    return true;
  }

  if (hasSensitiveDirectorySegment(normalized)) return true;
  return isDisallowedPosixSystemPath(normalized, allowedTempBasesLower);
}

/**
 * Pure-FS verification of `<repoRootReal>/.git`: accepts only a non-symlink
 * `.git` directory or a regular non-symlink, non-hardlinked `.git` file whose
 * `gitdir:` pointer resolves to an existing directory.
 */
export async function readSafeDotGitDir(
  repoRootReal: string,
  platform: NodeJS.Platform = process.platform,
): Promise<string | undefined> {
  const dotGit = path.join(repoRootReal, ".git");
  let lst: Stats;
  try {
    lst = await fsp.lstat(dotGit);
  } catch {
    return undefined;
  }
  if (lst.isSymbolicLink()) return undefined;
  if (lst.isDirectory()) {
    try {
      return normalizePlatformPath(await fsp.realpath(dotGit), platform);
    } catch {
      return undefined;
    }
  }
  if (!lst.isFile()) return undefined;
  if (
    isHardlinkedRegularFile(lst) ||
    lst.size <= 0 ||
    lst.size > MAX_GITDIR_FILE_BYTES
  ) {
    return undefined;
  }
  const readRes = await readConfinedRegularFileAsync(
    dotGit,
    MAX_GITDIR_FILE_BYTES,
  );
  if (!readRes.ok || readRes.sizeBytes > MAX_GITDIR_FILE_BYTES) {
    return undefined;
  }
  const raw = readRes.bytes
    .toString("utf8")
    .replace(/\r?\n$/u, "")
    .trim();
  if (!raw.startsWith("gitdir:")) return undefined;
  const target = raw.slice("gitdir:".length).trim();
  if (!target || CONTROL_CHAR_RE.test(target)) return undefined;
  if (hasWindowsAdsPath(target, platform)) return undefined;
  const resolved = path.isAbsolute(target)
    ? target
    : path.resolve(repoRootReal, target);
  try {
    const st = await fsp.stat(resolved);
    if (!st.isDirectory()) return undefined;
    return normalizePlatformPath(await fsp.realpath(resolved), platform);
  } catch {
    return undefined;
  }
}

/**
 * Walks upward from `startDirReal` to the nearest `.git` boundary without
 * invoking Git. Stops immediately at the first `.git` entry so an invalid
 * symlinked or hardlinked child `.git` never falls through to an outer repo.
 */
export async function findNearestRepoDotGit(
  startDirReal: string,
  platform: NodeJS.Platform = process.platform,
): Promise<RepoDotGitInfo | undefined> {
  let dir = normalizePlatformPath(startDirReal, platform);
  for (;;) {
    const dotGit = path.join(dir, ".git");
    let foundDotGit = false;
    try {
      await fsp.lstat(dotGit);
      foundDotGit = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return undefined;
    }
    if (foundDotGit) {
      const gitDirReal = await readSafeDotGitDir(dir, platform);
      if (!gitDirReal) return undefined;
      try {
        const repoRootReal = normalizePlatformPath(
          await fsp.realpath(dir),
          platform,
        );
        return { repoRootReal, gitDirReal };
      } catch {
        return undefined;
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

async function hasPlausibleGitDirStructure(dirReal: string): Promise<boolean> {
  const headRead = await readConfinedRegularFileAsync(
    path.join(dirReal, "HEAD"),
    MAX_GITDIR_FILE_BYTES,
  );
  if (
    !headRead.ok ||
    headRead.sizeBytes > MAX_GITDIR_FILE_BYTES ||
    !GIT_HEAD_CONTENT_RE.test(headRead.bytes.toString("utf8").trim())
  ) {
    return false;
  }
  const isDir = (sub: string) =>
    fsp
      .stat(path.join(dirReal, sub))
      .then((s) => s.isDirectory())
      .catch(() => false);
  return (
    (await isDir("objects")) &&
    ((await isDir("refs")) || (await isDir("reftable")))
  );
}

async function isSafeStandaloneGitDir(
  dirReal: string,
  platform: NodeJS.Platform,
): Promise<boolean> {
  return (
    !isDisallowedWorktreeTarget(dirReal, platform) &&
    hasPlausibleGitDirStructure(dirReal)
  );
}

type SafeCommonDirResult =
  | { readonly ok: true; readonly commonDirReal: string }
  | { readonly ok: false; readonly reason: string };

async function readSafeCommonDir(
  gitDirReal: string,
  platform: NodeJS.Platform,
): Promise<SafeCommonDirResult> {
  const fail = (reason: string): SafeCommonDirResult => ({ ok: false, reason });
  const pathApi = platformPathApi(platform);
  const commonDirFile = path.join(gitDirReal, "commondir");
  let lst: Stats;
  try {
    lst = await fsp.lstat(commonDirFile);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return (await hasPlausibleGitDirStructure(gitDirReal))
        ? { ok: true, commonDirReal: gitDirReal }
        : fail(
            "Refusing to run Git: repository git directory structure could not be verified.",
          );
    }
    return fail(
      "Refusing to run Git: unable to verify repository commondir metadata.",
    );
  }
  if (
    lst.isSymbolicLink() ||
    !lst.isFile() ||
    isHardlinkedRegularFile(lst) ||
    lst.size <= 0 ||
    lst.size > MAX_GITDIR_FILE_BYTES
  ) {
    return fail(
      "Refusing to run Git: repository commondir pointer is invalid or unsafe.",
    );
  }
  const readRes = await readConfinedRegularFileAsync(
    commonDirFile,
    MAX_GITDIR_FILE_BYTES,
  );
  if (!readRes.ok || readRes.sizeBytes > MAX_GITDIR_FILE_BYTES) {
    return fail(
      "Refusing to run Git: repository commondir pointer could not be read safely.",
    );
  }
  const target = readRes.bytes
    .toString("utf8")
    .replace(/\r?\n$/u, "")
    .trim();
  if (
    !target ||
    CONTROL_CHAR_RE.test(target) ||
    hasWindowsAdsPath(target, platform) ||
    (platform === "win32" && isWindowsDeviceNamespacePath(target))
  ) {
    return fail(
      "Refusing to run Git: repository commondir pointer is malformed.",
    );
  }
  const resolved = isAbsolutePlatformPath(target, platform)
    ? target
    : pathApi.resolve(gitDirReal, target);
  let commonDirReal: string;
  try {
    const st = await fsp.stat(resolved);
    if (!st.isDirectory()) {
      return fail(
        "Refusing to run Git: repository commondir target is not a directory.",
      );
    }
    commonDirReal = normalizePlatformPath(
      await fsp.realpath(resolved),
      platform,
    );
  } catch {
    return fail(
      "Refusing to run Git: repository commondir target does not exist.",
    );
  }
  return (await hasPlausibleGitDirStructure(commonDirReal))
    ? { ok: true, commonDirReal }
    : fail(
        "Refusing to run Git: repository commondir target is not a valid Git directory.",
      );
}

type OriginFileVerifyResult =
  | { readonly ok: true; readonly originFileReal: string }
  | { readonly ok: false; readonly missing?: boolean; readonly reason: string };

async function verifyConfinedOriginFile(
  candidatePath: string,
  allowedRoots: readonly string[],
  platform: NodeJS.Platform,
): Promise<OriginFileVerifyResult> {
  let lst: Stats;
  try {
    lst = await fsp.lstat(candidatePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "ENOENT" || code === "ENOTDIR"
      ? {
          ok: false,
          missing: true,
          reason:
            "Refusing to run Git: local core.worktree config origin could not be verified.",
        }
      : {
          ok: false,
          reason:
            "Refusing to run Git: local core.worktree config origin is unreadable.",
        };
  }
  if (lst.isSymbolicLink() || !lst.isFile() || isHardlinkedRegularFile(lst)) {
    return {
      ok: false,
      reason:
        "Refusing to run Git: local core.worktree config origin must be a regular non-symlink, non-hardlinked file.",
    };
  }
  let originFileReal: string;
  try {
    originFileReal = normalizePlatformPath(
      await fsp.realpath(candidatePath),
      platform,
    );
    const realStat = await fsp.lstat(originFileReal);
    if (
      realStat.isSymbolicLink() ||
      !realStat.isFile() ||
      isHardlinkedRegularFile(realStat)
    ) {
      return {
        ok: false,
        reason:
          "Refusing to run Git: local core.worktree config origin is not a regular file.",
      };
    }
  } catch {
    return {
      ok: false,
      reason:
        "Refusing to run Git: local core.worktree config origin is unreadable.",
    };
  }
  if (
    !allowedRoots.some((root) =>
      isPathWithinRoot(root, originFileReal, platform),
    )
  ) {
    return {
      ok: false,
      reason:
        "Refusing to run Git: local core.worktree config origin escapes the verified repository boundary.",
    };
  }
  return { ok: true, originFileReal };
}

async function resolveAndVerifyCoreWorktreeOriginFile(options: {
  readonly originRaw: string;
  readonly cwdReal: string;
  readonly repoRootReal: string | undefined;
  readonly gitDirReal: string;
  readonly commonDirReal: string;
  readonly standaloneGitDir: boolean;
  readonly allowedOriginRoots: readonly string[];
  readonly platform: NodeJS.Platform;
  readonly resolveOriginFile: ValidateRepoLocalCoreWorktreeOptions["resolveOriginFile"];
}): Promise<
  | { readonly ok: true; readonly originFileReal: string }
  | { readonly ok: false; readonly reason: string }
> {
  const {
    originRaw,
    cwdReal,
    repoRootReal,
    gitDirReal,
    commonDirReal,
    standaloneGitDir,
    allowedOriginRoots,
    platform,
    resolveOriginFile,
  } = options;
  const pathApi = platformPathApi(platform);
  const unverified = {
    ok: false as const,
    reason:
      "Refusing to run Git: local core.worktree config origin could not be verified.",
  };

  if (
    !originRaw ||
    originRaw.length > MAX_GITDIR_FILE_BYTES ||
    CONTROL_CHAR_RE.test(originRaw) ||
    hasWindowsAdsPath(originRaw, platform) ||
    (platform === "win32" && isWindowsDeviceNamespacePath(originRaw))
  ) {
    return unverified;
  }

  const candidates: string[] = [];
  const pushCandidate = (candidate: string | undefined): void => {
    if (
      candidate &&
      !candidates.some((existing) =>
        sameCanonicalPath(existing, candidate, platform),
      )
    ) {
      candidates.push(candidate);
    }
  };

  const isAbsOrigin = isAbsolutePlatformPath(originRaw, platform);
  const isDotGitRelative =
    !isAbsOrigin &&
    !standaloneGitDir &&
    DOT_GIT_RELATIVE_ORIGIN_RE.test(originRaw);

  if (isAbsOrigin) {
    pushCandidate(originRaw);
  } else if (isDotGitRelative && repoRootReal) {
    // Git emits `.git/...` origins relative to the repository worktree root
    // even when invoked from a nested subdirectory.
    pushCandidate(pathApi.resolve(repoRootReal, originRaw));
  } else {
    pushCandidate(pathApi.resolve(gitDirReal, originRaw));
    pushCandidate(pathApi.resolve(commonDirReal, originRaw));
    if (!standaloneGitDir) {
      if (repoRootReal) pushCandidate(pathApi.resolve(repoRootReal, originRaw));
      pushCandidate(pathApi.resolve(cwdReal, originRaw));
    }
  }

  for (const candidate of candidates) {
    const checked = await verifyConfinedOriginFile(
      candidate,
      allowedOriginRoots,
      platform,
    );
    if (checked.ok) return checked;
    if (!checked.missing) return { ok: false, reason: checked.reason };
  }

  if (!isAbsOrigin && !isDotGitRelative) {
    const fallbackOrigin = await resolveOriginFile(cwdReal, originRaw);
    if (
      fallbackOrigin &&
      !candidates.some((existing) =>
        sameCanonicalPath(existing, fallbackOrigin, platform),
      )
    ) {
      const checked = await verifyConfinedOriginFile(
        fallbackOrigin,
        allowedOriginRoots,
        platform,
      );
      if (checked.ok) return checked;
      if (!checked.missing) return { ok: false, reason: checked.reason };
    }
  }

  return unverified;
}

interface ConfinedWorktreeCandidateOptions {
  readonly candidatePath: string;
  readonly cwdReal: string;
  readonly gitDirReal: string;
  readonly commonDirReal: string;
  readonly standaloneGitDir: boolean;
  readonly allowCommonMainWorktree: boolean;
  readonly platform: NodeJS.Platform;
}

async function isConfinedWorktreeCandidate(
  options: ConfinedWorktreeCandidateOptions,
): Promise<CoreWorktreeValidationResult> {
  const {
    candidatePath,
    cwdReal,
    gitDirReal,
    commonDirReal,
    standaloneGitDir,
    allowCommonMainWorktree,
    platform,
  } = options;
  const fail = (reason: string): CoreWorktreeValidationResult => ({
    ok: false,
    reason,
  });
  if (isDisallowedWorktreeTarget(candidatePath, platform)) {
    return fail(
      "Refusing to run Git: local core.worktree targets a disallowed or sensitive directory.",
    );
  }

  let resolvedTarget: string;
  try {
    const realTarget = await fsp.realpath(candidatePath);
    const st = await fsp.stat(realTarget);
    if (!st.isDirectory()) {
      return fail(
        "Refusing to run Git: local core.worktree target is not a directory.",
      );
    }
    resolvedTarget = normalizePlatformPath(realTarget, platform);
  } catch {
    return fail(
      "Refusing to run Git: local core.worktree target does not exist or cannot be resolved.",
    );
  }

  if (isDisallowedWorktreeTarget(resolvedTarget, platform)) {
    return fail(
      "Refusing to run Git: local core.worktree resolves to a disallowed or sensitive directory.",
    );
  }

  if (
    !standaloneGitDir &&
    sameCanonicalPath(resolvedTarget, cwdReal, platform)
  ) {
    return { ok: true };
  }

  if (
    !standaloneGitDir &&
    isPathWithinRoot(resolvedTarget, cwdReal, platform)
  ) {
    const targetGitDir = await readSafeDotGitDir(resolvedTarget, platform);
    if (targetGitDir && sameCanonicalPath(targetGitDir, gitDirReal, platform)) {
      return { ok: true };
    }
  }

  // Linked worktrees inherit repo-local `core.worktree` from their shared
  // commonDir config (which Git ignores for the linked worktree itself). Allow
  // only when `<resolvedTarget>/.git` points directly back to `commonDirReal`.
  if (!standaloneGitDir && allowCommonMainWorktree) {
    const targetGitDir = await readSafeDotGitDir(resolvedTarget, platform);
    if (
      targetGitDir &&
      sameCanonicalPath(targetGitDir, commonDirReal, platform)
    ) {
      return { ok: true };
    }
  }

  // Bidirectional separate-git-dir check: when cwd itself is a standalone gitdir,
  // allow core.worktree only if <resolvedTarget>/.git is a regular non-symlink,
  // non-hardlinked gitdir pointer resolving directly back to cwdReal.
  if (standaloneGitDir) {
    const targetGitDir = await readSafeDotGitDir(resolvedTarget, platform);
    if (targetGitDir && sameCanonicalPath(targetGitDir, cwdReal, platform)) {
      return { ok: true };
    }
  }

  return fail(
    "Refusing to run Git: local core.worktree points outside the verified repository boundary.",
  );
}

/**
 * Validates every repo-local (`local`/`worktree`/`submodule`) `core.worktree`
 * entry fail-closed so a malicious repository cannot redirect Git reads outside
 * the workspace boundary while preserving legitimate submodules and self-rooted
 * repositories.
 */
export async function validateRepoLocalCoreWorktree(
  options: ValidateRepoLocalCoreWorktreeOptions,
): Promise<CoreWorktreeValidationResult> {
  const fail = (reason: string): CoreWorktreeValidationResult => ({
    ok: false,
    reason,
  });

  let cwdReal: string;
  try {
    cwdReal = normalizePlatformPath(
      await fsp.realpath(options.cwd),
      options.platform,
    );
  } catch {
    return fail("Refusing to run Git: unable to resolve working directory.");
  }

  const probeEnv: NodeJS.ProcessEnv = {
    ...options.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_NO_LAZY_FETCH: "1",
    GIT_ALLOW_PROTOCOL: "",
    GIT_TERMINAL_PROMPT: "0",
  };

  let stdout: Buffer;
  try {
    ({ stdout } = await options.execConfigProbe(
      options.cwd,
      options.platform,
      probeEnv,
      options.timeout,
      [
        "--show-origin",
        "-z",
        "--get-regexp",
        "^(core\\.worktree|extensions\\.worktreeconfig)$",
      ],
    ));
  } catch (error) {
    const detail = options.formatExecDetail(
      error,
      "core.worktree probe failed",
    );
    return fail(
      `Git config local core.worktree probe failed closed: ${detail}`,
    );
  }

  const decoded = options.decodeProbeEntries(stdout);
  if (!decoded.ok) return decoded;
  if (decoded.entries.length === 0 || decoded.entries.length % 3 !== 0) {
    return fail("Git config core.worktree probe returned malformed output.");
  }

  // When extensions.worktreeConfig is set, Git applies commonDir/config's
  // core.worktree inside linked worktrees too; fail closed for linked worktrees.
  let hasWorktreeConfigExtension = false;
  for (let i = 0; i < decoded.entries.length; i += 3) {
    const scope = decoded.entries[i]!.toLowerCase();
    const keyVal = decoded.entries[i + 2]!;
    if (!KNOWN_GIT_CONFIG_SCOPES.has(scope)) {
      return fail(
        `Git config core.worktree probe returned unexpected scope: ${scope}.`,
      );
    }
    const nl = keyVal.indexOf("\n");
    const keyName = (nl === -1 ? keyVal : keyVal.slice(0, nl)).toLowerCase();
    if (
      keyName !== "core.worktree" &&
      keyName !== "extensions.worktreeconfig"
    ) {
      return fail("Git config core.worktree probe returned malformed entry.");
    }
    if (keyName === "core.worktree" && nl <= 0) {
      return fail("Git config core.worktree probe returned malformed entry.");
    }
    if (keyName === "extensions.worktreeconfig") {
      hasWorktreeConfigExtension = true;
    }
  }

  const pathApi = platformPathApi(options.platform);
  const repoDotGit = await findNearestRepoDotGit(cwdReal, options.platform);
  const standaloneGitDir =
    !repoDotGit && (await isSafeStandaloneGitDir(cwdReal, options.platform));
  const effectiveGitDir = repoDotGit
    ? repoDotGit.gitDirReal
    : standaloneGitDir
      ? cwdReal
      : undefined;

  let commonDirReal: string | undefined;
  let commonDirError: string | undefined;
  if (effectiveGitDir) {
    const commonRes = await readSafeCommonDir(
      effectiveGitDir,
      options.platform,
    );
    if (commonRes.ok) {
      commonDirReal = commonRes.commonDirReal;
    } else {
      commonDirError = commonRes.reason;
    }
  }

  const allowedOriginRoots: string[] = [];
  const pushUniqueRoot = (root: string | undefined): void => {
    if (!root) return;
    if (
      !allowedOriginRoots.some((existing) =>
        sameCanonicalPath(existing, root, options.platform),
      )
    ) {
      allowedOriginRoots.push(root);
    }
  };
  if (standaloneGitDir) {
    pushUniqueRoot(effectiveGitDir);
    pushUniqueRoot(commonDirReal);
  } else {
    pushUniqueRoot(repoDotGit?.repoRootReal);
    pushUniqueRoot(effectiveGitDir);
    pushUniqueRoot(commonDirReal);
  }

  let checkedLocal = 0;

  for (let i = 0; i < decoded.entries.length; i += 3) {
    const scope = decoded.entries[i]!.toLowerCase();
    const origin = decoded.entries[i + 1]!;
    const keyVal = decoded.entries[i + 2]!;
    if (!REPO_LOCAL_CONFIG_SCOPES.has(scope)) continue;

    const nl = keyVal.indexOf("\n");
    if (keyVal.slice(0, nl).toLowerCase() !== "core.worktree") continue;
    if (++checkedLocal > MAX_DYNAMIC_GIT_DRIVERS) {
      return fail(
        `Refusing to run Git: repository exceeds ${MAX_DYNAMIC_GIT_DRIVERS} local core.worktree entries.`,
      );
    }
    const rawValue = keyVal.slice(nl + 1);
    if (
      !rawValue ||
      rawValue.trim().length === 0 ||
      CONTROL_CHAR_RE.test(rawValue) ||
      rawValue.startsWith("~") ||
      hasWindowsAdsPath(rawValue, options.platform) ||
      (options.platform === "win32" &&
        isWindowsDeviceNamespacePath(rawValue)) ||
      isDisallowedWindowsWorkspaceRoot(rawValue) ||
      hasSensitiveDirectorySegment(rawValue)
    ) {
      return fail(
        "Refusing to run Git: local core.worktree value is empty, malformed, or targets a sensitive path.",
      );
    }

    if (!effectiveGitDir) {
      return fail(
        "Refusing to run Git: local core.worktree requires a valid repository .git boundary.",
      );
    }
    if (!commonDirReal) {
      return fail(
        commonDirError ??
          "Refusing to run Git: repository git common directory could not be verified.",
      );
    }

    const originRaw = origin.startsWith("file:")
      ? origin.slice("file:".length)
      : "";
    const originCheck = await resolveAndVerifyCoreWorktreeOriginFile({
      originRaw,
      cwdReal,
      repoRootReal: repoDotGit?.repoRootReal,
      gitDirReal: effectiveGitDir,
      commonDirReal,
      standaloneGitDir,
      allowedOriginRoots,
      platform: options.platform,
      resolveOriginFile: options.resolveOriginFile,
    });
    if (!originCheck.ok) return originCheck;
    const originFileReal = originCheck.originFileReal;

    const originDirReal = normalizePlatformPath(
      pathApi.dirname(originFileReal),
      options.platform,
    );
    if (
      standaloneGitDir &&
      !sameCanonicalPath(originDirReal, cwdReal, options.platform)
    ) {
      return fail(
        "Refusing to run Git: standalone gitdir core.worktree must be defined in that gitdir.",
      );
    }

    const isLinkedWorktree =
      !standaloneGitDir &&
      !sameCanonicalPath(commonDirReal, effectiveGitDir, options.platform);
    const originInCommonDir =
      isPathWithinRoot(commonDirReal, originFileReal, options.platform) &&
      !isPathWithinRoot(effectiveGitDir, originFileReal, options.platform);
    const allowCommonMainWorktree =
      !hasWorktreeConfigExtension &&
      isLinkedWorktree &&
      scope === "local" &&
      originInCommonDir;
    const relativeBaseGitDir = allowCommonMainWorktree
      ? commonDirReal
      : effectiveGitDir;

    // Per git-config(1), relative core.worktree resolves against GIT_DIR.
    const isAbs = pathApi.isAbsolute(rawValue);
    const gitDirCandidate = isAbs
      ? rawValue
      : pathApi.resolve(relativeBaseGitDir, rawValue);
    const gitDirCheck = await isConfinedWorktreeCandidate({
      candidatePath: gitDirCandidate,
      cwdReal,
      gitDirReal: effectiveGitDir,
      commonDirReal,
      standaloneGitDir,
      allowCommonMainWorktree,
      platform: options.platform,
    });
    if (!gitDirCheck.ok) return gitDirCheck;

    if (
      !isAbs &&
      !sameCanonicalPath(originDirReal, relativeBaseGitDir, options.platform)
    ) {
      const originCandidate = pathApi.resolve(originDirReal, rawValue);
      const originTargetCheck = await isConfinedWorktreeCandidate({
        candidatePath: originCandidate,
        cwdReal,
        gitDirReal: effectiveGitDir,
        commonDirReal,
        standaloneGitDir,
        allowCommonMainWorktree,
        platform: options.platform,
      });
      if (!originTargetCheck.ok) return originTargetCheck;
    }
  }

  return checkedLocal > 0
    ? { ok: true }
    : fail("Refusing to run Git: local core.worktree missing on validation.");
}

/**
 * Verifies a `git rev-parse --show-toplevel` result before workspace root
 * promotion: `topReal` must contain (or equal) `candidateReal` and own the
 * exact non-symlink/non-hardlinked `.git` boundary enclosing `candidateReal`.
 */
export async function verifyConfinedGitTopLevel(
  candidateReal: string,
  topReal: string,
  platform: NodeJS.Platform = process.platform,
): Promise<string | undefined> {
  const normCandidate = normalizePlatformPath(candidateReal, platform);
  const normTop = normalizePlatformPath(topReal, platform);
  if (!isPathWithinRoot(normTop, normCandidate, platform)) {
    return undefined;
  }
  if (isDisallowedWorktreeTarget(normTop, platform)) {
    return undefined;
  }
  const nearest = await findNearestRepoDotGit(normCandidate, platform);
  if (!nearest) return undefined;
  if (!sameCanonicalPath(normTop, nearest.repoRootReal, platform)) {
    return undefined;
  }
  const topGitDir = await readSafeDotGitDir(normTop, platform);
  if (
    !topGitDir ||
    !sameCanonicalPath(topGitDir, nearest.gitDirReal, platform)
  ) {
    return undefined;
  }
  return normTop;
}
