import type { BigIntStats } from "node:fs";
import * as fsp from "node:fs/promises";

import {
  isAbsolutePlatformPath,
  isPathWithinRoot,
  normalizePlatformPath,
} from "../local-models-storage.js";
import { parseSubmodulePathsFromGitmodulesText } from "./git-hardening-config-lexer.js";
import {
  MAX_INTERNAL_POINTER_BYTES,
  checkContainedOptionalRegularFile,
  dedupeDirs,
  failInternal,
  isMalformedInternalLiteral,
  isNotFoundErr,
  isStrictDescendant,
  isUnsafeFileStat,
  pathApiFor,
  type GitInternalsCheckResult,
  type GitInternalsFailure,
} from "./git-hardening-config-parse.js";
import {
  STRICT_UTF8_DECODER,
  UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE,
} from "./git-hardening-policy.js";
import {
  validateSingleSubmoduleConfigQueue,
  validateSubmoduleConfigTree,
  type SubmoduleWorktreeValidator,
} from "./git-hardening-submodule-validate.js";
import { readConfinedRegularFileAsync } from "./workspace-path-guard.js";

const MAX_CONFIG_FILE_BYTES = 256 * 1024;
const MAX_INLINE_SUBMODULE_GITDIRS = 64;
const MAX_INDEX_SCAN_BYTES = 64 * 1024 * 1024;

export interface GitIndexParseFailure {
  readonly ok: false;
  readonly reason: string;
}

/**
 * Pure-FS Git index (DIRC v2/v3/v4, SHA-1/SHA-256) scanner extracting all
 * tracked gitlink (`mode 160000`) paths plus any split-index `link` OID so
 * submodule gitdirs are validated even without `.gitmodules` or `.git/modules`.
 */
export function parseGitIndexGitlinkPaths(
  buf: Buffer,
  hashBytes: 20 | 32,
):
  | {
      readonly ok: true;
      readonly gitlinks: readonly string[];
      readonly sharedIndexOid?: string;
    }
  | GitIndexParseFailure {
  const fail = (): GitIndexParseFailure => ({
    ok: false,
    reason: "Refusing to run Git: git index file is malformed.",
  });
  if (
    buf.byteLength < 12 + hashBytes ||
    buf[0] !== 0x44 ||
    buf[1] !== 0x49 ||
    buf[2] !== 0x52 ||
    buf[3] !== 0x43
  ) {
    return fail();
  }
  const ver = buf.readUInt32BE(4);
  if (ver !== 2 && ver !== 3 && ver !== 4) return fail();
  const count = buf.readUInt32BE(8);
  const minFixed = 40 + hashBytes + 2;
  if (count > Math.floor((buf.byteLength - 12) / minFixed)) return fail();

  const seen = new Set<string>();
  let off = 12;
  let prevNameBuf: Buffer = Buffer.alloc(0);

  for (let i = 0; i < count; i += 1) {
    if (off + minFixed > buf.byteLength) return fail();
    const mode = buf.readUInt32BE(off + 24);
    const flags = buf.readUInt16BE(off + 40 + hashBytes);
    const extended = ver >= 3 && (flags & 0x4000) !== 0;
    let nameOff = off + minFixed + (extended ? 2 : 0);
    if (nameOff >= buf.byteLength) return fail();

    let fullNameBuf: Buffer;
    if (ver === 4) {
      let b = buf[nameOff++]!;
      let strip = b & 0x7f;
      while ((b & 0x80) !== 0) {
        if (nameOff >= buf.byteLength || strip > 0x01000000) return fail();
        b = buf[nameOff++]!;
        strip = ((strip + 1) << 7) | (b & 0x7f);
      }
      if (strip > prevNameBuf.byteLength) return fail();
      const nul = buf.indexOf(0, nameOff);
      if (nul === -1) return fail();
      const suffix = buf.subarray(nameOff, nul);
      fullNameBuf =
        strip === 0 && prevNameBuf.byteLength === 0
          ? suffix
          : Buffer.concat([
              prevNameBuf.subarray(0, prevNameBuf.byteLength - strip),
              suffix,
            ]);
      prevNameBuf = fullNameBuf;
      off = nul + 1;
    } else {
      const nul = buf.indexOf(0, nameOff);
      if (nul === -1) return fail();
      fullNameBuf = buf.subarray(nameOff, nul);
      off += (nul - off + 1 + 7) & ~7;
    }

    if (mode === 0o160000) {
      try {
        seen.add(STRICT_UTF8_DECODER.decode(fullNameBuf));
      } catch {
        return fail();
      }
    }
  }

  let sharedIndexOid: string | undefined;
  const trailerEnd = buf.byteLength - hashBytes;
  while (off + 8 <= trailerEnd) {
    const sig = buf.subarray(off, off + 4).toString("ascii");
    const extSize = buf.readUInt32BE(off + 4);
    off += 8;
    if (off + extSize > trailerEnd) return fail();
    if (sig === "link" && extSize >= hashBytes) {
      const oidHex = buf.subarray(off, off + hashBytes).toString("hex");
      if (!/^0+$/u.test(oidHex)) sharedIndexOid = oidHex;
    }
    off += extSize;
  }

  return {
    ok: true,
    gitlinks: [...seen],
    ...(sharedIndexOid ? { sharedIndexOid } : {}),
  };
}

