import fs, { lstatSync, type BigIntStats } from "node:fs";
import * as fsp from "node:fs/promises";

import {
  isAbsolutePlatformPath,
  isCaseInsensitivePlatform,
  isPathWithinRoot,
  normalizePlatformPath,
} from "../local-models-storage.js";
import {
  decodeProbeEntries,
  isAbsWorktreeAnchored,
  matchConfinedPointerPath,
  parseAndValidateRepoLocalConfigText,
} from "./git-hardening-config-parse.js";
import { validateGitmodulesEntries } from "./git-hardening-index-parse.js";
import {
  probeSessionCacheKey,
  resolveVerifiedLinkedMainRoot,
  statKind,
  validateWorkspaceNestedDotGit,
} from "./git-hardening-nested-dotgit.js";
import {
  validateConfinedIncludeTarget,
  validateSubmoduleConfigTree,
} from "./git-hardening-submodule-validate.js";
import {
  MAX_INTERNAL_POINTER_BYTES,
  MAX_WORKTREES_SCAN_ENTRIES,
  checkContainedOptionalDirectory,
  checkContainedOptionalRegularFile,
  dedupeDirs,
  failInternal,
  isMalformedInternalLiteral,
  isStrictDescendant,
  pathApiFor,
  sameCanon,
  validateGitDirInternals,
  type GitInternalsCheckResult,
  type GitInternalsFailure,
} from "./git-hardening-internals.js";
import {
  readStrictGitDirPointerAsync,
  readStrictGitDirPointerSync,
  readStrictPathPointerAsync,
  readStrictPathPointerSync,
} from "./git-hardening-metadata.js";
import {
  isDisallowedAdminWorktreeTarget,
  isDotDotCollapseRejection,
  resolvePointerPathNoLexicalCollapseAsync,
  resolvePointerPathNoLexicalCollapseSync,
} from "./git-hardening-pointer-resolve.js";
import {
  MAX_DYNAMIC_GIT_DRIVERS,
  STRICT_UTF8_DECODER,
  UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE,
} from "./git-hardening-policy.js";
import {
  isHardlinkedRegularFile,
  isValidPreOpenRegularFileIdentity,
  readConfinedRegularFileAsync,
} from "./workspace-path-guard.js";

export {
  decodeProbeEntries,
  probeSessionCacheKey,
  resolveVerifiedLinkedMainRoot,
  statKind,
  validateConfinedIncludeTarget,
};

const MAX_CONFIG_FILE_BYTES = 256 * 1024;
const MAX_INCLUDE_DEPTH = 10;
const MAX_INCLUDE_FILES = 64;
const GIT_HEAD_REF_RE = /^(?:ref:[ \t\r\n]*refs\/|[0-9a-fA-F]{40})/u;

export interface ValidateRepoLocalConfigFilesOptions {
  readonly repoRootReal?: string;
  readonly gitDirReal: string;
  readonly commonDirReal: string;
  readonly isVerifiedLinkedWorktree?: boolean;
  readonly platform: NodeJS.Platform;
  readonly skipNestedDotGitValidation?: boolean;
}

export async function resolveConfigOriginFile(
  cwd: string,
  originRaw: string,
): Promise<string | undefined> {
  if (!originRaw) return undefined;
  const platform = process.platform;
  const pathApi = pathApiFor(platform);
  if (isAbsolutePlatformPath(originRaw, platform)) {
    const absRes = await resolvePointerPathNoLexicalCollapseAsync(
      cwd,
      originRaw,
      platform,
    );
    return absRes.ok &&
      !absRes.leafWasSymlink &&
      (await statKind(absRes.resolvedReal, "file"))
      ? absRes.resolvedReal
      : undefined;
  }
  let dir = normalizePlatformPath(
    await fsp.realpath(cwd).catch(() => pathApi.resolve(cwd)),
    platform,
  );
  let fallback: string | undefined;
  for (;;) {
    const res = await resolvePointerPathNoLexicalCollapseAsync(
      dir,
      originRaw,
      platform,
    );
    if (
      !res.ok &&
      (res.kind === "symlink_dotdot" ||
        res.kind === "missing_dotdot" ||
        res.kind === "invalid" ||
        res.kind === "error")
    ) {
      return undefined;
    }
    const candidate =
      res.ok && !res.leafWasSymlink ? res.resolvedReal : undefined;
    try {
      await fsp.lstat(pathApi.join(dir, ".git"));
      return candidate && (await statKind(candidate, "file"))
        ? candidate
        : undefined;
    } catch {
      if (!fallback && candidate && (await statKind(candidate, "file"))) {
        fallback = candidate;
      }
    }
    const parent = pathApi.dirname(dir);
    if (parent === dir) return fallback;
    dir = parent;
  }
}

