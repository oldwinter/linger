import type { BigIntStats } from "node:fs";
import * as fsp from "node:fs/promises";
import path from "node:path";

import {
  isCaseInsensitivePlatform,
  isPathWithinRoot,
  isWindowsDeviceNamespacePath,
  normalizePlatformPath,
} from "../local-models-storage.js";
import { normalizeWorkspacePath } from "../workspace-grants.js";
import { CONTROL_CHAR_RE } from "./git-hardening-config-parse.js";
import {
  STRICT_UTF8_DECODER,
  UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE,
} from "./git-hardening-policy.js";
import {
  MAX_LOOSE_OBJECTS_SCAN_ENTRIES,
  isNotFoundCode,
  isUnsafeRegularFileStat,
  readStrictPathPointerAsync,
  validateContainedSubtreeFiles,
  validateDirectoryDirectEntries,
  validateObjectsSubtree,
  validateReftableTablesList,
} from "./git-hardening-metadata.js";
import { validateMultiPackIndexFiles } from "./git-hardening-midx.js";
import {
  isDotDotCollapseRejection,
  resolvePointerPathNoLexicalCollapseAsync,
  validateWorktreeAdminGitDirPointer,
} from "./git-hardening-pointer-resolve.js";
import {
  hasWindowsAdsPath,
  isHardlinkedRegularFile,
  isValidPreOpenRegularFileIdentity,
  readConfinedRegularFileAsync,
} from "./workspace-path-guard.js";

const MAX_ALTERNATES_FILE_BYTES = 64 * 1024;
export const MAX_INTERNAL_POINTER_BYTES = 4096;
const MAX_REFS_SCAN_DEPTH = 16;
const MAX_REFS_SCAN_ENTRIES = 8192;
const MAX_PACK_SCAN_DEPTH = 2;
const MAX_PACK_SCAN_ENTRIES = 4096;
const MAX_REFTABLE_SCAN_DEPTH = 0;
const MAX_REFTABLE_SCAN_ENTRIES = 4096;
const MAX_STATE_SUBTREE_SCAN_DEPTH = 2;
const MAX_STATE_SUBTREE_SCAN_ENTRIES = 1024;
const MAX_HOOKS_SCAN_DEPTH = 4;
const IMMUTABLE_MODULE_OBJECT_REL_RE =
  /^(?:[^/]+\/)+objects\/(?:[0-9a-f]{2}\/(?:[0-9a-f]{38}|[0-9a-f]{62})|pack\/pack-(?:[0-9a-f]{40}|[0-9a-f]{64})\.(?:pack|idx|rev|bitmap|mtimes))$/u;
export { MAX_LOOSE_OBJECTS_SCAN_ENTRIES };
export const MAX_WORKTREES_SCAN_ENTRIES = 1024;

const GIT_STATE_SUBTREES: readonly string[] = [
  "rebase-merge",
  "rebase-apply",
  "sequencer",
  "rr-cache",
];

export interface GitInternalsFailure {
  readonly ok: false;
  readonly reason: string;
}

export type GitInternalsCheckResult =
  | { readonly ok: true }
  | GitInternalsFailure;

export interface ValidateGitDirInternalsOptions {
  readonly allowedAlternateObjectDirs?: readonly string[];
  readonly maxLooseObjectEntries?: number;
  readonly trustedWorktreesBase?: string;
}

const INTERNAL_OPTIONAL_DIRS: readonly (readonly string[])[] = [
  ["objects"],
  ["objects", "pack"],
  ["objects", "info"],
  ["refs"],
  ["refs", "tags"],
  ["reftable"],
  ["info"],
  ["worktrees"],
  ["hooks"],
  ["logs"],
  ["modules"],
];