export interface GitmodulesValidationDeps {
  readonly resolvePointer: (
    baseReal: string,
    rawTarget: string,
    platform: NodeJS.Platform,
  ) => Promise<
    | {
        readonly ok: true;
        readonly resolvedReal: string;
        readonly leafWasSymlink: boolean;
        readonly traversedNonRootSymlink: boolean;
      }
    | { readonly ok: false; readonly kind: string }
  >;
  readonly readGitDirPointer: (
    filePath: string,
    maxBytes: number,
  ) => Promise<string | undefined>;
  readonly validateWorktree: SubmoduleWorktreeValidator;
  readonly validateInlineGitDirInternals: (
    subGitDirReal: string,
  ) => Promise<GitInternalsCheckResult>;
}

async function collectIndexGitlinks(
  gitDirReal: string,
  hashBytes: 20 | 32,
  platform: NodeJS.Platform,
  out: Set<string>,
): Promise<GitInternalsCheckResult> {
  const readOne = async (
    name: string,
  ): Promise<
    | { readonly ok: true; readonly sharedIndexOid?: string }
    | GitInternalsFailure
  > => {
    const chk = await checkContainedOptionalRegularFile(
      gitDirReal,
      [name],
      `git ${name}`,
      platform,
    );
    if (!chk.ok) return chk;
    if (!chk.present) return { ok: true };
    const r = await readConfinedRegularFileAsync(
      chk.fileReal,
      MAX_INDEX_SCAN_BYTES,
    );
    if (!r.ok || r.sizeBytes > MAX_INDEX_SCAN_BYTES) {
      return failInternal(`Refusing to run Git: unable to read git ${name}.`);
    }
    const parsed = parseGitIndexGitlinkPaths(r.bytes, hashBytes);
    if (!parsed.ok) return parsed;
    for (const gl of parsed.gitlinks) out.add(gl);
    return { ok: true, sharedIndexOid: parsed.sharedIndexOid };
  };
  const primary = await readOne("index");
  if (!primary.ok) return primary;
  if (primary.sharedIndexOid) {
    const shared = await readOne(`sharedindex.${primary.sharedIndexOid}`);
    if (!shared.ok) return shared;
  }
  return { ok: true };
}

async function resolveSubmoduleCandidateGitDir(
  relPath: string,
  repoRootReal: string,
  gitDirs: readonly string[],
  platform: NodeJS.Platform,
  deps: GitmodulesValidationDeps,
): Promise<
  | {
      readonly ok: true;
      readonly subRootReal?: string;
      readonly inlineGitDir?: string;
    }
  | GitInternalsFailure