export interface VerifyConfinedLinkedWorktreeAdminOptions {
  readonly commonDirReal: string;
  readonly targetWorktreeReal: string;
  readonly platform: NodeJS.Platform;
  readonly requireExistingBackPointer: boolean;
}

async function verifyDotGitFileBackPointer(
  targetRootReal: string,
  expectedGitDirReal: string,
  platform: NodeJS.Platform,
  subject: string,
): Promise<GitInternalsCheckResult> {
  const dotGit = pathApiFor(platform).join(targetRootReal, ".git");
  const st = await fsp.lstat(dotGit, { bigint: true }).catch(() => undefined);
  if (!st) {
    return failInternal(`Refusing to ${subject}: .git pointer is missing.`);
  }
  if (
    st.isSymbolicLink() ||
    !st.isFile() ||
    isHardlinkedRegularFile(st) ||
    !isValidPreOpenRegularFileIdentity(st)
  ) {
    return failInternal(
      `Refusing to ${subject}: .git must be a regular single-link non-symlink file.`,
    );
  }
  const raw = await readStrictGitDirPointerAsync(
    dotGit,
    MAX_INTERNAL_POINTER_BYTES,
  );
  if (!raw || isMalformedInternalLiteral(raw, platform)) {
    return failInternal(`Refusing to ${subject}: .git pointer is invalid.`);
  }
  const res = await resolvePointerPathNoLexicalCollapseAsync(
    targetRootReal,
    raw,
    platform,
  );
  if (!res.ok) {
    return failInternal(
      isDotDotCollapseRejection(res)
        ? res.reason
        : `Refusing to ${subject}: .git pointer target cannot be resolved.`,
    );
  }
  if (
    res.leafWasSymlink ||
    res.traversedNonRootSymlink ||
    !sameCanon(res.resolvedReal, expectedGitDirReal, platform)
  ) {
    return failInternal(
      `Refusing to ${subject}: .git does not point back to verified repository gitdir.`,
    );
  }
  return { ok: true };
}

async function validateRepoLocalCoreWorktreeEntry(
  rawWorktree: string,
  originDir: string,
  fromCommonOnly: boolean,
  linkedMainRoot: string | undefined,
  opts: ValidateRepoLocalConfigFilesOptions,
): Promise<GitInternalsCheckResult> {
  const { repoRootReal, gitDirReal, commonDirReal, platform } = opts;
  const failWt = (msg: string) =>
    failInternal(`Refusing to run Git: local core.worktree ${msg}`);
  if (
    !rawWorktree.trim() ||
    rawWorktree.startsWith("~") ||
    isMalformedInternalLiteral(rawWorktree, platform) ||
    isDisallowedAdminWorktreeTarget(rawWorktree, platform)
  ) {
    return failWt("value is empty, malformed, or targets a disallowed path.");
  }
  const standalone = !repoRootReal;
  if (standalone && !sameCanon(originDir, gitDirReal, platform)) {
    return failWt("in a standalone gitdir must be defined in that gitdir.");
  }
  const allowCommonMain = Boolean(
    opts.isVerifiedLinkedWorktree && fromCommonOnly,
  );
  const relBase = allowCommonMain ? commonDirReal : gitDirReal;
  const isAbs = isAbsolutePlatformPath(rawWorktree, platform);
  const allowSepBackPtr = standalone || (allowCommonMain && !linkedMainRoot);
  const exactTargets = dedupeDirs(
    [repoRootReal, allowCommonMain ? linkedMainRoot : undefined],
    platform,
  );
  // Reject out-of-boundary absolute paths before any FS call (0 outside stat).
  if (
    isAbs &&
    !allowSepBackPtr &&
    !isAbsWorktreeAnchored(rawWorktree, exactTargets, platform)
  ) {
    return failWt("points outside the verified repository boundary.");
  }
  const bases = isAbs ? [relBase] : dedupeDirs([relBase, originDir], platform);
  const sepOwner = standalone ? gitDirReal : commonDirReal;
  for (const baseDir of bases) {
    const wt = await resolvePointerPathNoLexicalCollapseAsync(
      baseDir,
      rawWorktree,
      platform,
    );
    if (!wt.ok) {
      return wt.kind === "not_found"
        ? failWt("target does not exist or cannot be resolved.")
        : failInternal(wt.reason);
    }
    if (wt.leafWasSymlink || wt.traversedNonRootSymlink) {
      return failWt("must not traverse symlinks.");
    }
    if (
      isDisallowedAdminWorktreeTarget(wt.resolvedReal, platform) ||
      !(await statKind(wt.resolvedReal, "dir"))
    ) {
      return failWt("target is disallowed or not a directory.");
    }
    if (exactTargets.some((t) => sameCanon(wt.resolvedReal, t, platform))) {
      continue;
    }
    const backOk =
      allowSepBackPtr &&
      (
        await verifyDotGitFileBackPointer(
          wt.resolvedReal,
          sepOwner,
          platform,
          "run Git",
        )
      ).ok;
    if (!backOk) {
      return failWt("points outside the verified repository boundary.");
    }
  }
  return { ok: true };
}

