import { constants as fsConstants, type BigIntStats } from "node:fs";
import * as fsp from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";

import {
  isCaseInsensitivePlatform,
  isPathWithinRoot,
  isWindowsDeviceNamespacePath,
  normalizePlatformPath,
} from "../local-models-storage.js";
import { normalizeWorkspacePath } from "../workspace-grants.js";
import {
  parseAndValidateRepoLocalConfigText,
  parseAndValidateSubmoduleConfigText,
  parseCoreWorktreeValuesFromConfigText,
  parseRepoLocalIncludesFromConfigText,
  parseSubmodulePathsFromGitmodulesText,
  validateRepoLocalExtensionsFromConfigText,
} from "./git-hardening-config-lexer.js";
import {
  CONFIG_AFFECTING_ENV_KEYS,
  STRICT_UTF8_DECODER,
  decodeProbeEntries,
  isAbsWorktreeAnchored,
} from "./git-hardening-policy.js";
import {
  hasWindowsAdsPath,
  isHardlinkedRegularFile,
  isValidPreOpenRegularFileIdentity,
  readConfinedRegularFileAsync,
} from "./workspace-path-guard.js";

export {
  decodeProbeEntries,
  isAbsWorktreeAnchored,
  parseAndValidateRepoLocalConfigText,
  parseAndValidateSubmoduleConfigText,
  parseCoreWorktreeValuesFromConfigText,
  parseRepoLocalIncludesFromConfigText,
  parseSubmodulePathsFromGitmodulesText,
  validateRepoLocalExtensionsFromConfigText,
};

// eslint-disable-next-line no-control-regex
export const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/u;
export const MAX_INTERNAL_POINTER_BYTES = 4096;
const MAX_ALTERNATES_FILE_BYTES = 64 * 1024;
const MAX_MODULE_INFO_PACKS_BYTES = 256 * 1024;
const MAX_MODULE_INFO_PACKS_LINES = 4096;
const MODULE_INFO_PACK_LINE_RE =
  /^P pack-(?:[0-9a-f]{40}|[0-9a-f]{64})\.pack$/u;

export interface GitInternalsFailure {
  readonly ok: false;
  readonly reason: string;
}

export type GitInternalsCheckResult =
  | { readonly ok: true }
  | GitInternalsFailure;

export function isNotFoundErr(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

export function isUnsafeFileStat(lst: BigIntStats): boolean {
  return (
    lst.isFIFO() ||
    lst.isSocket() ||
    lst.isBlockDevice() ||
    lst.isCharacterDevice() ||
    !lst.isFile() ||
    isHardlinkedRegularFile(lst) ||
    !isValidPreOpenRegularFileIdentity(lst)
  );
}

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

export async function isContainedRealDirectory(
  baseReal: string,
  relSegments: readonly string[],
  platform: NodeJS.Platform,
): Promise<boolean> {
  const pathApi = pathApiFor(platform);
  const normBase = normalizePlatformPath(baseReal, platform);
  let cur = normBase;
  for (const seg of relSegments) {
    cur = pathApi.join(cur, seg);
    let lst: BigIntStats;
    try {
      lst = await fsp.lstat(cur, { bigint: true });
    } catch {
      return false;
    }
    if (lst.isSymbolicLink() || !lst.isDirectory()) return false;
  }
  try {
    const resolved = normalizePlatformPath(await fsp.realpath(cur), platform);
    return isStrictDescendant(normBase, resolved, platform);
  } catch {
    return false;
  }
}

export async function checkContainedOptionalDirectory(
  baseReal: string,
  relSegments: readonly string[],
  label: string,
  platform: NodeJS.Platform = process.platform,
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
      if (isNotFoundErr(error)) return { ok: true, present: false };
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
    if (isNotFoundErr(error)) return { ok: true, present: false };
    return failInternal(`Refusing to run Git: unable to resolve ${label}.`);
  }
  if (!isStrictDescendant(normBase, dirReal, platform)) {
    return failInternal(
      `Refusing to run Git: ${label} escapes the verified git directory.`,
    );
  }
  return { ok: true, present: true, dirReal };
}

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
      if (isNotFoundErr(error)) return { ok: true, present: false };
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
    if (isNotFoundErr(error)) return { ok: true, present: false };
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
  if (isUnsafeFileStat(lst)) {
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

export async function validateRefsHeadsEntry(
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
    if (isNotFoundErr(error)) return { ok: true };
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

export async function readOptionalAlternatesText(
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

export async function isFormatValidatedHardlinkedModuleInfoFile(
  filePath: string,
  preStat: BigIntStats,
  kind: "packs" | "commit-graph",
): Promise<boolean> {
  const flags =
    fsConstants.O_RDONLY |
    (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0) |
    (typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0);
  let fh: FileHandle;
  try {
    fh = await fsp.open(filePath, flags);
  } catch {
    return false;
  }
  try {
    const st = await fh.stat({ bigint: true });
    if (
      !st.isFile() ||
      st.isFIFO() ||
      st.isSocket() ||
      st.isBlockDevice() ||
      st.isCharacterDevice() ||
      st.nlink < 1n ||
      st.dev !== preStat.dev ||
      BigInt.asUintN(64, st.ino) !== BigInt.asUintN(64, preStat.ino)
    ) {
      return false;
    }
    if (kind === "commit-graph") {
      if (st.size < 8n) return false;
      const hdr = Buffer.alloc(8);
      const { bytesRead } = await fh.read(hdr, 0, 8, 0);
      return (
        bytesRead === 8 &&
        hdr[0] === 0x43 &&
        hdr[1] === 0x47 &&
        hdr[2] === 0x50 &&
        hdr[3] === 0x48 &&
        hdr[4] === 1 &&
        (hdr[5] === 1 || hdr[5] === 2) &&
        hdr[6]! >= 1
      );
    }
    if (st.size > BigInt(MAX_MODULE_INFO_PACKS_BYTES)) return false;
    const cap = Math.min(Number(st.size) + 1, MAX_MODULE_INFO_PACKS_BYTES + 1);
    const buf = Buffer.alloc(cap);
    let total = 0;
    while (total < buf.byteLength) {
      const { bytesRead } = await fh.read(
        buf,
        total,
        buf.byteLength - total,
        total,
      );
      if (bytesRead <= 0) break;
      total += bytesRead;
    }
    if (total > MAX_MODULE_INFO_PACKS_BYTES) return false;
    const content = buf.subarray(0, total);
    if (content.includes(0) || content.includes(13)) return false;
    const lines = STRICT_UTF8_DECODER.decode(content).split("\n");
    return (
      lines.length <= MAX_MODULE_INFO_PACKS_LINES &&
      lines.every((l) => l.length === 0 || MODULE_INFO_PACK_LINE_RE.test(l))
    );
  } catch {
    return false;
  } finally {
    await fh.close().catch(() => undefined);
  }
}
