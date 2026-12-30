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

function isSafeRegularFileStat(stat: Stats): boolean {
  return (
    !stat.isSymbolicLink() && stat.isFile() && !isHardlinkedRegularFile(stat)
  );
}

function isMalformedPathLiteral(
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

function pushUniquePath(
  list: string[],
  candidate: string | undefined,
  platform: NodeJS.Platform,
): void {
  if (
    candidate &&
    !list.some((existing) => sameCanonicalPath(existing, candidate, platform))
  ) {
    list.push(candidate);
  }
}

async function readSafePointerText(
  filePath: string,
): Promise<string | undefined> {
  const readRes = await readConfinedRegularFileAsync(
    filePath,
    MAX_GITDIR_FILE_BYTES,
  );
  if (!readRes.ok || readRes.sizeBytes > MAX_GITDIR_FILE_BYTES) {
    return undefined;
  }
  return readRes.bytes
    .toString("utf8")
    .replace(/\r?\n$/u, "")
    .trim();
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

type DotGitEntryInspection =
  | { readonly kind: "absent" }
  | { readonly kind: "unsafe" }
  | { readonly kind: "valid"; readonly gitDirReal: string };

type DiscoveredRepoBoundary =
  | {
      readonly kind: "worktree";
      readonly repoRootReal: string;
      readonly gitDirReal: string;
    }
  | { readonly kind: "standalone"; readonly gitDirReal: string }
  | { readonly kind: "none" }
  | { readonly kind: "unsafe" };

async function lstatPresence(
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

async function hasGitObjectAndRefDirs(dirReal: string): Promise<boolean> {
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

async function hasPlausibleGitDirStructure(dirReal: string): Promise<boolean> {
  const head = await readSafePointerText(path.join(dirReal, "HEAD"));
  return (
    head !== undefined &&
    GIT_HEAD_CONTENT_RE.test(head) &&
    hasGitObjectAndRefDirs(dirReal)
  );
}

async function looksLikeAnyGitDir(dirReal: string): Promise<boolean> {
  const head = await lstatPresence(path.join(dirReal, "HEAD"));
  if (head === "absent") return false;
  if (head === "error") return true;
  const common = await lstatPresence(path.join(dirReal, "commondir"));
  if (common !== "absent") return true;
  return hasGitObjectAndRefDirs(dirReal);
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

async function inspectDotGitEntry(
  repoRootReal: string,
  platform: NodeJS.Platform = process.platform,
): Promise<DotGitEntryInspection> {
  const pathApi = platformPathApi(platform);
  const dotGit = pathApi.join(repoRootReal, ".git");
  let lst: Stats;
  try {
    lst = await fsp.lstat(dotGit);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "ENOENT" || code === "ENOTDIR"
      ? { kind: "absent" }
      : { kind: "unsafe" };
  }
  if (lst.isSymbolicLink()) return { kind: "unsafe" };
  if (lst.isDirectory()) {
    // Git ignores non-git `.git` directories (such as an empty `/tmp/.git`)
    // during repository discovery; only claim ownership when `.git` has a
    // plausible Git directory layout (`HEAD` + `objects`+`refs`/`reftable` or
    // `commondir`).
    if (!(await looksLikeAnyGitDir(dotGit))) return { kind: "absent" };
    try {
      return {
        kind: "valid",
        gitDirReal: normalizePlatformPath(await fsp.realpath(dotGit), platform),
      };
    } catch {
      return { kind: "unsafe" };
    }
  }
  if (
    !isSafeRegularFileStat(lst) ||
    lst.size <= 0 ||
    lst.size > MAX_GITDIR_FILE_BYTES
  ) {
    return { kind: "unsafe" };
  }
  const raw = await readSafePointerText(dotGit);
  if (!raw?.startsWith("gitdir:")) return { kind: "unsafe" };
  const target = raw.slice("gitdir:".length).trim();
  if (isMalformedPathLiteral(target, platform)) return { kind: "unsafe" };
  const resolved = isAbsolutePlatformPath(target, platform)
    ? target
    : pathApi.resolve(repoRootReal, target);
  try {
    const st = await fsp.stat(resolved);
    if (!st.isDirectory()) return { kind: "unsafe" };
    return {
      kind: "valid",
      gitDirReal: normalizePlatformPath(await fsp.realpath(resolved), platform),
    };
  } catch {
    return { kind: "unsafe" };
  }
}

/**
 * Pure-FS verification of `<repoRootReal>/.git`: accepts only a non-symlink
 * `.git` directory with plausible Git metadata or a regular non-symlink,
 * non-hardlinked `.git` file whose `gitdir:` pointer resolves to a directory.
 */
export async function readSafeDotGitDir(
  repoRootReal: string,
  platform: NodeJS.Platform = process.platform,
): Promise<string | undefined> {
  const inspected = await inspectDotGitEntry(repoRootReal, platform);
  return inspected.kind === "valid" ? inspected.gitDirReal : undefined;
}

async function discoverRepoBoundary(
  startDirReal: string,
  platform: NodeJS.Platform = process.platform,
): Promise<DiscoveredRepoBoundary> {
  const startNorm = normalizePlatformPath(startDirReal, platform);
  const pathApi = platformPathApi(platform);
  let dir = startNorm;
  for (;;) {
    const dotGit = await inspectDotGitEntry(dir, platform);
    if (dotGit.kind === "unsafe") return { kind: "unsafe" };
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
        };
      } catch {
        return { kind: "unsafe" };
      }
    }
    // Mirror Git's setup_git_directory_gently_1 precedence: check whether `dir`
    // itself is a Git directory before ascending to parent directories so an
    // outer `.git` (empty `/tmp/.git` or enclosing repo) never shadows a
    // standalone `--separate-git-dir` / bare gitdir, and an inner standalone
    // gitdir never falls through to an outer repository.
    if (await looksLikeAnyGitDir(dir)) {
      if (
        sameCanonicalPath(dir, startNorm, platform) &&
        (await isSafeStandaloneGitDir(dir, platform))
      ) {
        return { kind: "standalone", gitDirReal: dir };
      }
      return { kind: "unsafe" };
    }
    const parent = pathApi.dirname(dir);
    if (parent === dir) return { kind: "none" };
    dir = parent;
  }
}

/**
 * Walks upward from `startDirReal` to the nearest `.git` boundary without
 * invoking Git. Stops immediately at an unsafe `.git` entry or standalone
 * gitdir so neither can fall through to an outer repo.
 */
export async function findNearestRepoDotGit(
  startDirReal: string,
  platform: NodeJS.Platform = process.platform,
): Promise<RepoDotGitInfo | undefined> {
  const boundary = await discoverRepoBoundary(startDirReal, platform);
  return boundary.kind === "worktree"
    ? { repoRootReal: boundary.repoRootReal, gitDirReal: boundary.gitDirReal }
    : undefined;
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
    !isSafeRegularFileStat(lst) ||
    lst.size <= 0 ||
    lst.size > MAX_GITDIR_FILE_BYTES
  ) {
    return fail(
      "Refusing to run Git: repository commondir pointer is invalid or unsafe.",
    );
  }
  const target = await readSafePointerText(commonDirFile);
  if (target === undefined) {
    return fail(
      "Refusing to run Git: repository commondir pointer could not be read safely.",
    );
  }
  if (isMalformedPathLiteral(target, platform)) {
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
  const fail = (reason: string, missing?: boolean): OriginFileVerifyResult =>
    missing ? { ok: false, missing, reason } : { ok: false, reason };
  let lst: Stats;
  try {
    lst = await fsp.lstat(candidatePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "ENOENT" || code === "ENOTDIR"
      ? fail(
          "Refusing to run Git: local core.worktree config origin could not be verified.",
          true,
        )
      : fail(
          "Refusing to run Git: local core.worktree config origin is unreadable.",
        );
  }
  if (!isSafeRegularFileStat(lst)) {
    return fail(
      "Refusing to run Git: local core.worktree config origin must be a regular non-symlink, non-hardlinked file.",
    );
  }
  let originFileReal: string;
  try {
    originFileReal = normalizePlatformPath(
      await fsp.realpath(candidatePath),
      platform,
    );
    if (!isSafeRegularFileStat(await fsp.lstat(originFileReal))) {
      return fail(
        "Refusing to run Git: local core.worktree config origin is not a regular file.",
      );
    }
  } catch {
    return fail(
      "Refusing to run Git: local core.worktree config origin is unreadable.",
    );
  }
  if (
    !allowedRoots.some((root) =>
      isPathWithinRoot(root, originFileReal, platform),
    )
  ) {
    return fail(
      "Refusing to run Git: local core.worktree config origin escapes the verified repository boundary.",
    );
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

  if (isMalformedPathLiteral(originRaw, platform)) {
    return unverified;
  }

  const candidates: string[] = [];
  const pushCandidate = (candidate: string | undefined): void =>
    pushUniquePath(candidates, candidate, platform);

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
  const boundary = await discoverRepoBoundary(cwdReal, options.platform);
  const repoRootReal =
    boundary.kind === "worktree" ? boundary.repoRootReal : undefined;
  const standaloneGitDir = boundary.kind === "standalone";
  const effectiveGitDir =
    boundary.kind === "worktree" || boundary.kind === "standalone"
      ? boundary.gitDirReal
      : undefined;

  let commonDirReal: string | undefined;
  let commonDirError: string | undefined;
  if (effectiveGitDir) {
    const commonRes = await readSafeCommonDir(
      effectiveGitDir,
      options.platform,
    );
    if (commonRes.ok) commonDirReal = commonRes.commonDirReal;
    else commonDirError = commonRes.reason;
  }

  const allowedOriginRoots: string[] = [];
  if (!standaloneGitDir) {
    pushUniquePath(allowedOriginRoots, repoRootReal, options.platform);
  }
  pushUniquePath(allowedOriginRoots, effectiveGitDir, options.platform);
  pushUniquePath(allowedOriginRoots, commonDirReal, options.platform);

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
      repoRootReal,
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
    const checkCandidate = (candidatePath: string) =>
      isConfinedWorktreeCandidate({
        candidatePath,
        cwdReal,
        gitDirReal: effectiveGitDir,
        commonDirReal,
        standaloneGitDir,
        allowCommonMainWorktree,
        platform: options.platform,
      });

    // Per git-config(1), relative core.worktree resolves against GIT_DIR.
    const isAbs = pathApi.isAbsolute(rawValue);
    const gitDirCheck = await checkCandidate(
      isAbs ? rawValue : pathApi.resolve(relativeBaseGitDir, rawValue),
    );
    if (!gitDirCheck.ok) return gitDirCheck;

    if (
      !isAbs &&
      !sameCanonicalPath(originDirReal, relativeBaseGitDir, options.platform)
    ) {
      const originTargetCheck = await checkCandidate(
        pathApi.resolve(originDirReal, rawValue),
      );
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