export async function validateSubmoduleCoreWorktreeEntry(
  rawWorktree: string,
  originDir: string,
  moduleDirReal: string,
  ownerRootReal: string | undefined,
  gitDirs: readonly string[],
  platform: NodeJS.Platform,
): Promise<GitInternalsCheckResult> {
  const failWt = (msg: string) =>
    failInternal(`Refusing to run Git: submodule core.worktree ${msg}`);
  if (
    !rawWorktree.trim() ||
    rawWorktree.startsWith("~") ||
    isMalformedInternalLiteral(rawWorktree, platform) ||
    isDisallowedAdminWorktreeTarget(rawWorktree, platform) ||
    !ownerRootReal
  ) {
    return failWt("value is empty, malformed, or targets a disallowed path.");
  }
  const isAbs = isAbsolutePlatformPath(rawWorktree, platform);
  if (isAbs && !isAbsWorktreeAnchored(rawWorktree, [ownerRootReal], platform)) {
    return failWt("points outside the verified repository boundary.");
  }
  const ownerExists = await statKind(ownerRootReal, "dir");
  const bases = isAbs
    ? [moduleDirReal]
    : dedupeDirs([moduleDirReal, originDir], platform);
  const confinedRoots = dedupeDirs([ownerRootReal, ...gitDirs], platform);
  for (const baseDir of bases) {
    if (!isAbs) {
      const ok = matchConfinedPointerPath(
        baseDir,
        rawWorktree,
        confinedRoots,
        platform,
        true,
      );
      if (!ok)
        return failWt("points outside the verified repository boundary.");
    }
    const wt = await resolvePointerPathNoLexicalCollapseAsync(
      baseDir,
      rawWorktree,
      platform,
      { allowMissingTail: !ownerExists },
    );
    if (!wt.ok) {
      return wt.kind === "not_found"
        ? failWt("target does not exist or cannot be resolved.")
        : failInternal(wt.reason);
    }
    if (wt.leafWasSymlink || wt.traversedNonRootSymlink) {
      return failWt("must not traverse symlinks.");
    }
    if (
      isDisallowedAdminWorktreeTarget(wt.resolvedReal, platform) ||
      !isStrictDescendant(ownerRootReal, wt.resolvedReal, platform) ||
      gitDirs.some((gd) => isPathWithinRoot(gd, wt.resolvedReal, platform))
    ) {
      return failWt("points outside the verified repository boundary.");
    }
    if (!wt.exists) continue;
    if (!(await statKind(wt.resolvedReal, "dir"))) {
      return failWt("target is not a directory.");
    }
    const subDotGit = pathApiFor(platform).join(wt.resolvedReal, ".git");
    if (
      await fsp.lstat(subDotGit).then(
        () => true,
        () => false,
      )
    ) {
      const back = await verifyDotGitFileBackPointer(
        wt.resolvedReal,
        moduleDirReal,
        platform,
        "run Git",
      );
      if (!back.ok) return back;
    }
  }
  return { ok: true };
}

async function validateRootConfigQueue(
  gitDirs: readonly string[],
  allowedRoots: readonly string[],
  linkedMainRoot: string | undefined,
  options: ValidateRepoLocalConfigFilesOptions,
): Promise<
  { readonly ok: true; readonly isSha256: boolean } | GitInternalsFailure
