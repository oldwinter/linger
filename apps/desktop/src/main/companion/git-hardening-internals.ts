import { constants as fsConstants, type BigIntStats } from "node:fs";
import * as fsp from "node:fs/promises";

import {
  isCaseInsensitivePlatform,
  isPathWithinRoot,
  normalizePlatformPath,
} from "../local-models-storage.js";
import {
  MAX_INTERNAL_POINTER_BYTES,
  checkContainedOptionalDirectory,
  checkContainedOptionalRegularFile,
  dedupeDirs,
  failInternal,
  isContainedRealDirectory,
  isMalformedInternalLiteral,
  isStrictDescendant,
  isValidHardlinkedModuleInfoBytes,
  matchConfinedPointerPath,
  parseAndValidateSubmoduleConfigText,
  pathApiFor,
  readOptionalAlternatesText,
  sameCanon,
  validateRefsHeadsEntry,
  type GitInternalsCheckResult,
  type GitInternalsFailure,
} from "./git-hardening-config-parse.js";
import { UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE } from "./git-hardening-policy.js";
import {
  MAX_LOOSE_OBJECTS_SCAN_ENTRIES,
  isNotFoundCode,
  isUnsafeRegularFileStat,
  readStrictGitDirPointerAsync,
  readStrictPathPointerAsync,
  validateContainedSubtreeFiles,
  validateDirectoryDirectEntries,
  validateObjectsSubtree,
  validateReftableTablesList,
} from "./git-hardening-metadata.js";
import { validateMultiPackIndexFiles } from "./git-hardening-midx.js";
import {
  isDisallowedAdminWorktreeTarget,
  isDotDotCollapseRejection,
  resolvePointerPathNoLexicalCollapseAsync,
  validateWorktreeAdminGitDirPointer,
} from "./git-hardening-pointer-resolve.js";
import {
  isHardlinkedRegularFile,
  isValidPreOpenRegularFileIdentity,
  readConfinedRegularFileAsync,
} from "./workspace-path-guard.js";

export {
  MAX_INTERNAL_POINTER_BYTES,
  MAX_LOOSE_OBJECTS_SCAN_ENTRIES,
  checkContainedOptionalDirectory,
  checkContainedOptionalRegularFile,
  dedupeDirs,
  failInternal,
  isContainedRealDirectory,
  isMalformedInternalLiteral,
  isStrictDescendant,
  pathApiFor,
  sameCanon,
  type GitInternalsCheckResult,
  type GitInternalsFailure,
};

const MAX_SUBMODULE_CONFIG_BYTES = 256 * 1024;
const MAX_REFS_SCAN_DEPTH = 16;
const MAX_REFS_SCAN_ENTRIES = 8192;
const MAX_PACK_SCAN_DEPTH = 2;
const MAX_PACK_SCAN_ENTRIES = 4096;
const MAX_REFTABLE_SCAN_DEPTH = 0;
const MAX_REFTABLE_SCAN_ENTRIES = 4096;
const MAX_STATE_SUBTREE_SCAN_DEPTH = 2;
const MAX_STATE_SUBTREE_SCAN_ENTRIES = 1024;
const MAX_HOOKS_SCAN_DEPTH = 4;
const MAX_MODULE_INFO_PACKS_BYTES = 256 * 1024;
const IMMUTABLE_MODULE_OBJECT_REL_RE =
  /^(?:[^/]+\/)+objects\/(?:[0-9a-f]{2}\/(?:[0-9a-f]{38}|[0-9a-f]{62})|pack\/pack-(?:[0-9a-f]{40}|[0-9a-f]{64})\.(?:pack|idx|rev|bitmap|mtimes))$/u;
const FORMAT_VALIDATED_MODULE_INFO_REL_RE =
  /^(?:[^/]+\/)+objects\/info\/(packs|commit-graph)$/u;
export const MAX_WORKTREES_SCAN_ENTRIES = 1024;