const INTERNAL_CRITICAL_FILES: readonly {
  readonly segments: readonly string[];
  readonly label: string;
  readonly customFailReason?: string;
}[] = [
  { segments: ["HEAD"], label: "git HEAD" },
  { segments: ["index"], label: "git index" },
  { segments: ["packed-refs"], label: "git packed-refs" },
  {
    segments: ["config"],
    label: "git config",
    customFailReason: UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE,
  },
  {
    segments: ["config.worktree"],
    label: "git config.worktree",
    customFailReason: UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE,
  },
  { segments: ["info", "exclude"], label: "git info/exclude" },
  { segments: ["info", "attributes"], label: "git info/attributes" },
  { segments: ["info", "refs"], label: "git info/refs" },
  { segments: ["objects", "info", "packs"], label: "git objects/info/packs" },
];

const WORKTREE_ADMIN_FILES: readonly string[] = [
  "gitdir",
  "commondir",
  "HEAD",
  "index",
  "config.worktree",
  "locked",
];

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

/**
 * Verifies every segment under `baseReal` is a real non-symlink directory whose
 * canonical `realpath` stays strictly inside `baseReal`.
 */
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
      if (isNotFoundCode(error)) return { ok: true, present: false };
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
    if (isNotFoundCode(error)) return { ok: true, present: false };
    return failInternal(`Refusing to run Git: unable to resolve ${label}.`);
  }
  if (!isStrictDescendant(normBase, dirReal, platform)) {
    return failInternal(
      `Refusing to run Git: ${label} escapes the verified git directory.`,
    );
  }
  return { ok: true, present: true, dirReal };
}

