import type { BigIntStats } from "node:fs";
import * as fsp from "node:fs/promises";

import {
  isCaseInsensitivePlatform,
  isPathWithinRoot,
  normalizePlatformPath,
} from "../local-models-storage.js";
import {
  MAX_INTERNAL_POINTER_BYTES,
  checkContainedOptionalRegularFile,
  dedupeDirs,
  isStrictDescendant,
  pathApiFor,
  sameCanon,
  type GitInternalsCheckResult,
} from "./git-hardening-config-parse.js";
import { validateGitDirInternals } from "./git-hardening-internals.js";
import {
  MAX_LOOSE_OBJECTS_SCAN_ENTRIES,
  MAX_WORKSPACE_NESTED_DOT_GIT,
  NESTED_DOT_GIT_REJECTED_MESSAGE,
  isNotFoundCode,
  isUnsafeRegularFileStat,
  readStrictGitDirPointerAsync,
  readStrictPathPointerAsync,
  validateWorkspaceGitControlFiles,
  type MetadataCheckResult,
  type NestedDotGitEntry,
  type WorkspaceControlScanOptions,
} from "./git-hardening-metadata.js";
import {
  resolveLexicallyConfinedPointerDir,
  validateSingleSubmoduleConfigQueue,
  validateSubmoduleConfigTree,
  type SubmoduleWorktreeValidator,
} from "./git-hardening-submodule-validate.js";
import { CONFIG_AFFECTING_ENV_KEYS } from "./git-hardening-policy.js";

export interface ValidateWorkspaceNestedDotGitOptions {
  readonly repoRootReal: string;
  readonly gitDirs: readonly string[];
  readonly platform: NodeJS.Platform;
  readonly validateWorktree: SubmoduleWorktreeValidator;
  readonly scanOptions?: Omit<
    WorkspaceControlScanOptions,
    "validateNestedDotGit"
  >;
}

interface NestedDotGitState {
  readonly repoRootReal: string;
  readonly gitDirs: readonly string[];
  readonly allowedBoundaryRoots: readonly string[];
  readonly platform: NodeJS.Platform;
  readonly validateWorktree: SubmoduleWorktreeValidator;
  readonly activeInodes: Set<string>;
  readonly activePaths: Set<string>;
  readonly validatedInodes: Set<string>;
  readonly validatedPaths: Set<string>;
  validatedCount: number;
}

function inodeKeyOf(lst: BigIntStats): string | undefined {
  const ino = BigInt.asUintN(64, lst.ino);
  return lst.dev >= 0n && ino !== 0n ? `${lst.dev}:${ino}` : undefined;
}

function canonKeyOf(filePath: string, platform: NodeJS.Platform): string {
  const norm = normalizePlatformPath(filePath, platform);
  return isCaseInsensitivePlatform(platform) ? norm.toLowerCase() : norm;
}

async function hasDirectDotGitChild(dirReal: string): Promise<boolean> {
  try {
    const entries = await fsp.readdir(dirReal, { withFileTypes: true });
    return entries.some((entry) => entry.name.toLowerCase() === ".git");
  } catch {
    return true;
  }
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
  const api = pathApiFor(platform);
  const norm = normalizePlatformPath(commonDirReal, platform);
  const base = api.basename(norm);
  if (
    (isCaseInsensitivePlatform(platform) ? base.toLowerCase() : base) !== ".git"
  ) {
    return undefined;
  }
  const parent = normalizePlatformPath(api.dirname(norm), platform);
  return parent && !sameCanon(parent, norm, platform) ? parent : undefined;
}

