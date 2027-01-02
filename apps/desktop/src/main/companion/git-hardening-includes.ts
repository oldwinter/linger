import fs, {
  constants as fsConstants,
  lstatSync,
  type BigIntStats,
} from "node:fs";
import * as fsp from "node:fs/promises";

import {
  isAbsolutePlatformPath,
  isCaseInsensitivePlatform,
  isPathWithinRoot,
  isWindowsDeviceNamespacePath,
  normalizePlatformPath,
} from "../local-models-storage.js";
import {
  CONTROL_CHAR_RE,
  parseCoreWorktreeValuesFromConfigText,
  parseRepoLocalIncludesFromConfigText,
} from "./git-hardening-config-parse.js";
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
  CONFIG_AFFECTING_ENV_KEYS,
  MAX_DYNAMIC_GIT_DRIVERS,
  STRICT_UTF8_DECODER,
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
const GIT_HEAD_REF_RE = /^(?:ref:[ \t\r\n]*refs\/|[0-9a-fA-F]{40})/u;

export interface ValidateRepoLocalConfigFilesOptions {
  readonly repoRootReal?: string;
  readonly gitDirReal: string;
  readonly commonDirReal: string;
  readonly isVerifiedLinkedWorktree?: boolean;
  readonly platform: NodeJS.Platform;
}

/**
 * Returns the verified main worktree root for a linked worktree whose shared
 * `commonDirReal` is a non-symlink `<mainRoot>/.git` directory, so repo-local
 * `[include]` paths relative to `<mainRoot>/.git/config` (such as `../.gitconfig`)
 * remain valid inside linked worktrees without ever trusting non-`.git` parents.
 */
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

export function decodeProbeEntries(
  rawStdout: Buffer | string,
):
  | { readonly ok: true; readonly entries: readonly string[] }
  | { readonly ok: false; readonly reason: string } {
  const buf = Buffer.isBuffer(rawStdout)
    ? rawStdout
    : Buffer.from(rawStdout, "utf8");
  const entries: string[] = [];
  let start = 0;
  for (let i = 0; i <= buf.byteLength; i += 1) {
    if (i < buf.byteLength && buf[i] !== 0) continue;
    if (i === buf.byteLength && start === buf.byteLength) break;
    const slice = buf.subarray(start, i);
    start = i + 1;
    if (slice.byteLength === 0) {
      return {
        ok: false,
        reason: "Git config safety probe returned an empty config key.",
      };
    }
    try {
      entries.push(STRICT_UTF8_DECODER.decode(slice));
    } catch {
      return {
        ok: false,
        reason:
          "Git config contains non-UTF-8 driver bytes that cannot be neutralized safely.",
      };
    }
  }
  return { ok: true, entries };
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

export interface VerifyConfinedLinkedWorktreeAdminOptions {
  readonly commonDirReal: string;
  readonly targetWorktreeReal: string;
  readonly platform: NodeJS.Platform;
  readonly requireExistingBackPointer: boolean;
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

  // Walk upward from leafPath to matchedRoot verifying zero symlink segments
  // inside or aliasing matchedRoot (while tolerating OS temp prefixes such as
  // macOS /tmp -> /private/tmp outside matchedRoot).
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

function isAbsWorktreeAnchored(
  raw: string,
  targets: readonly string[],
  platform: NodeJS.Platform,
): boolean {
  const sep = platform === "win32" ? "\\" : "/";
  const clean = (
    platform === "win32"
      ? raw.replace(/\//gu, "\\").replace(/\\+/gu, "\\")
      : raw.replace(/\/+/gu, "/")
  ).replace(/[\\/]+$/u, "");
  const fold = (s: string) =>
    isCaseInsensitivePlatform(platform) ? s.toLowerCase() : s;
  const rawFold = fold(clean);
  return targets.some((t) => {
    const aliases =
      platform === "darwin" && /^\/private\/(?:var|tmp|etc)\//u.test(t)
        ? [t, t.slice("/private".length)]
        : [t];
    return aliases.some((a) => {
      const af = fold(a.replace(/[\\/]+$/u, ""));
      if (rawFold === af) return true;
      if (!rawFold.startsWith(`${af}${sep}`)) return false;
      let depth = 0;
      for (const seg of rawFold.slice(af.length + 1).split(sep)) {
        if (!seg || seg === ".") continue;
        depth += seg === ".." ? -1 : 1;
        if (depth < 0) return false;
      }
      return true;
    });
  });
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
  const reject = (): GitInternalsFailure =>
    failInternal(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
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
  while (queue.length > 0) {
    const item = queue.shift()!;
    processed += 1;
    if (processed > MAX_INCLUDE_FILES) return reject();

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

    const configText = readRes.bytes.toString("utf8");
    const parsed = parseRepoLocalIncludesFromConfigText(configText);
    if (!parsed.ok) return reject();

    const parsedWorktrees = parseCoreWorktreeValuesFromConfigText(configText);
    if (!parsedWorktrees.ok) return reject();
    if (parsedWorktrees.values.length > 0) {
      const originDir = normalizePlatformPath(
        pathApiFor(platform).dirname(item.fileReal),
        platform,
      );
      for (const rawWorktree of parsedWorktrees.values) {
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