/**
 * Verifies an optional file under `baseReal` (if present) is a regular,
 * single-link (`nlink === 1n`), non-symlink, non-FIFO file with no symlink
 * parent segments and `realpath` strictly inside `baseReal`.
 */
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
      if (isNotFoundCode(error)) return { ok: true, present: false };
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
    if (isNotFoundCode(error)) return { ok: true, present: false };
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
  if (isUnsafeRegularFileStat(lst)) {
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

async function validateRefsHeadsEntry(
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
    if (isNotFoundCode(error)) return { ok: true };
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

async function validateWorktreesSubdir(
  dirReal: string,
  commonDirReal: string,
  platform: NodeJS.Platform,
  trustedWorktreesBase?: string,
): Promise<GitInternalsCheckResult> {
  const wtDirCheck = await checkContainedOptionalDirectory(
    dirReal,
    ["worktrees"],
    "git worktrees",
    platform,
  );
  if (!wtDirCheck.ok) return wtDirCheck;
  if (!wtDirCheck.present) return { ok: true };

  const pathApi = pathApiFor(platform);
  let entries;
  try {
    entries = await fsp.readdir(wtDirCheck.dirReal, { withFileTypes: true });
  } catch (error) {
    if (isNotFoundCode(error)) return { ok: true };
    return failInternal(
      "Refusing to run Git: unable to inspect git worktrees.",
    );
  }
  if (entries.length > MAX_WORKTREES_SCAN_ENTRIES) {
    return failInternal(
      "Refusing to run Git: git worktrees exceeded safe inspection limit.",
    );
  }

  for (const entry of entries) {
    const childPath = pathApi.join(wtDirCheck.dirReal, entry.name);
    let lst: BigIntStats;
    try {
      lst = await fsp.lstat(childPath, { bigint: true });
    } catch (error) {
      if (isNotFoundCode(error)) continue;
      return failInternal(
        "Refusing to run Git: unable to inspect git worktree admin entry.",
      );
    }
    if (lst.isSymbolicLink()) {
      return failInternal(
        "Refusing to run Git: symlink entry inside git worktrees is not permitted.",
      );
    }
    if (lst.isFile()) {
      if (
        isHardlinkedRegularFile(lst) ||
        !isValidPreOpenRegularFileIdentity(lst)
      ) {
        return failInternal(
          "Refusing to run Git: hardlinked file inside git worktrees is not permitted.",
        );
      }
      continue;
    }
    if (!lst.isDirectory()) {
      return failInternal(
        "Refusing to run Git: non-directory entry inside git worktrees is not permitted.",
      );
    }

    let adminReal: string;
    try {
      adminReal = normalizePlatformPath(
        await fsp.realpath(childPath),
        platform,
      );
    } catch {
      return failInternal(
        "Refusing to run Git: unable to resolve git worktree admin directory.",
      );
    }
    if (!isStrictDescendant(wtDirCheck.dirReal, adminReal, platform)) {
      return failInternal(
        "Refusing to run Git: git worktree admin directory escapes git worktrees.",
      );
    }

    for (const file of WORKTREE_ADMIN_FILES) {
      const checked = await checkContainedOptionalRegularFile(
        adminReal,
        [file],
        `git worktree ${file}`,
        platform,
        file === "config.worktree"
          ? UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE
          : undefined,
      );
      if (!checked.ok) return checked;
      if (checked.present && file === "commondir") {
        const rawCommon = await readStrictPathPointerAsync(
          checked.fileReal,
          MAX_INTERNAL_POINTER_BYTES,
        );
        if (
          rawCommon === undefined ||
          isMalformedInternalLiteral(rawCommon, platform)
        ) {
          return failInternal(
            "Refusing to run Git: git worktree commondir pointer is invalid.",
          );
        }
        const resolvedCommon = await resolvePointerPathNoLexicalCollapseAsync(
          adminReal,
          rawCommon,
          platform,
        );
        if (!resolvedCommon.ok) {
          return failInternal(
            isDotDotCollapseRejection(resolvedCommon)
              ? resolvedCommon.reason
              : "Refusing to run Git: git worktree commondir target cannot be resolved.",
          );
        }
        const targetCommonReal = resolvedCommon.resolvedReal;
        if (!sameCanon(targetCommonReal, commonDirReal, platform)) {
          return failInternal(
            "Refusing to run Git: git worktree commondir escapes verified repository common gitdir.",
          );
        }
      }
      if (checked.present && file === "gitdir") {
        const rawGitdir = await readStrictPathPointerAsync(
          checked.fileReal,
          MAX_INTERNAL_POINTER_BYTES,
        );
        if (
          rawGitdir === undefined ||
          isMalformedInternalLiteral(rawGitdir, platform)
        ) {
          return failInternal(
            "Refusing to run Git: git worktree gitdir pointer is invalid.",
          );
        }
        const gitdirValid = await validateWorktreeAdminGitDirPointer(
          adminReal,
          commonDirReal,
          rawGitdir,
          platform,
          trustedWorktreesBase,
        );
        if (!gitdirValid.ok) {
          return failInternal(gitdirValid.reason);
        }
      }
    }

    const wtAdminEntries = await validateDirectoryDirectEntries(
      adminReal,
      adminReal,
      "git worktree admin",
      platform,
    );
    if (!wtAdminEntries.ok) return wtAdminEntries;

    const wtInfoCheck = await checkContainedOptionalDirectory(
      adminReal,
      ["info"],
      "git worktree info",
      platform,
    );
    if (!wtInfoCheck.ok) return wtInfoCheck;
    if (wtInfoCheck.present) {
      const wtInfoEntries = await validateDirectoryDirectEntries(
        adminReal,
        wtInfoCheck.dirReal,
        "git worktree info",
        platform,
      );
      if (!wtInfoEntries.ok) return wtInfoEntries;
    }

    for (const sub of ["logs", "refs", "reftable", "modules"] as const) {
      const subCheck = await checkContainedOptionalDirectory(
        adminReal,
        [sub],
        `git worktree ${sub}`,
        platform,
      );
      if (!subCheck.ok) return subCheck;
      if (!subCheck.present) continue;
      if (sub === "modules") {
        const modWalk = await validateModulesSubtree(
          adminReal,
          subCheck.dirReal,
          platform,
        );
        if (!modWalk.ok) return modWalk;
        continue;
      }
      const walked = await validateContainedSubtreeFiles(
        adminReal,
        subCheck.dirReal,
        `git worktree ${sub}`,
        platform,
        sub === "reftable" ? MAX_REFTABLE_SCAN_DEPTH : MAX_REFS_SCAN_DEPTH,
        sub === "reftable" ? MAX_REFTABLE_SCAN_ENTRIES : MAX_REFS_SCAN_ENTRIES,
      );
      if (!walked.ok) return walked;
      if (sub === "reftable") {
        const tablesCheck = await validateReftableTablesList(
          subCheck.dirReal,
          platform,
        );
        if (!tablesCheck.ok) return tablesCheck;
      }
    }

    const stateRes = await validateStateSubtrees(
      adminReal,
      "git worktree ",
      platform,
    );
    if (!stateRes.ok) return stateRes;
  }
  return { ok: true };
}

async function validateStateSubtrees(
  baseReal: string,
  labelPrefix: string,
  platform: NodeJS.Platform,
): Promise<GitInternalsCheckResult> {
  for (const stateDir of GIT_STATE_SUBTREES) {
    const label = `${labelPrefix}${stateDir}`;
    const stateCheck = await checkContainedOptionalDirectory(
      baseReal,
      [stateDir],
      label,
      platform,
    );
    if (!stateCheck.ok) return stateCheck;
    if (!stateCheck.present) continue;
    const walked = await validateContainedSubtreeFiles(
      baseReal,
      stateCheck.dirReal,
      label,
      platform,
      MAX_STATE_SUBTREE_SCAN_DEPTH,
      MAX_STATE_SUBTREE_SCAN_ENTRIES,
    );
    if (!walked.ok) return walked;
  }
  return { ok: true };
}

async function readOptionalAlternatesText(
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

async function validateAlternatesFiles(
  dirReal: string,
  allowedAlternateObjectDirs: readonly string[],
  platform: NodeJS.Platform,
): Promise<GitInternalsCheckResult> {
  const pathApi = pathApiFor(platform);
  const altRead = await readOptionalAlternatesText(
    dirReal,
    "alternates",
    platform,
  );
  if (!altRead.ok) return altRead;

  if (altRead.text !== undefined) {
    const objectsDirReal = normalizePlatformPath(
      pathApi.join(dirReal, "objects"),
      platform,
    );
    for (const line of altRead.text.split("\n")) {
      if (line.length === 0 || line.startsWith("#")) continue;
      if (
        line.startsWith('"') ||
        line !== line.trim() ||
        isMalformedInternalLiteral(line, platform) ||
        line.includes("\uFFFD")
      ) {
        return failInternal(
          "Refusing to run Git: git objects/info/alternates contains an invalid entry.",
        );
      }
      const resolvedAlt = await resolvePointerPathNoLexicalCollapseAsync(
        objectsDirReal,
        line,
        platform,
      );
      if (!resolvedAlt.ok) {
        return failInternal(
          isDotDotCollapseRejection(resolvedAlt)
            ? resolvedAlt.reason
            : "Refusing to run Git: git objects/info/alternates target cannot be verified.",
        );
      }
      if (resolvedAlt.leafWasSymlink) {
        return failInternal(
          "Refusing to run Git: git objects/info/alternates target must be a real directory.",
        );
      }
      try {
        const candidateLstat = await fsp.lstat(resolvedAlt.resolvedReal, {
          bigint: true,
        });
        if (candidateLstat.isSymbolicLink() || !candidateLstat.isDirectory()) {
          return failInternal(
            "Refusing to run Git: git objects/info/alternates target must be a real directory.",
          );
        }
      } catch {
        return failInternal(
          "Refusing to run Git: git objects/info/alternates target cannot be verified.",
        );
      }
      const targetReal = resolvedAlt.resolvedReal;
      if (
        !allowedAlternateObjectDirs.some((allowed) =>
          sameCanon(allowed, targetReal, platform),
        )
      ) {
        return failInternal(
          "Refusing to run Git: git objects/info/alternates targets an object directory outside the verified repository.",
        );
      }
    }
  }

  const httpAltRead = await readOptionalAlternatesText(
    dirReal,
    "http-alternates",
    platform,
  );
  if (!httpAltRead.ok) return httpAltRead;
  if (httpAltRead.text !== undefined) {
    for (const line of httpAltRead.text.split("\n")) {
      if (line.length === 0 || line.startsWith("#")) continue;
      return failInternal(
        "Refusing to run Git: git objects/info/http-alternates is not permitted.",
      );
    }
  }
  return { ok: true };
}

async function validateModulesSubtree(
  baseReal: string,
  modulesDirReal: string,
  platform: NodeJS.Platform,
): Promise<GitInternalsCheckResult> {
  const api = pathApiFor(platform);
  const stack: {
    readonly dir: string;
    readonly rel: string;
    readonly depth: number;
  }[] = [{ dir: modulesDirReal, rel: "", depth: 0 }];
  let visited = 0;

  while (stack.length > 0) {
    const cur = stack.pop()!;
    let entries;
    try {
      entries = await fsp.readdir(cur.dir, { withFileTypes: true });
    } catch (error) {
      if (isNotFoundCode(error)) continue;
      return failInternal("Refusing to run Git: unable to scan git modules.");
    }
    for (const entry of entries) {
      if (++visited > MAX_REFS_SCAN_ENTRIES) {
        return failInternal(
          "Refusing to run Git: git modules exceeded safe inspection entry limit.",
        );
      }
      const childPath = api.join(cur.dir, entry.name);
      let lst: BigIntStats;
      try {
        lst = await fsp.lstat(childPath, { bigint: true });
      } catch (error) {
        if (isNotFoundCode(error)) continue;
        return failInternal(
          "Refusing to run Git: unable to inspect git modules entry.",
        );
      }
      if (lst.isSymbolicLink()) {
        return failInternal(
          "Refusing to run Git: symlink entry inside git modules is not permitted.",
        );
      }
      const rel = cur.rel ? `${cur.rel}/${entry.name}` : entry.name;
      if (lst.isDirectory()) {
        if (cur.depth + 1 > MAX_REFS_SCAN_DEPTH) {
          return failInternal(
            "Refusing to run Git: git modules exceeded safe directory depth limit.",
          );
        }
        const childReal = normalizePlatformPath(
          await fsp.realpath(childPath).catch(() => ""),
          platform,
        );
        if (!childReal || !isStrictDescendant(baseReal, childReal, platform)) {
          return failInternal(
            "Refusing to run Git: directory inside git modules escapes git directory.",
          );
        }
        stack.push({ dir: childReal, rel, depth: cur.depth + 1 });
        continue;
      }
      const isImmutableObj =
        lst.isFile() &&
        !lst.isFIFO() &&
        !lst.isSocket() &&
        !lst.isBlockDevice() &&
        !lst.isCharacterDevice() &&
        lst.nlink >= 1n &&
        lst.dev >= 0n &&
        BigInt.asUintN(64, lst.ino) !== 0n &&
        IMMUTABLE_MODULE_OBJECT_REL_RE.test(rel);
      if (isUnsafeRegularFileStat(lst) && !isImmutableObj) {
        return failInternal(
          "Refusing to run Git: git modules contains a hardlinked or non-regular file.",
        );
      }
    }
  }
  return { ok: true };
}

/**
 * Validates internal Git directories, critical single-link control files,
 * bounded `refs/`, `logs/`, `hooks/`, `modules/`, `reftable/`, `objects/`
 * (loose fan-out, `pack/`, `info/`), `worktrees/` admin metadata, and
 * `objects/info/alternates` confinement for both `gitDirReal` and
 * `commonDirReal`.
 */
export async function validateGitDirInternals(
  gitDirReal: string,
  commonDirReal: string,
  platform: NodeJS.Platform = process.platform,
  options?: ValidateGitDirInternalsOptions,
): Promise<GitInternalsCheckResult> {
  const pathApi = pathApiFor(platform);
  const normCommon = normalizePlatformPath(commonDirReal, platform);
  const dirs = dedupeDirs([gitDirReal, commonDirReal], platform);
  const allowedAlts = dedupeDirs(
    options?.allowedAlternateObjectDirs ?? [
      pathApi.join(normCommon, "objects"),
    ],
    platform,
  );
  const maxLooseEntries =
    options?.maxLooseObjectEntries ?? MAX_LOOSE_OBJECTS_SCAN_ENTRIES;

  for (const dir of dirs) {
    const optDirs = new Map<string, string>();
    for (const segs of INTERNAL_OPTIONAL_DIRS) {
      const key = segs.join("/");
      const checked = await checkContainedOptionalDirectory(
        dir,
        segs,
        `git ${key}`,
        platform,
      );
      if (!checked.ok) return checked;
      if (checked.present) optDirs.set(key, checked.dirReal);
    }

    const refsDirReal = optDirs.get("refs");
    const reftableDirReal = optDirs.get("reftable");
    if (refsDirReal) {
      const hasReftableDir =
        Boolean(reftableDirReal) ||
        (!sameCanon(dir, normCommon, platform) &&
          (await isContainedRealDirectory(normCommon, ["reftable"], platform)));
      const headsCheck = await validateRefsHeadsEntry(
        dir,
        refsDirReal,
        hasReftableDir,
        platform,
      );
      if (!headsCheck.ok) return headsCheck;
    }

    const objectsDirReal = optDirs.get("objects");
    if (objectsDirReal) {
      const objectsCheck = await validateObjectsSubtree(
        dir,
        objectsDirReal,
        platform,
        maxLooseEntries,
      );
      if (!objectsCheck.ok) return objectsCheck;
    }

    for (const entry of INTERNAL_CRITICAL_FILES) {
      const checked = await checkContainedOptionalRegularFile(
        dir,
        entry.segments,
        entry.label,
        platform,
        entry.customFailReason,
      );
      if (!checked.ok) return checked;
    }

    const dirEntriesCheck = await validateDirectoryDirectEntries(
      dir,
      dir,
      "git directory",
      platform,
    );
    if (!dirEntriesCheck.ok) return dirEntriesCheck;

    const infoDirReal = optDirs.get("info");
    if (infoDirReal) {
      const r = await validateDirectoryDirectEntries(
        dir,
        infoDirReal,
        "git info",
        platform,
      );
      if (!r.ok) return r;
    }

    for (const [key, maxD, maxE] of [
      ["refs", MAX_REFS_SCAN_DEPTH, MAX_REFS_SCAN_ENTRIES],
      ["logs", MAX_REFS_SCAN_DEPTH, MAX_REFS_SCAN_ENTRIES],
      ["hooks", MAX_HOOKS_SCAN_DEPTH, MAX_STATE_SUBTREE_SCAN_ENTRIES],
      ["reftable", MAX_REFTABLE_SCAN_DEPTH, MAX_REFTABLE_SCAN_ENTRIES],
      ["objects/pack", MAX_PACK_SCAN_DEPTH, MAX_PACK_SCAN_ENTRIES],
    ] as const) {
      const subDir = optDirs.get(key);
      if (!subDir) continue;
      const r = await validateContainedSubtreeFiles(
        dir,
        subDir,
        `git ${key}`,
        platform,
        maxD,
        maxE,
      );
      if (!r.ok) return r;
    }

    if (reftableDirReal) {
      const r = await validateReftableTablesList(reftableDirReal, platform);
      if (!r.ok) return r;
    }
    const packDirReal = optDirs.get("objects/pack");
    if (packDirReal) {
      const r = await validateMultiPackIndexFiles(packDirReal, platform);
      if (!r.ok) return r;
    }
    const modulesDirReal = optDirs.get("modules");
    if (modulesDirReal) {
      const r = await validateModulesSubtree(dir, modulesDirReal, platform);
      if (!r.ok) return r;
    }
    const stateRes = await validateStateSubtrees(dir, "git ", platform);
    if (!stateRes.ok) return stateRes;
    const wtRes = await validateWorktreesSubdir(
      dir,
      normCommon,
      platform,
      options?.trustedWorktreesBase,
    );
    if (!wtRes.ok) return wtRes;
    const altRes = await validateAlternatesFiles(dir, allowedAlts, platform);
    if (!altRes.ok) return altRes;
    const objectsInfoDirReal = optDirs.get("objects/info");
    if (objectsInfoDirReal) {
      const r = await validateContainedSubtreeFiles(
        dir,
        objectsInfoDirReal,
        "git objects/info",
        platform,
        MAX_PACK_SCAN_DEPTH,
        MAX_PACK_SCAN_ENTRIES,
      );
      if (!r.ok) return r;
    }
  }

  return { ok: true };
}