> {
  const { gitDirReal, commonDirReal, platform } = options;
  const reject = (): GitInternalsFailure =>
    failInternal(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
  const queue: {
    readonly fileReal: string;
    readonly depth: number;
    readonly fromCommonOnly: boolean;
  }[] = [];
  for (const dir of gitDirs) {
    for (const name of ["config", "config.worktree"] as const) {
      const checked = await checkContainedOptionalRegularFile(
        dir,
        [name],
        `git ${name}`,
        platform,
        UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE,
      );
      if (!checked.ok) return checked;
      if (checked.present) {
        const fromCommonOnly =
          name === "config" &&
          isPathWithinRoot(commonDirReal, checked.fileReal, platform) &&
          !isPathWithinRoot(gitDirReal, checked.fileReal, platform);
        queue.push({ fileReal: checked.fileReal, depth: 0, fromCommonOnly });
      }
    }
  }

  let processed = 0;
  let checkedWorktrees = 0;
  let isSha256 = false;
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
    const parsed = parseAndValidateRepoLocalConfigText(
      readRes.bytes.toString("utf8"),
    );
    if (!parsed.ok) return reject();
    if (parsed.isSha256) isSha256 = true;

    if (parsed.coreWorktreeValues.length > 0) {
      const originDir = normalizePlatformPath(
        pathApiFor(platform).dirname(item.fileReal),
        platform,
      );
      for (const rawWorktree of parsed.coreWorktreeValues) {
        if (++checkedWorktrees > MAX_DYNAMIC_GIT_DRIVERS) {
          return failInternal(
            `Refusing to run Git: repository exceeds ${MAX_DYNAMIC_GIT_DRIVERS} local core.worktree entries.`,
          );
        }
        const checkedWt = await validateRepoLocalCoreWorktreeEntry(
          rawWorktree,
          originDir,
          item.fromCommonOnly,
          linkedMainRoot,
          options,
        );
        if (!checkedWt.ok) return checkedWt;
      }
    }
    for (const rawInclude of parsed.includePaths) {
      if (item.depth >= MAX_INCLUDE_DEPTH) return reject();
      const target = await validateConfinedIncludeTarget(
        item.fileReal,
        rawInclude,
        allowedRoots,
        platform,
      );
      if (!target.ok) return target;
      queue.push({
        fileReal: target.targetReal,
        depth: item.depth + 1,
        fromCommonOnly: item.fromCommonOnly,
      });
    }
  }
  return { ok: true, isSha256 };
}