const GIT_STATE_SUBTREES: readonly string[] = [
  "rebase-merge",
  "rebase-apply",
  "sequencer",
  "rr-cache",
];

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

    let wtOwnerRoot: string | undefined;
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
        const resolvedWt = await resolvePointerPathNoLexicalCollapseAsync(
          adminReal,
          rawGitdir,
          platform,
        );
        if (resolvedWt.ok && resolvedWt.exists) {
          wtOwnerRoot = normalizePlatformPath(
            pathApi.dirname(resolvedWt.resolvedReal),
            platform,
          );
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
          wtOwnerRoot,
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

async function validateModuleCommondirPointer(
  curDir: string,
  childPath: string,
  modulesDirReal: string,
  platform: NodeJS.Platform,
): Promise<GitInternalsCheckResult> {
  const api = pathApiFor(platform);
  const raw = await readStrictPathPointerAsync(
    childPath,
    MAX_INTERNAL_POINTER_BYTES,
  );
  if (
    raw === undefined ||
    isMalformedInternalLiteral(raw, platform) ||
    !matchConfinedPointerPath(curDir, raw, [modulesDirReal], platform, false)
  ) {
    return failInternal(
      "Refusing to run Git: submodule commondir pointer is invalid.",
    );
  }
  const res = await resolvePointerPathNoLexicalCollapseAsync(
    curDir,
    raw,
    platform,
  );
  if (!res.ok || res.leafWasSymlink || res.traversedNonRootSymlink) {
    return failInternal(
      !res.ok && isDotDotCollapseRejection(res)
        ? res.reason
        : "Refusing to run Git: submodule commondir target cannot be verified.",
    );
  }
  const st = await fsp.lstat(res.resolvedReal).catch(() => undefined);
  const nested = await fsp
    .lstat(api.join(res.resolvedReal, "commondir"))
    .then(() => true)
    .catch(() => false);
  if (
    !st ||
    st.isSymbolicLink() ||
    !st.isDirectory() ||
    nested ||
    !isStrictDescendant(modulesDirReal, res.resolvedReal, platform)
  ) {
    return failInternal(
      "Refusing to run Git: submodule commondir escapes verified modules directory.",
    );
  }
  return { ok: true };
}

async function validateModuleGitdirPointer(
  curDir: string,
  childPath: string,
  baseReal: string,
  platform: NodeJS.Platform,
  ownerRootReal?: string,
): Promise<GitInternalsCheckResult> {
  const api = pathApiFor(platform);
  const raw = await readStrictPathPointerAsync(
    childPath,
    MAX_INTERNAL_POINTER_BYTES,
  );
  if (raw === undefined || isMalformedInternalLiteral(raw, platform)) {
    return failInternal(
      "Refusing to run Git: submodule gitdir pointer is invalid.",
    );
  }
  const res = await resolvePointerPathNoLexicalCollapseAsync(
    curDir,
    raw,
    platform,
  );
  if (!res.ok || res.leafWasSymlink || res.traversedNonRootSymlink) {
    return failInternal(
      !res.ok && isDotDotCollapseRejection(res)
        ? res.reason
        : "Refusing to run Git: submodule gitdir pointer target cannot be verified.",
    );
  }
  const targetRoot = normalizePlatformPath(
    api.dirname(res.resolvedReal),
    platform,
  );
  if (
    api.basename(res.resolvedReal).toLowerCase() !== ".git" ||
    isDisallowedAdminWorktreeTarget(targetRoot, platform) ||
    !ownerRootReal ||
    !isStrictDescendant(ownerRootReal, targetRoot, platform) ||
    isPathWithinRoot(baseReal, targetRoot, platform)
  ) {
    return failInternal(
      "Refusing to run Git: submodule gitdir pointer escapes verified repository boundary.",
    );
  }
  const back = await readStrictGitDirPointerAsync(
    res.resolvedReal,
    MAX_INTERNAL_POINTER_BYTES,
  );
  if (!back || isMalformedInternalLiteral(back, platform)) {
    return failInternal(
      "Refusing to run Git: submodule gitdir back-pointer is invalid.",
    );
  }
  const backRes = await resolvePointerPathNoLexicalCollapseAsync(
    targetRoot,
    back,
    platform,
  );
  if (
    !backRes.ok ||
    backRes.leafWasSymlink ||
    backRes.traversedNonRootSymlink ||
    !sameCanon(backRes.resolvedReal, curDir, platform)
  ) {
    return failInternal(
      "Refusing to run Git: submodule gitdir back-pointer does not match module directory.",
    );
  }
  return { ok: true };
}

async function validateModuleMetadataFile(
  curDir: string,
  curRelLower: string,
  childPath: string,
  lowerName: string,
  baseReal: string,
  modulesDirReal: string,
  platform: NodeJS.Platform,
  ownerRootReal?: string,
): Promise<GitInternalsCheckResult> {
  const api = pathApiFor(platform);
  if (lowerName === "config" || lowerName === "config.worktree") {
    const readRes = await readConfinedRegularFileAsync(
      childPath,
      MAX_SUBMODULE_CONFIG_BYTES,
    );
    if (
      !readRes.ok ||
      readRes.sizeBytes > MAX_SUBMODULE_CONFIG_BYTES ||
      readRes.bytes.includes(0)
    ) {
      return failInternal(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
    }
    const parsed = parseAndValidateSubmoduleConfigText(
      readRes.bytes.toString("utf8"),
    );
    return parsed.ok ? { ok: true } : failInternal(parsed.reason);
  }
  if (lowerName === "commondir") {
    return validateModuleCommondirPointer(
      curDir,
      childPath,
      modulesDirReal,
      platform,
    );
  }
  if (
    (lowerName === "alternates" || lowerName === "http-alternates") &&
    (curRelLower.endsWith("/objects/info") || curRelLower === "objects/info")
  ) {
    const modDir = api.dirname(api.dirname(curDir));
    return validateAlternatesFiles(
      modDir,
      [api.join(modDir, "objects")],
      platform,
    );
  }
  if (lowerName === "gitdir") {
    return validateModuleGitdirPointer(
      curDir,
      childPath,
      baseReal,
      platform,
      ownerRootReal,
    );
  }
  return { ok: true };
}

async function isFormatValidatedHardlinkedModuleInfoFile(
  filePath: string,
  preStat: BigIntStats,
  kind: "packs" | "commit-graph",
): Promise<boolean> {
  const flags =
    fsConstants.O_RDONLY |
    (fsConstants.O_NOFOLLOW ?? 0) |
    (fsConstants.O_NONBLOCK ?? 0);
  const fh = await fsp.open(filePath, flags).catch(() => null);
  if (!fh) return false;
  try {
    const st = await fh.stat({ bigint: true });
    if (
      !st.isFile() ||
      st.nlink < 1n ||
      st.dev !== preStat.dev ||
      BigInt.asUintN(64, st.ino) !== BigInt.asUintN(64, preStat.ino)
    ) {
      return false;
    }
    if (kind === "commit-graph") {
      if (st.size < 8n) return false;
      const h = Buffer.alloc(8);
      const { bytesRead } = await fh.read(h, 0, 8, 0);
      return bytesRead === 8 && isValidHardlinkedModuleInfoBytes(h, kind);
    }
    if (st.size > BigInt(MAX_MODULE_INFO_PACKS_BYTES)) return false;
    const cap = Math.min(Number(st.size) + 1, MAX_MODULE_INFO_PACKS_BYTES + 1);
    const buf = Buffer.alloc(cap);
    let n = 0;
    for (let r = 1; n < cap && r > 0; n += r) {
      r = (await fh.read(buf, n, cap - n, n)).bytesRead;
    }
    return (
      n <= MAX_MODULE_INFO_PACKS_BYTES &&
      isValidHardlinkedModuleInfoBytes(buf.subarray(0, n), kind)
    );
  } catch {
    return false;
  } finally {
    await fh.close().catch(() => undefined);
  }
}

async function validateModulesSubtree(
  baseReal: string,
  modulesDirReal: string,
  platform: NodeJS.Platform,
  ownerRootReal?: string,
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
    const curRelLower = cur.rel.toLowerCase();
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
      const lowerName = entry.name.toLowerCase();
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
        if (lowerName === "reftable") {
          const r = await validateReftableTablesList(childReal, platform);
          if (!r.ok) return r;
        } else if (
          lowerName === "pack" &&
          (curRelLower.endsWith("/objects") || curRelLower === "objects")
        ) {
          const r = await validateMultiPackIndexFiles(childReal, platform);
          if (!r.ok) return r;
        }
        stack.push({ dir: childReal, rel, depth: cur.depth + 1 });
        continue;
      }
      const isRegDisk =
        lst.isFile() &&
        lst.nlink >= 1n &&
        lst.dev >= 0n &&
        BigInt.asUintN(64, lst.ino) !== 0n;
      if (
        isUnsafeRegularFileStat(lst) &&
        !(isRegDisk && IMMUTABLE_MODULE_OBJECT_REL_RE.test(rel))
      ) {
        const m = isRegDisk
          ? FORMAT_VALIDATED_MODULE_INFO_REL_RE.exec(rel)
          : null;
        const okInfo =
          m !== null &&
          (await isFormatValidatedHardlinkedModuleInfoFile(
            childPath,
            lst,
            m[1] as "packs" | "commit-graph",
          ));
        if (!okInfo) {
          return failInternal(
            "Refusing to run Git: git modules contains a hardlinked or non-regular file.",
          );
        }
      }
      const metaRes = await validateModuleMetadataFile(
        cur.dir,
        curRelLower,
        childPath,
        lowerName,
        baseReal,
        modulesDirReal,
        platform,
        ownerRootReal,
      );
      if (!metaRes.ok) return metaRes;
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
      const dirBase = pathApi.basename(dir);
      const ownerRoot =
        (isCaseInsensitivePlatform(platform)
          ? dirBase.toLowerCase()
          : dirBase) === ".git"
          ? normalizePlatformPath(pathApi.dirname(dir), platform)
          : undefined;
      const r = await validateModulesSubtree(
        dir,
        modulesDirReal,
        platform,
        ownerRoot,
      );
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