> {
  const reject = (): GitInternalsFailure =>
    failInternal(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
  if (
    isAbsolutePlatformPath(relPath, platform) ||
    relPath.startsWith("~") ||
    isMalformedInternalLiteral(relPath, platform)
  ) {
    return reject();
  }
  const subRes = await deps.resolvePointer(repoRootReal, relPath, platform);
  if (!subRes.ok) {
    return subRes.kind === "not_found" ? { ok: true } : reject();
  }
  if (
    subRes.leafWasSymlink ||
    subRes.traversedNonRootSymlink ||
    !isStrictDescendant(repoRootReal, subRes.resolvedReal, platform) ||
    gitDirs.some((gd) => isPathWithinRoot(gd, subRes.resolvedReal, platform))
  ) {
    return reject();
  }
  const api = pathApiFor(platform);
  const subDotGit = api.join(subRes.resolvedReal, ".git");
  let lst: BigIntStats;
  try {
    lst = await fsp.lstat(subDotGit, { bigint: true });
  } catch (error) {
    return isNotFoundErr(error) ? { ok: true } : reject();
  }
  if (lst.isSymbolicLink()) return reject();

  if (lst.isFile()) {
    if (isUnsafeFileStat(lst)) return reject();
    const rawPtr = await deps.readGitDirPointer(
      subDotGit,
      MAX_INTERNAL_POINTER_BYTES,
    );
    if (!rawPtr || isMalformedInternalLiteral(rawPtr, platform)) {
      return reject();
    }
    const ptrRes = await deps.resolvePointer(
      subRes.resolvedReal,
      rawPtr,
      platform,
    );
    if (!ptrRes.ok || ptrRes.leafWasSymlink || ptrRes.traversedNonRootSymlink) {
      return reject();
    }
    const inValidatedModules = gitDirs.some((gd) =>
      isStrictDescendant(
        api.join(gd, "modules"),
        ptrRes.resolvedReal,
        platform,
      ),
    );
    const inGitDir = gitDirs.some((gd) =>
      isStrictDescendant(gd, ptrRes.resolvedReal, platform),
    );
    const inRepo = isStrictDescendant(
      repoRootReal,
      ptrRes.resolvedReal,
      platform,
    );
    if (!inGitDir && !inRepo) return reject();
    return inValidatedModules
      ? { ok: true }
      : {
          ok: true,
          subRootReal: subRes.resolvedReal,
          inlineGitDir: ptrRes.resolvedReal,
        };
  }
  if (lst.isDirectory()) {
    const subGd = normalizePlatformPath(
      await fsp.realpath(subDotGit).catch(() => ""),
      platform,
    );
    if (!subGd || !isStrictDescendant(repoRootReal, subGd, platform)) {
      return reject();
    }
    return {
      ok: true,
      subRootReal: subRes.resolvedReal,
      inlineGitDir: subGd,
    };
  }
  return reject();
}

async function validateInlineSubmoduleGitDir(
  subGdToCheck: string,
  subRootReal: string,
  repoRootReal: string,
  gitDirs: readonly string[],
  platform: NodeJS.Platform,
  deps: GitmodulesValidationDeps,
): Promise<GitInternalsCheckResult> {
  const api = pathApiFor(platform);
  if (
    await fsp.lstat(api.join(subGdToCheck, "commondir")).then(
      () => true,
      () => false,
    )
  ) {
    return failInternal(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
  }
  const seeds: string[] = [];
  for (const name of ["config", "config.worktree"] as const) {
    const cf = await checkContainedOptionalRegularFile(
      subGdToCheck,
      [name],
      `submodule ${name}`,
      platform,
      UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE,
    );
    if (!cf.ok) return cf;
    if (cf.present) seeds.push(cf.fileReal);
  }
  const subGitDirs = dedupeDirs([...gitDirs, subGdToCheck], platform);
  if (seeds.length > 0) {
    const q = await validateSingleSubmoduleConfigQueue(
      seeds,
      subGdToCheck,
      repoRootReal,
      subGitDirs,
      platform,
      deps.validateWorktree,
    );
    if (!q.ok) return q;
  }
  const nestedMods = await validateSubmoduleConfigTree(
    subGdToCheck,
    subRootReal,
    subGitDirs,
    platform,
    deps.validateWorktree,
  );
  if (!nestedMods.ok) return nestedMods;
  return deps.validateInlineGitDirInternals(subGdToCheck);
}

export async function validateGitmodulesEntries(
  repoRootReal: string,
  gitDirReal: string,
  gitDirs: readonly string[],
  hashBytes: 20 | 32,
  platform: NodeJS.Platform,
  deps: GitmodulesValidationDeps,
): Promise<GitInternalsCheckResult> {
  const candidatePaths = new Set<string>();
  const idxRes = await collectIndexGitlinks(
    gitDirReal,
    hashBytes,
    platform,
    candidatePaths,
  );
  if (!idxRes.ok) return idxRes;

  const checked = await checkContainedOptionalRegularFile(
    repoRootReal,
    [".gitmodules"],
    ".gitmodules",
    platform,
    UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE,
  );
  if (!checked.ok) return checked;
  if (checked.present) {
    const readRes = await readConfinedRegularFileAsync(
      checked.fileReal,
      MAX_CONFIG_FILE_BYTES,
    );
    if (
      !readRes.ok ||
      readRes.sizeBytes > MAX_CONFIG_FILE_BYTES ||
      readRes.bytes.includes(0)
    ) {
      return failInternal(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
    }
    const parsed = parseSubmodulePathsFromGitmodulesText(
      readRes.bytes.toString("utf8"),
    );
    if (!parsed.ok) return parsed;
    for (const p of parsed.paths) candidatePaths.add(p);
  }
  if (candidatePaths.size === 0) return { ok: true };

  const visitedInline = new Set<string>();
  for (const relPath of candidatePaths) {
    const resolved = await resolveSubmoduleCandidateGitDir(
      relPath,
      repoRootReal,
      gitDirs,
      platform,
      deps,
    );
    if (!resolved.ok) return resolved;
    if (!resolved.inlineGitDir || !resolved.subRootReal) continue;

    const key =
      platform === "win32" || platform === "darwin"
        ? resolved.inlineGitDir.toLowerCase()
        : resolved.inlineGitDir;
    if (visitedInline.has(key)) continue;
    if (visitedInline.size >= MAX_INLINE_SUBMODULE_GITDIRS) {
      return failInternal(UNTRUSTED_GIT_CONFIG_REJECTED_MESSAGE);
    }
    visitedInline.add(key);

    const inlineRes = await validateInlineSubmoduleGitDir(
      resolved.inlineGitDir,
      resolved.subRootReal,
      repoRootReal,
      gitDirs,
      platform,
      deps,
    );
    if (!inlineRes.ok) return inlineRes;
  }
  return { ok: true };
}