export function probeSessionCacheKey(
  cwd: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): string {
  const normalizedCwd = pathApiFor(platform).resolve(cwd);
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

async function resolveNestedCommondir(
  targetReal: string,
  state: NestedDotGitState,
): Promise<
  | {
      readonly ok: true;
      readonly commonDirReal: string;
      readonly isRootGitDir: boolean;
    }
  | { readonly ok: false }
> {
  const api = pathApiFor(state.platform);
  const commonFilePath = api.join(targetReal, "commondir");
  let lst: BigIntStats;
  try {
    lst = await fsp.lstat(commonFilePath, { bigint: true });
  } catch (error) {
    return isNotFoundCode(error)
      ? { ok: true, commonDirReal: targetReal, isRootGitDir: false }
      : { ok: false };
  }
  if (
    lst.isSymbolicLink() ||
    isUnsafeRegularFileStat(lst) ||
    lst.size <= 0n ||
    lst.size > BigInt(MAX_INTERNAL_POINTER_BYTES)
  ) {
    return { ok: false };
  }

  const rawCommon = await readStrictPathPointerAsync(
    commonFilePath,
    MAX_INTERNAL_POINTER_BYTES,
  );
  const resolved = await resolveLexicallyConfinedPointerDir(
    targetReal,
    rawCommon,
    state.allowedBoundaryRoots,
    state.platform,
    false,
  );
  if (!resolved || sameCanon(resolved.dirReal, targetReal, state.platform)) {
    return { ok: false };
  }
  const candidate = resolved.dirReal;
  const isRootGitDir = state.gitDirs.some((gd) =>
    sameCanon(gd, candidate, state.platform),
  );
  const confined =
    isRootGitDir ||
    isStrictDescendant(state.repoRootReal, candidate, state.platform) ||
    state.gitDirs.some((gd) =>
      isStrictDescendant(gd, candidate, state.platform),
    );
  if (!confined) return { ok: false };

  const chainedCommon = await fsp.lstat(api.join(candidate, "commondir")).then(
    () => true,
    (error) => !isNotFoundCode(error),
  );
  if (
    chainedCommon ||
    (!isRootGitDir && (await hasDirectDotGitChild(candidate)))
  ) {
    return { ok: false };
  }
  return { ok: true, commonDirReal: candidate, isRootGitDir };
}

async function validateNestedConfigDir(
  gitDirReal: string,
  parentDirReal: string,
  subGitDirs: readonly string[],
  state: NestedDotGitState,
): Promise<boolean> {
  const seeds: string[] = [];
  for (const name of ["config", "config.worktree"] as const) {
    const cf = await checkContainedOptionalRegularFile(
      gitDirReal,
      [name],
      `nested git ${name}`,
      state.platform,
    );
    if (!cf.ok) return false;
    if (cf.present) seeds.push(cf.fileReal);
  }
  if (seeds.length > 0) {
    const queueRes = await validateSingleSubmoduleConfigQueue(
      seeds,
      gitDirReal,
      state.repoRootReal,
      subGitDirs,
      state.platform,
      state.validateWorktree,
    );
    if (!queueRes.ok) return false;
  }
  const nestedMods = await validateSubmoduleConfigTree(
    gitDirReal,
    parentDirReal,
    subGitDirs,
    state.platform,
    state.validateWorktree,
  );
  return nestedMods.ok;
}

async function validateConfinedNestedGitDirContents(
  targetReal: string,
  targetStat: BigIntStats,
  commonDirReal: string,
  isCommonRootGitDir: boolean,
  parentDirReal: string,
  state: NestedDotGitState,
): Promise<boolean> {
  const inodeKey = inodeKeyOf(targetStat);
  if (!inodeKey) return false;
  const pathKey = canonKeyOf(targetReal, state.platform);
  if (state.activeInodes.has(inodeKey) || state.activePaths.has(pathKey)) {
    return false;
  }
  if (
    state.validatedInodes.has(inodeKey) ||
    state.validatedPaths.has(pathKey)
  ) {
    return true;
  }
  if (++state.validatedCount > MAX_WORKSPACE_NESTED_DOT_GIT) return false;

  const api = pathApiFor(state.platform);
  const dirsToValidate =
    !isCommonRootGitDir && !sameCanon(targetReal, commonDirReal, state.platform)
      ? [targetReal, commonDirReal]
      : [targetReal];
  const addedInodes: string[] = [inodeKey];
  const addedPaths: string[] = [pathKey];

  if (dirsToValidate.length > 1) {
    const cStat = await fsp
      .lstat(commonDirReal, { bigint: true })
      .catch(() => undefined);
    const cIno = cStat ? inodeKeyOf(cStat) : undefined;
    const cPath = canonKeyOf(commonDirReal, state.platform);
    if (!cIno || state.activeInodes.has(cIno) || state.activePaths.has(cPath)) {
      return false;
    }
    addedInodes.push(cIno);
    addedPaths.push(cPath);
  }

  for (const k of addedInodes) state.activeInodes.add(k);
  for (const k of addedPaths) state.activePaths.add(k);
  try {
    const internals = isCommonRootGitDir
      ? await validateGitDirInternals(targetReal, targetReal, state.platform, {
          allowedAlternateObjectDirs: dedupeDirs(
            [
              api.join(targetReal, "objects"),
              api.join(commonDirReal, "objects"),
            ],
            state.platform,
          ),
          maxLooseObjectEntries: MAX_LOOSE_OBJECTS_SCAN_ENTRIES,
        })
      : await validateGitDirInternals(
          targetReal,
          commonDirReal,
          state.platform,
          {
            maxLooseObjectEntries: MAX_LOOSE_OBJECTS_SCAN_ENTRIES,
          },
        );
    if (!internals.ok) return false;

    const subGitDirs = dedupeDirs(
      [...state.gitDirs, targetReal, commonDirReal],
      state.platform,
    );
    for (const dir of dirsToValidate) {
      if (
        !(await validateNestedConfigDir(dir, parentDirReal, subGitDirs, state))
      ) {
        return false;
      }
    }
    for (const k of addedInodes) state.validatedInodes.add(k);
    for (const k of addedPaths) state.validatedPaths.add(k);
    return true;
  } finally {
    for (const k of addedInodes) state.activeInodes.delete(k);
    for (const k of addedPaths) state.activePaths.delete(k);
  }
}

async function validateNestedDotGitFileEntry(
  entry: NestedDotGitEntry,
  state: NestedDotGitState,
): Promise<boolean> {
  if (
    entry.lstat.isSymbolicLink() ||
    isUnsafeRegularFileStat(entry.lstat) ||
    entry.lstat.size <= 0n ||
    entry.lstat.size > BigInt(MAX_INTERNAL_POINTER_BYTES)
  ) {
    return false;
  }
  const parentDirReal = normalizePlatformPath(
    await fsp.realpath(entry.parentDir).catch(() => ""),
    state.platform,
  );
  if (
    !parentDirReal ||
    !isPathWithinRoot(state.repoRootReal, parentDirReal, state.platform)
  ) {
    return false;
  }
  const rawTarget = await readStrictGitDirPointerAsync(
    entry.dotGitPath,
    MAX_INTERNAL_POINTER_BYTES,
  );
  const resolved = await resolveLexicallyConfinedPointerDir(
    parentDirReal,
    rawTarget,
    state.allowedBoundaryRoots,
    state.platform,
    true,
  );
  if (!resolved) return false;

  const targetReal = resolved.dirReal;
  const isRootOrOwnGitDir =
    sameCanon(state.repoRootReal, targetReal, state.platform) ||
    state.gitDirs.some((gd) => sameCanon(gd, targetReal, state.platform));
  const confined =
    !isRootOrOwnGitDir &&
    (isStrictDescendant(state.repoRootReal, targetReal, state.platform) ||
      state.gitDirs.some((gd) =>
        isStrictDescendant(gd, targetReal, state.platform),
      ));
  if (!confined || (await hasDirectDotGitChild(targetReal))) return false;

  const headCheck = await checkContainedOptionalRegularFile(
    targetReal,
    ["HEAD"],
    "nested git HEAD",
    state.platform,
  );
  if (!headCheck.ok || !headCheck.present) return false;

  const common = await resolveNestedCommondir(targetReal, state);
  if (!common.ok) return false;

  const api = pathApiFor(state.platform);
  if (
    state.gitDirs.some((gd) =>
      isStrictDescendant(api.join(gd, "modules"), targetReal, state.platform),
    )
  ) {
    return (
      sameCanon(common.commonDirReal, targetReal, state.platform) ||
      state.gitDirs.some((gd) =>
        isStrictDescendant(
          api.join(gd, "modules"),
          common.commonDirReal,
          state.platform,
        ),
      )
    );
  }
  if (
    state.gitDirs.some((gd) =>
      isStrictDescendant(api.join(gd, "worktrees"), targetReal, state.platform),
    )
  ) {
    return common.isRootGitDir;
  }
  return validateConfinedNestedGitDirContents(
    targetReal,
    resolved.stat,
    common.commonDirReal,
    common.isRootGitDir,
    parentDirReal,
    state,
  );
}

async function validateNestedDotGitDirEntry(
  entry: NestedDotGitEntry,
  state: NestedDotGitState,
): Promise<boolean> {
  if (entry.lstat.isSymbolicLink() || !entry.lstat.isDirectory()) return false;
  const dotGitReal = normalizePlatformPath(
    await fsp.realpath(entry.dotGitPath).catch(() => ""),
    state.platform,
  );
  const parentDirReal = normalizePlatformPath(
    await fsp.realpath(entry.parentDir).catch(() => ""),
    state.platform,
  );
  if (
    !dotGitReal ||
    !parentDirReal ||
    !isStrictDescendant(state.repoRootReal, dotGitReal, state.platform) ||
    !isPathWithinRoot(state.repoRootReal, parentDirReal, state.platform)
  ) {
    return false;
  }
  const hasCommondir = await fsp
    .lstat(pathApiFor(state.platform).join(dotGitReal, "commondir"))
    .then(
      () => true,
      (error) => !isNotFoundCode(error),
    );
  if (hasCommondir) return false;
  return validateConfinedNestedGitDirContents(
    dotGitReal,
    entry.lstat,
    dotGitReal,
    false,
    parentDirReal,
    state,
  );
}

/**
 * Runs the bounded workspace control-file scan with full fail-closed nested
 * `.git`/`.GIT` confinement validation (pointer resolution, non-blocking
 * internals/FIFO/symlink/hardlink inspection, submodule config parity, cycle
 * detection, and uniform oracle-free rejection).
 */
export async function validateWorkspaceNestedDotGit(
  options: ValidateWorkspaceNestedDotGitOptions,
): Promise<GitInternalsCheckResult> {
  const canonRoot = await fsp
    .realpath(options.repoRootReal)
    .catch(() => options.repoRootReal);
  const normRoot = normalizePlatformPath(canonRoot, options.platform);
  const resolvedGitDirs = await Promise.all(
    options.gitDirs.map((gd) => fsp.realpath(gd).catch(() => gd)),
  );
  const gitDirs = dedupeDirs(resolvedGitDirs, options.platform);
  const state: NestedDotGitState = {
    repoRootReal: normRoot,
    gitDirs,
    allowedBoundaryRoots: dedupeDirs([normRoot, ...gitDirs], options.platform),
    platform: options.platform,
    validateWorktree: options.validateWorktree,
    activeInodes: new Set(),
    activePaths: new Set(),
    validatedInodes: new Set(),
    validatedPaths: new Set(),
    validatedCount: 0,
  };

  return validateWorkspaceGitControlFiles(normRoot, options.platform, {
    ...options.scanOptions,
    validateNestedDotGit: async (
      entry: NestedDotGitEntry,
    ): Promise<MetadataCheckResult> => {
      const ok = entry.lstat.isFile()
        ? await validateNestedDotGitFileEntry(entry, state)
        : await validateNestedDotGitDirEntry(entry, state);
      return ok
        ? { ok: true }
        : { ok: false, reason: NESTED_DOT_GIT_REJECTED_MESSAGE };
    },
  });
}
