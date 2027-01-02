import type { Stats } from "node:fs";
import * as fsp from "node:fs/promises";

import {
  isAbsolutePlatformPath,
  isPathWithinRoot,
  isWindowsDeviceNamespacePath,
  normalizePlatformPath,
} from "../local-models-storage.js";
import { isDisallowedWindowsWorkspaceRoot } from "../workspace-grants.js";
import {
  CONTROL_CHAR_RE,
  discoverRepoBoundary,
  findNearestRepoDotGit,
  isDisallowedWorktreeTarget,
  isMalformedPathLiteral,
  platformPathApi,
  readSafeDotGitDir,
  sameCanonicalPath,
  type DiscoveredRepoBoundary,
  type RepoDotGitInfo,
} from "./git-hardening-gitdir.js";
import {
  validateRepoLocalConfigFiles,
  validateSubmoduleCoreWorktreeEntry,
} from "./git-hardening-includes.js";
import { validateGitDirInternals } from "./git-hardening-internals.js";
import { checkNonBlockingRegularOrAbsent } from "./git-hardening-metadata.js";
import { validateWorkspaceNestedDotGit } from "./git-hardening-nested-dotgit.js";
import {
  isDotDotCollapseRejection,
  resolvePointerPathNoLexicalCollapseAsync,
} from "./git-hardening-pointer-resolve.js";
import {
  KNOWN_GIT_CONFIG_SCOPES,
  MAX_DYNAMIC_GIT_DRIVERS,
  REPO_LOCAL_CONFIG_SCOPES,
  UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE,
} from "./git-hardening-policy.js";
import {
  hasSensitiveDirectorySegment,
  hasWindowsAdsPath,
  isHardlinkedRegularFile,
} from "./workspace-path-guard.js";

export {
  findNearestRepoDotGit,
  isDisallowedWorktreeTarget,
  readSafeDotGitDir,
  type RepoDotGitInfo,
};

export type DotGitBoundaryValidationResult =
  | { readonly ok: true; readonly boundary: DiscoveredRepoBoundary }
  | { readonly ok: false; readonly reason: string };