async function validateSiblingWorktreeConfigFile(
  adminReal: string,
  commonDirReal: string,
  wtOwnerRoot: string | undefined,
  platform: NodeJS.Platform,
  validateCoreWorktree: (
    raw: string,
    origin: string,
  ) => Promise<GitInternalsCheckResult>,
): Promise<GitInternalsCheckResult> {
  const fail = failInternal(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
  const wtCfg = await checkContainedOptionalRegularFile(
    adminReal,
    ["config.worktree"],
    "git worktree config.worktree",
    platform,
    UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE,
  );
  if (!wtCfg.ok || !wtCfg.present) return wtCfg.ok ? { ok: true } : wtCfg;
  const api = pathApiFor(platform);
  const queue = [{ fileReal: wtCfg.fileReal, depth: 0 }];
  const roots = dedupeDirs([adminReal, commonDirReal, wtOwnerRoot], platform);
  let seen = 0;
  while (queue.length > 0) {
    const item = queue.shift()!;
    if (++seen > MAX_INCLUDE_FILES) return fail;
    const rr = await readConfinedRegularFileAsync(
      item.fileReal,
      MAX_CONFIG_FILE_BYTES,
    );
    if (!rr.ok || rr.sizeBytes > MAX_CONFIG_FILE_BYTES || rr.bytes.includes(0))
      return fail;
    let txt: string;
    try {
      txt = STRICT_UTF8_DECODER.decode(rr.bytes);
    } catch {
      return fail;
    }
    // Sibling config.worktree is unread by Git on main/other worktrees; direct sibling
    // inspection enforces includeIf fail-closed. Keep depth-0 includeIf only.
    const parsed = parseAndValidateRepoLocalConfigText(txt, {
      allowIncludeIf: item.depth === 0,
    });
    if (!parsed.ok) return fail;
    const origin = normalizePlatformPath(api.dirname(item.fileReal), platform);
    for (const rawWt of parsed.coreWorktreeValues) {
      const r = await validateCoreWorktree(rawWt, origin);
      if (!r.ok) return r;
    }
    for (const rawInc of parsed.includePaths) {
      if (item.depth >= MAX_INCLUDE_DEPTH) return fail;
      const inc = await validateConfinedIncludeTarget(
        item.fileReal,
        rawInc,
        roots,
        platform,
      );
      if (!inc.ok) return inc;
      queue.push({ fileReal: inc.targetReal, depth: item.depth + 1 });
    }
  }
  return { ok: true };
}

async function validateSiblingWorktreesSubmodules(
  linkedMainRoot: string | undefined,
  options: ValidateRepoLocalConfigFilesOptions,
): Promise<GitInternalsCheckResult> {
  const { gitDirReal, commonDirReal, platform } = options;
  const wtDirCheck = await checkContainedOptionalDirectory(
    commonDirReal,
    ["worktrees"],
    "git worktrees",
    platform,
  );
  if (!wtDirCheck.ok) return wtDirCheck;
  if (!wtDirCheck.present) return { ok: true };

  const api = pathApiFor(platform);
  const wtEntries = await fsp
    .readdir(wtDirCheck.dirReal, { withFileTypes: true })
    .catch(() => undefined);
  if (!wtEntries || wtEntries.length > MAX_WORKTREES_SCAN_ENTRIES) {
    return failInternal(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
  }
  for (const entry of wtEntries) {
    const childPath = api.join(wtDirCheck.dirReal, entry.name);
    const lst = await fsp
      .lstat(childPath, { bigint: true })
      .catch(() => undefined);
    if (!lst || lst.isSymbolicLink() || !lst.isDirectory()) continue;
    const adminReal = normalizePlatformPath(
      await fsp.realpath(childPath).catch(() => ""),
      platform,
    );
    if (
      !adminReal ||
      !isStrictDescendant(wtDirCheck.dirReal, adminReal, platform) ||
      sameCanon(adminReal, gitDirReal, platform)
    ) {
      continue;
    }
    let wtOwnerRoot: string | undefined;
    const rawGd = await readStrictPathPointerAsync(
      api.join(adminReal, "gitdir"),
      MAX_INTERNAL_POINTER_BYTES,
    );
    if (rawGd && !isMalformedInternalLiteral(rawGd, platform)) {
      const res = await resolvePointerPathNoLexicalCollapseAsync(
        adminReal,
        rawGd,
        platform,
        { allowMissingTail: true },
      );
      if (res.ok && !res.leafWasSymlink && !res.traversedNonRootSymlink) {
        wtOwnerRoot = normalizePlatformPath(
          api.dirname(res.resolvedReal),
          platform,
        );
      }
    }
    const wtCfgRes = await validateSiblingWorktreeConfigFile(
      adminReal,
      commonDirReal,
      wtOwnerRoot,
      platform,
      (rawWt, originDir) =>
        validateRepoLocalCoreWorktreeEntry(
          rawWt,
          originDir,
          false,
          linkedMainRoot,
          {
            ...options,
            repoRootReal: wtOwnerRoot,
            gitDirReal: adminReal,
            isVerifiedLinkedWorktree: true,
          },
        ),
    );
    if (!wtCfgRes.ok) return wtCfgRes;
    const wtModRes = await validateSubmoduleConfigTree(
      adminReal,
      wtOwnerRoot,
      dedupeDirs([adminReal, commonDirReal], platform),
      platform,
      validateSubmoduleCoreWorktreeEntry,
    );
    if (!wtModRes.ok) return wtModRes;
  }
  return { ok: true };
}

/**
 * Pure-FS recursive validator for repo-local `config` and `config.worktree`
 * files and their transitive `[include]` targets, failing closed BEFORE any
 * `git config --includes` process runs so external files are never opened or
 * distinguished by Git.
 */
export async function validateRepoLocalConfigFiles(
  options: ValidateRepoLocalConfigFilesOptions,
): Promise<GitInternalsCheckResult> {
  const {
    repoRootReal,
    gitDirReal,
    commonDirReal,
    isVerifiedLinkedWorktree,
    platform,
  } = options;
  const linkedMainRoot = resolveVerifiedLinkedMainRoot(
    commonDirReal,
    isVerifiedLinkedWorktree,
    platform,
  );
  const allowedRoots = dedupeDirs(
    [repoRootReal, linkedMainRoot, gitDirReal, commonDirReal],
    platform,
  );
  const gitDirs = dedupeDirs([gitDirReal, commonDirReal], platform);

  const rootRes = await validateRootConfigQueue(
    gitDirs,
    allowedRoots,
    linkedMainRoot,
    options,
  );
  if (!rootRes.ok) return rootRes;

  for (const dir of gitDirs) {
    const dirOwnerRoot =
      sameCanon(dir, commonDirReal, platform) && isVerifiedLinkedWorktree
        ? linkedMainRoot
        : repoRootReal;
    const modCfgRes = await validateSubmoduleConfigTree(
      dir,
      dirOwnerRoot,
      gitDirs,
      platform,
      validateSubmoduleCoreWorktreeEntry,
    );
    if (!modCfgRes.ok) return modCfgRes;
  }

  const sibRes = await validateSiblingWorktreesSubmodules(
    linkedMainRoot,
    options,
  );
  if (!sibRes.ok) return sibRes;

  if (repoRootReal) {
    if (!options.skipNestedDotGitValidation) {
      const nestedRes = await validateWorkspaceNestedDotGit({
        repoRootReal,
        gitDirs,
        platform,
        validateWorktree: validateSubmoduleCoreWorktreeEntry,
      });
      if (!nestedRes.ok) return nestedRes;
    }
    const gmRes = await validateGitmodulesEntries(
      repoRootReal,
      gitDirReal,
      gitDirs,
      rootRes.isSha256 ? 32 : 20,
      platform,
      {
        resolvePointer: resolvePointerPathNoLexicalCollapseAsync,
        readGitDirPointer: readStrictGitDirPointerAsync,
        validateWorktree: validateSubmoduleCoreWorktreeEntry,
        validateInlineGitDirInternals: (subGd) =>
          validateGitDirInternals(subGd, subGd, platform),
      },
    );
    if (!gmRes.ok) return gmRes;
  }

  return { ok: true };
}

/**
 * Verifies that a linked worktree's admin directory resides strictly inside
 * non-symlink `<commonDirReal>/worktrees/<name>`, has single-link non-symlink
 * `gitdir`/`commondir`/`HEAD` admin files pointing to `targetWorktreeReal/.git`
 * and `commonDirReal`, and bidirectionally matches `<targetWorktreeReal>/.git`.
 */
export async function verifyConfinedLinkedWorktreeAdmin(
  options: VerifyConfinedLinkedWorktreeAdminOptions,
): Promise<GitInternalsCheckResult> {
  const {
    commonDirReal,
    targetWorktreeReal,
    platform,
    requireExistingBackPointer,
  } = options;
  const pathApi = pathApiFor(platform);
  const normCommon = normalizePlatformPath(commonDirReal, platform);
  const normTarget = normalizePlatformPath(targetWorktreeReal, platform);

  const wtDirCheck = await checkContainedOptionalDirectory(
    normCommon,
    ["worktrees"],
    "git worktrees",
    platform,
  );
  if (!wtDirCheck.ok) return wtDirCheck;
  if (!wtDirCheck.present) {
    return failInternal(
      "Refusing to access worktree: main repository has no verified worktrees directory.",
    );
  }

  let entries;
  try {
    entries = await fsp.readdir(wtDirCheck.dirReal, { withFileTypes: true });
  } catch {
    return failInternal(
      "Refusing to access worktree: unable to inspect repository worktrees directory.",
    );
  }
  if (entries.length > MAX_WORKTREES_SCAN_ENTRIES) {
    return failInternal(
      "Refusing to access worktree: repository worktrees directory exceeded safe limit.",
    );
  }

  let matchedAdminReal: string | undefined;
  for (const entry of entries) {
    const childPath = pathApi.join(wtDirCheck.dirReal, entry.name);
    let lst: BigIntStats;
    try {
      lst = await fsp.lstat(childPath, { bigint: true });
    } catch {
      return failInternal(
        "Refusing to access worktree: unable to inspect worktree admin entry.",
      );
    }
    if (lst.isSymbolicLink()) {
      return failInternal(
        "Refusing to access worktree: symlink inside git worktrees is not permitted.",
      );
    }
    if (!lst.isDirectory()) continue;

    let adminReal: string;
    try {
      adminReal = normalizePlatformPath(
        await fsp.realpath(childPath),
        platform,
      );
    } catch {
      return failInternal(
        "Refusing to access worktree: unable to resolve worktree admin directory.",
      );
    }
    if (!isStrictDescendant(wtDirCheck.dirReal, adminReal, platform)) {
      return failInternal(
        "Refusing to access worktree: worktree admin directory escapes common gitdir.",
      );
    }

    const gitdirCheck = await checkContainedOptionalRegularFile(
      adminReal,
      ["gitdir"],
      "git worktree gitdir",
      platform,
    );
    if (!gitdirCheck.ok) return gitdirCheck;
    if (!gitdirCheck.present) continue;

    const rawGitdir = await readStrictPathPointerAsync(
      gitdirCheck.fileReal,
      MAX_INTERNAL_POINTER_BYTES,
    );
    if (
      rawGitdir === undefined ||
      isMalformedInternalLiteral(rawGitdir, platform)
    ) {
      return failInternal(
        "Refusing to access worktree: worktree admin gitdir pointer is invalid.",
      );
    }
    const resolvedGitdirRes = await resolvePointerPathNoLexicalCollapseAsync(
      adminReal,
      rawGitdir,
      platform,
      { allowMissingTail: !requireExistingBackPointer },
    );
    if (!resolvedGitdirRes.ok) {
      if (resolvedGitdirRes.kind !== "not_found") {
        return failInternal(resolvedGitdirRes.reason);
      }
      continue;
    }
    if (
      resolvedGitdirRes.leafWasSymlink ||
      resolvedGitdirRes.traversedNonRootSymlink ||
      (!resolvedGitdirRes.exists && resolvedGitdirRes.hasDotDot)
    ) {
      return failInternal(
        "Refusing to access worktree: worktree admin gitdir pointer must not traverse symlinks or missing '..' segments.",
      );
    }
    const resolvedGitdir = resolvedGitdirRes.resolvedReal;
    const baseName = pathApi.basename(resolvedGitdir);
    if (
      (isCaseInsensitivePlatform(platform)
        ? baseName.toLowerCase()
        : baseName) !== ".git"
    ) {
      continue;
    }

    const parentResolved = normalizePlatformPath(
      pathApi.dirname(resolvedGitdir),
      platform,
    );
    if (!sameCanon(parentResolved, normTarget, platform)) continue;

    const commondirCheck = await checkContainedOptionalRegularFile(
      adminReal,
      ["commondir"],
      "git worktree commondir",
      platform,
    );
    if (!commondirCheck.ok || !commondirCheck.present) {
      return failInternal(
        "Refusing to access worktree: worktree admin commondir is missing or unsafe.",
      );
    }
    const rawCommon = await readStrictPathPointerAsync(
      commondirCheck.fileReal,
      MAX_INTERNAL_POINTER_BYTES,
    );
    if (
      rawCommon === undefined ||
      isMalformedInternalLiteral(rawCommon, platform)
    ) {
      return failInternal(
        "Refusing to access worktree: worktree admin commondir pointer is invalid.",
      );
    }
    const resolvedCommonRes = await resolvePointerPathNoLexicalCollapseAsync(
      adminReal,
      rawCommon,
      platform,
    );
    if (!resolvedCommonRes.ok) {
      return failInternal(
        isDotDotCollapseRejection(resolvedCommonRes)
          ? resolvedCommonRes.reason
          : "Refusing to access worktree: worktree admin commondir target cannot be resolved.",
      );
    }
    const targetCommonReal = resolvedCommonRes.resolvedReal;
    if (!sameCanon(targetCommonReal, normCommon, platform)) {
      return failInternal(
        "Refusing to access worktree: worktree admin commondir does not match main repository.",
      );
    }

    const headCheck = await checkContainedOptionalRegularFile(
      adminReal,
      ["HEAD"],
      "git worktree HEAD",
      platform,
    );
    if (!headCheck.ok) return headCheck;

    matchedAdminReal = adminReal;
    break;
  }

  if (!matchedAdminReal) {
    return failInternal(
      "Refusing to access worktree: worktree admin directory could not be verified under repository common gitdir.",
    );
  }

  const targetExists = await fsp
    .lstat(normTarget)
    .then((s) => !s.isSymbolicLink() && s.isDirectory())
    .catch(() => false);
  if (!targetExists && !requireExistingBackPointer) {
    return { ok: true };
  }

  return verifyDotGitFileBackPointer(
    normTarget,
    matchedAdminReal,
    platform,
    "access worktree",
  );
}

/**
 * Pure-FS synchronous lookup determining whether `target` is registered as a
 * non-symlink linked worktree admin entry under `repoHint`'s common gitdir.
 */
export function isRegisteredLinkedWorktreeSync(
  repoHint: string,
  target: string,
  platform: NodeJS.Platform,
  isDisallowedRoot: (dir: string) => boolean,
): boolean {
  const p = pathApiFor(platform);
  const safe = <T>(fn: () => T): T | undefined => {
    try {
      return fn();
    } catch {
      return undefined;
    }
  };
  const isDir = (fp: string) =>
    safe(() => {
      const s = lstatSync(fp);
      return !s.isSymbolicLink() && s.isDirectory();
    }) ?? false;
  const commonOf = (gd: string) => {
    const commonFile = p.join(gd, "commondir");
    try {
      lstatSync(commonFile);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") return gd;
      return "";
    }
    const rawCommon = readStrictPathPointerSync(commonFile);
    if (!rawCommon) return "";
    const resolved = resolvePointerPathNoLexicalCollapseSync(
      gd,
      rawCommon,
      platform,
    );
    return resolved.ok ? resolved.resolvedReal : "";
  };
  const isReftableDir = (cd: string) =>
    isDir(p.join(cd, "reftable")) &&
    (safe(() => {
      const s = lstatSync(p.join(cd, "reftable", "tables.list"), {
        bigint: true,
      });
      return !s.isSymbolicLink() && s.isFile() && s.nlink === 1n;
    }) ??
      false);
  const isGitDir = (gd: string) => {
    const head = readStrictPathPointerSync(p.join(gd, "HEAD"), 255);
    const ok = head !== undefined && GIT_HEAD_REF_RE.test(head);
    const cd = ok ? commonOf(gd) : "";
    return cd &&
      isDir(p.join(cd, "objects")) &&
      (isDir(p.join(cd, "refs")) || isReftableDir(cd))
      ? cd
      : "";
  };
  let common = "";
  for (let d = repoHint; !isDisallowedRoot(d); d = p.dirname(d)) {
    const dg = p.join(d, ".git");
    const s = safe(() => lstatSync(dg));
    if (s) {
      if (s.isSymbolicLink()) break;
      if (s.isDirectory()) {
        if (safe(() => lstatSync(p.join(dg, "commondir")))) break;
        common = isGitDir(dg);
      } else if (s.isFile()) {
        const gitdirTarget = readStrictGitDirPointerSync(dg);
        if (gitdirTarget) {
          const resolved = resolvePointerPathNoLexicalCollapseSync(
            d,
            gitdirTarget,
            platform,
          );
          if (resolved.ok) common = isGitDir(resolved.resolvedReal);
        }
      }
      if (common || !s.isDirectory()) break;
    }
    common = isGitDir(d);
    if (common || p.dirname(d) === d) break;
  }
  const wtDir = common ? p.join(common, "worktrees") : "";
  if (!wtDir || !isDir(wtDir)) return false;
  for (const e of safe(() => fs.readdirSync(wtDir, { withFileTypes: true })) ??
    []) {
    if (e.isSymbolicLink() || !e.isDirectory()) continue;
    const adminDir = p.join(wtDir, e.name);
    const raw = readStrictPathPointerSync(p.join(adminDir, "gitdir"));
    if (!raw) continue;
    const resolved = resolvePointerPathNoLexicalCollapseSync(
      adminDir,
      raw,
      platform,
      { allowMissingTail: true },
    );
    if (
      !resolved.ok ||
      resolved.leafWasSymlink ||
      resolved.traversedNonRootSymlink ||
      (!resolved.exists && resolved.hasDotDot)
    ) {
      continue;
    }
    const base = p.basename(resolved.resolvedReal);
    if (
      (isCaseInsensitivePlatform(platform) ? base.toLowerCase() : base) !==
      ".git"
    ) {
      continue;
    }
    const dir = normalizePlatformPath(
      p.dirname(resolved.resolvedReal),
      platform,
    );
    if (dir && sameCanon(dir, target, platform)) return true;
  }
  return false;
}