const DOT_GIT_RELATIVE_ORIGIN_RE = /^(?:\.[\\/])?\.git(?:[\\/]|$)/u;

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

  const baseDirs: string[] = [];
  if (isAbsOrigin) {
    baseDirs.push(gitDirReal);
  } else if (isDotGitRelative && repoRootReal) {
    // Git emits `.git/...` origins relative to the repository worktree root
    // even when invoked from a nested subdirectory.
    baseDirs.push(repoRootReal);
  } else {
    pushUniquePath(baseDirs, gitDirReal, platform);
    pushUniquePath(baseDirs, commonDirReal, platform);
    if (!standaloneGitDir) {
      pushUniquePath(baseDirs, repoRootReal, platform);
      pushUniquePath(baseDirs, cwdReal, platform);
    }
  }

  for (const baseDir of baseDirs) {
    const resolved = await resolvePointerPathNoLexicalCollapseAsync(
      baseDir,
      originRaw,
      platform,
    );
    if (!resolved.ok) {
      if (
        resolved.kind === "symlink_dotdot" ||
        resolved.kind === "missing_dotdot" ||
        resolved.kind === "invalid" ||
        resolved.kind === "error"
      ) {
        return { ok: false, reason: resolved.reason };
      }
      continue;
    }
    if (resolved.leafWasSymlink) {
      return {
        ok: false,
        reason:
          "Refusing to run Git: local core.worktree config origin must be a regular non-symlink, non-hardlinked file.",
      };
    }
    pushCandidate(resolved.resolvedReal);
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

  // Verified linked worktrees inherit repo-local `core.worktree` from their
  // shared commonDir config. Allow only when `<resolvedTarget>/.git` passes
  // bidirectional ownership verification pointing back to `commonDirReal`.
  if (!standaloneGitDir && allowCommonMainWorktree) {
    const targetGitDir = await readSafeDotGitDir(resolvedTarget, platform);
    if (
      targetGitDir &&
      sameCanonicalPath(targetGitDir, commonDirReal, platform)
    ) {
      return { ok: true };
    }
  }

  // Bidirectional separate-git-dir check: when cwd itself is a standalone
  // gitdir, allow core.worktree only if `<resolvedTarget>/.git` resolves back
  // to cwdReal under full ownership verification.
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
  } catch {
    return fail(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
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
  if (boundary.kind === "unsafe") {
    return fail(boundary.reason);
  }
  const repoRootReal =
    boundary.kind === "worktree" ? boundary.repoRootReal : undefined;
  const standaloneGitDir = boundary.kind === "standalone";
  const effectiveGitDir =
    boundary.kind === "worktree" || boundary.kind === "standalone"
      ? boundary.gitDirReal
      : undefined;
  const commonDirReal =
    boundary.kind === "worktree" || boundary.kind === "standalone"
      ? boundary.commonDirReal
      : undefined;
  const isVerifiedLinkedWorktree =
    boundary.kind === "worktree" && boundary.isVerifiedLinkedWorktree;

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

    if (!effectiveGitDir || !commonDirReal) {
      return fail(
        "Refusing to run Git: local core.worktree requires a valid repository .git boundary.",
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

    const originInCommonDir =
      isPathWithinRoot(commonDirReal, originFileReal, options.platform) &&
      !isPathWithinRoot(effectiveGitDir, originFileReal, options.platform);
    const allowCommonMainWorktree =
      !hasWorktreeConfigExtension &&
      isVerifiedLinkedWorktree &&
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
    const isAbs = isAbsolutePlatformPath(rawValue, options.platform);
    const resolvedGitDirTarget = await resolvePointerPathNoLexicalCollapseAsync(
      relativeBaseGitDir,
      rawValue,
      options.platform,
    );
    if (!resolvedGitDirTarget.ok) {
      return fail(
        isDotDotCollapseRejection(resolvedGitDirTarget)
          ? resolvedGitDirTarget.reason
          : "Refusing to run Git: local core.worktree target does not exist or cannot be resolved.",
      );
    }
    const gitDirCheck = await checkCandidate(resolvedGitDirTarget.resolvedReal);
    if (!gitDirCheck.ok) return gitDirCheck;

    if (
      !isAbs &&
      !sameCanonicalPath(originDirReal, relativeBaseGitDir, options.platform)
    ) {
      const resolvedOriginTarget =
        await resolvePointerPathNoLexicalCollapseAsync(
          originDirReal,
          rawValue,
          options.platform,
        );
      if (!resolvedOriginTarget.ok) {
        return fail(
          isDotDotCollapseRejection(resolvedOriginTarget)
            ? resolvedOriginTarget.reason
            : "Refusing to run Git: local core.worktree target does not exist or cannot be resolved.",
        );
      }
      const originTargetCheck = await checkCandidate(
        resolvedOriginTarget.resolvedReal,
      );
      if (!originTargetCheck.ok) return originTargetCheck;
    }
  }

  return checkedLocal > 0
    ? { ok: true }
    : fail("Refusing to run Git: local core.worktree missing on validation.");
}

/**
 * Unconditional pure-FS pre-flight check invoked before spawning `git config`
 * probes: enforces `.git` non-symlink/non-hardlink/bidirectional ownership,
 * bans `.git/` directory `commondir` files, validates workspace `.gitattributes`
 * and `.gitignore` control files (root and nested), internal directories,
 * single-link control files, `worktrees/`, `objects/info/alternates`, and
 * confined repo-local `[include]` targets.
 */
export async function validateRepoDotGitBoundary(
  cwd: string,
  platform: NodeJS.Platform = process.platform,
): Promise<DotGitBoundaryValidationResult> {
  let cwdReal: string;
  try {
    cwdReal = normalizePlatformPath(await fsp.realpath(cwd), platform);
  } catch {
    return {
      ok: false,
      reason: "Refusing to run Git: unable to resolve working directory.",
    };
  }
  const boundary = await discoverRepoBoundary(cwdReal, platform);
  if (boundary.kind === "unsafe") {
    return { ok: false, reason: boundary.reason };
  }
  if (boundary.kind === "worktree" || boundary.kind === "standalone") {
    const pathApi = platformPathApi(platform);
    if (boundary.kind === "worktree") {
      const attrRes = await checkNonBlockingRegularOrAbsent(
        pathApi.join(boundary.repoRootReal, ".gitattributes"),
        ".gitattributes",
      );
      if (!attrRes.ok) return attrRes;
      const ignoreRes = await checkNonBlockingRegularOrAbsent(
        pathApi.join(boundary.repoRootReal, ".gitignore"),
        ".gitignore",
      );
      if (!ignoreRes.ok) return ignoreRes;
      const wsControlRes = await validateWorkspaceNestedDotGit({
        repoRootReal: boundary.repoRootReal,
        gitDirs: [boundary.gitDirReal, boundary.commonDirReal],
        platform,
        validateWorktree: validateSubmoduleCoreWorktreeEntry,
      });
      if (!wsControlRes.ok) return wsControlRes;
    }
    const internals = await validateGitDirInternals(
      boundary.gitDirReal,
      boundary.commonDirReal,
      platform,
    );
    if (!internals.ok) return internals;
    const cfgRes = await validateRepoLocalConfigFiles({
      repoRootReal:
        boundary.kind === "worktree" ? boundary.repoRootReal : undefined,
      gitDirReal: boundary.gitDirReal,
      commonDirReal: boundary.commonDirReal,
      isVerifiedLinkedWorktree:
        boundary.kind === "worktree" && boundary.isVerifiedLinkedWorktree,
      platform,
      skipNestedDotGitValidation: true,
    });
    if (!cfgRes.ok) return cfgRes;
  }
  return { ok: true, boundary };
}

/**
 * Verifies a `git rev-parse --show-toplevel` result before workspace root
 * promotion: `topReal` must contain (or equal) `candidateReal` and own the
 * exact verified `.git` boundary enclosing `candidateReal`.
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

/**
 * Verifies both `topReal` and optional `mainCandidateReal` (from
 * `git worktree list --porcelain` item 0) against pure-FS bidirectional
 * ownership before accepting a repository main root.
 */
export async function verifyConfinedWorktreeMainRoot(
  candidateReal: string,
  topReal: string,
  mainCandidateReal?: string,
  platform: NodeJS.Platform = process.platform,
): Promise<string | undefined> {
  const verifiedTop = await verifyConfinedGitTopLevel(
    candidateReal,
    topReal,
    platform,
  );
  if (verifiedTop) {
    if (
      !mainCandidateReal ||
      sameCanonicalPath(mainCandidateReal, verifiedTop, platform)
    ) {
      return verifiedTop;
    }
    const normMain = normalizePlatformPath(mainCandidateReal, platform);
    if (isDisallowedWorktreeTarget(normMain, platform)) return undefined;
    const topBoundary = await discoverRepoBoundary(verifiedTop, platform);
    if (topBoundary.kind !== "worktree") return undefined;
    // Separate-git-dir repos report their common gitdir as worktree list item 0.
    if (sameCanonicalPath(normMain, topBoundary.commonDirReal, platform)) {
      return normMain;
    }
    if (!topBoundary.isVerifiedLinkedWorktree) return undefined;
    const mainBoundary = await discoverRepoBoundary(normMain, platform);
    if (
      mainBoundary.kind !== "worktree" ||
      !sameCanonicalPath(mainBoundary.repoRootReal, normMain, platform) ||
      !sameCanonicalPath(
        mainBoundary.gitDirReal,
        topBoundary.commonDirReal,
        platform,
      )
    ) {
      return undefined;
    }
    return normMain;
  }

  // Standalone `--separate-git-dir` gitdir whose config declares core.worktree = topReal.
  const candBoundary = await discoverRepoBoundary(candidateReal, platform);
  if (candBoundary.kind !== "standalone") return undefined;
  const normTop = normalizePlatformPath(topReal, platform);
  if (isDisallowedWorktreeTarget(normTop, platform)) return undefined;
  const topBoundary = await discoverRepoBoundary(normTop, platform);
  if (
    topBoundary.kind !== "worktree" ||
    !sameCanonicalPath(topBoundary.repoRootReal, normTop, platform) ||
    !sameCanonicalPath(
      topBoundary.gitDirReal,
      candBoundary.gitDirReal,
      platform,
    )
  ) {
    return undefined;
  }
  if (!mainCandidateReal) return normTop;
  const normMain = normalizePlatformPath(mainCandidateReal, platform);
  if (sameCanonicalPath(normMain, normTop, platform)) return normTop;
  if (
    sameCanonicalPath(normMain, candBoundary.gitDirReal, platform) &&
    !isDisallowedWorktreeTarget(normMain, platform)
  ) {
    return normMain;
  }
  return undefined;
}
