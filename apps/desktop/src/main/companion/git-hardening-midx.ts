import {
  constants as fsConstants,
  type BigIntStats,
  type Dirent,
} from "node:fs";
import * as fsp from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";

import {
  isCaseInsensitivePlatform,
  isPathWithinRoot,
  normalizePlatformPath,
} from "../local-models-storage.js";
import { normalizeWorkspacePath } from "../workspace-grants.js";
import { CONTROL_CHAR_RE } from "./git-hardening-config-parse.js";
import {
  isNotFoundCode,
  isUnsafeRegularFileStat,
  type MetadataCheckResult,
} from "./git-hardening-metadata.js";
import { STRICT_UTF8_DECODER } from "./git-hardening-policy.js";
import {
  hasWindowsAdsPath,
  isValidOpenedRegularFileIdentity,
  readConfinedRegularFileAsync,
} from "./workspace-path-guard.js";

const MIDX_HEADER_BYTES = 12;
const MIDX_CHUNK_ENTRY_BYTES = 12;
const MIDX_MAGIC = 0x4d494458; // "MIDX"
const MIDX_CHUNK_PNAM = 0x504e414d; // "PNAM"
const MIDX_SUPPORTED_VERSION = 1;
const MAX_MIDX_PACKS = 4096;
const MAX_MIDX_PNAM_BYTES = 1024 * 1024;
const MAX_MIDX_CHAIN_BYTES = 64 * 1024;
const MAX_MIDX_CHAIN_ENTRIES = 4096;
const MAX_MIDX_DIR_ENTRIES = 4096;

const MIDX_PACK_INDEX_BASENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.idx$/u;
const MIDX_CHAIN_HASH_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

function pathApi(platform: NodeJS.Platform): typeof path.posix {
  return platform === "win32" ? path.win32 : path.posix;
}

function sameCanonPath(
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

function isStrictDescendantPath(
  rootReal: string,
  candidateReal: string,
  platform: NodeJS.Platform,
): boolean {
  return (
    isPathWithinRoot(rootReal, candidateReal, platform) &&
    !sameCanonPath(rootReal, candidateReal, platform)
  );
}

function fail(reason: string): { readonly ok: false; readonly reason: string } {
  return { ok: false, reason };
}

async function readExactAt(
  fh: FileHandle,
  length: number,
  position: number,
): Promise<Buffer | undefined> {
  const buf = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await fh.read(
      buf,
      offset,
      length - offset,
      position + offset,
    );
    if (bytesRead <= 0) return undefined;
    offset += bytesRead;
  }
  return buf;
}

function parseMidxPnamChunk(
  pnamBytes: Buffer,
  packCount: number,
  platform: NodeJS.Platform,
):
  | { readonly ok: true; readonly packNames: readonly string[] }
  | { readonly ok: false; readonly reason: string } {
  if (packCount === 0) {
    return pnamBytes.byteLength === 0
      ? { ok: true, packNames: [] }
      : fail(
          "Refusing to run Git: git multi-pack-index has non-empty PNAM chunk with zero packfiles.",
        );
  }
  if (pnamBytes.byteLength === 0) {
    return fail(
      "Refusing to run Git: git multi-pack-index PNAM chunk is empty.",
    );
  }

  let lastNonZero = pnamBytes.byteLength - 1;
  while (lastNonZero >= 0 && pnamBytes[lastNonZero] === 0) {
    lastNonZero -= 1;
  }
  if (lastNonZero < 0) {
    return fail(
      "Refusing to run Git: git multi-pack-index PNAM chunk contains no packfile names.",
    );
  }

  // Git NUL-terminates the final packfile name and pads PNAM with 0..3 NUL
  // alignment bytes up to a 4-byte boundary.
  const trailingNuls = pnamBytes.byteLength - 1 - lastNonZero;
  if (
    trailingNuls < 1 ||
    trailingNuls > 4 ||
    (trailingNuls > 1 && pnamBytes.byteLength % 4 !== 0)
  ) {
    return fail(
      "Refusing to run Git: git multi-pack-index PNAM chunk has malformed NUL termination or padding.",
    );
  }

  const packNames: string[] = [];
  let start = 0;
  const contentEnd = lastNonZero + 1;
  for (let i = 0; i <= contentEnd; i += 1) {
    if (i < contentEnd && pnamBytes[i] !== 0) continue;
    const slice = pnamBytes.subarray(start, i);
    start = i + 1;
    if (slice.byteLength === 0) {
      return fail(
        "Refusing to run Git: git multi-pack-index PNAM chunk contains an empty packfile name.",
      );
    }
    let name: string;
    try {
      name = STRICT_UTF8_DECODER.decode(slice);
    } catch {
      return fail(
        "Refusing to run Git: git multi-pack-index PNAM chunk contains invalid UTF-8.",
      );
    }
    if (
      CONTROL_CHAR_RE.test(name) ||
      name.includes("\uFFFD") ||
      name.includes("..") ||
      hasWindowsAdsPath(name, platform) ||
      !MIDX_PACK_INDEX_BASENAME_RE.test(name)
    ) {
      return fail(
        "Refusing to run Git: git multi-pack-index PNAM chunk contains an invalid or traversal packfile name.",
      );
    }
    packNames.push(name);
    if (packNames.length > MAX_MIDX_PACKS) {
      return fail(
        "Refusing to run Git: git multi-pack-index PNAM chunk exceeded safe packfile limit.",
      );
    }
  }

  if (packNames.length !== packCount) {
    return fail(
      "Refusing to run Git: git multi-pack-index PNAM packfile count does not match header.",
    );
  }
  return { ok: true, packNames };
}

async function validateSingleMidxFile(
  midxPath: string,
  expectedParentReal: string,
  packDirReal: string,
  label: string,
  platform: NodeJS.Platform,
  optional: boolean,
): Promise<MetadataCheckResult> {
  const api = pathApi(platform);
  const normExpectedParent = normalizePlatformPath(
    expectedParentReal,
    platform,
  );
  const normPackDir = normalizePlatformPath(packDirReal, platform);

  let preStat: BigIntStats;
  try {
    preStat = await fsp.lstat(midxPath, { bigint: true });
  } catch (error) {
    if (optional && isNotFoundCode(error)) return { ok: true };
    return fail(`Refusing to run Git: unable to inspect ${label}.`);
  }
  if (preStat.isSymbolicLink() || isUnsafeRegularFileStat(preStat)) {
    return fail(
      `Refusing to run Git: ${label} must be a regular single-link non-symlink file.`,
    );
  }

  let midxReal: string;
  try {
    midxReal = normalizePlatformPath(await fsp.realpath(midxPath), platform);
  } catch {
    return fail(`Refusing to run Git: unable to resolve ${label}.`);
  }
  if (
    !isStrictDescendantPath(normExpectedParent, midxReal, platform) ||
    !sameCanonPath(api.dirname(midxReal), normExpectedParent, platform)
  ) {
    return fail(
      `Refusing to run Git: ${label} escapes verified pack directory.`,
    );
  }

  const openFlags =
    fsConstants.O_RDONLY |
    (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0) |
    (typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0);

  let fh: FileHandle;
  try {
    fh = await fsp.open(midxPath, openFlags);
  } catch {
    return fail(`Refusing to run Git: unable to open ${label} safely.`);
  }

  let pnamResult:
    | { readonly ok: true; readonly packNames: readonly string[] }
    | { readonly ok: false; readonly reason: string };
  try {
    const openedStat = await fh.stat({ bigint: true });
    if (!isValidOpenedRegularFileIdentity(preStat, openedStat)) {
      return fail(
        `Refusing to run Git: ${label} failed single-link identity verification.`,
      );
    }

    const fileSize = openedStat.size;
    if (
      fileSize < BigInt(MIDX_HEADER_BYTES) ||
      fileSize > BigInt(Number.MAX_SAFE_INTEGER)
    ) {
      return fail(
        `Refusing to run Git: ${label} has an invalid or truncated header.`,
      );
    }

    const header = await readExactAt(fh, MIDX_HEADER_BYTES, 0);
    if (!header) {
      return fail(`Refusing to run Git: unable to read ${label} header.`);
    }

    const magic = header.readUInt32BE(0);
    const version = header[4]!;
    const hashVersion = header[5]!;
    const chunkCount = header[6]!;
    const packCount = header.readUInt32BE(8);

    const hashLen = hashVersion === 1 ? 20 : hashVersion === 2 ? 32 : 0;
    if (
      magic !== MIDX_MAGIC ||
      version !== MIDX_SUPPORTED_VERSION ||
      hashLen === 0 ||
      chunkCount < 1 ||
      packCount > MAX_MIDX_PACKS
    ) {
      return fail(
        `Refusing to run Git: ${label} has an unsupported or malformed header.`,
      );
    }

    const tableBytes = (chunkCount + 1) * MIDX_CHUNK_ENTRY_BYTES;
    const tableEnd = BigInt(MIDX_HEADER_BYTES + tableBytes);
    const checksumStart = fileSize - BigInt(hashLen);
    if (tableEnd > checksumStart) {
      return fail(
        `Refusing to run Git: ${label} chunk lookup table is truncated.`,
      );
    }

    const tableBuf = await readExactAt(fh, tableBytes, MIDX_HEADER_BYTES);
    if (!tableBuf) {
      return fail(
        `Refusing to run Git: unable to read ${label} chunk lookup table.`,
      );
    }

    const seenChunkIds = new Set<number>();
    let prevOffset = tableEnd;
    let pnamStart: bigint | undefined;
    let pnamEnd: bigint | undefined;

    for (let i = 0; i < chunkCount; i += 1) {
      const entryOffset = i * MIDX_CHUNK_ENTRY_BYTES;
      const chunkId = tableBuf.readUInt32BE(entryOffset);
      const chunkStart = tableBuf.readBigUInt64BE(entryOffset + 4);
      const nextStart = tableBuf.readBigUInt64BE(
        entryOffset + MIDX_CHUNK_ENTRY_BYTES + 4,
      );
      if (
        chunkId === 0 ||
        seenChunkIds.has(chunkId) ||
        chunkStart < prevOffset ||
        nextStart < chunkStart ||
        nextStart > checksumStart
      ) {
        return fail(
          `Refusing to run Git: ${label} contains malformed or overlapping chunk offsets.`,
        );
      }
      seenChunkIds.add(chunkId);
      if (chunkId === MIDX_CHUNK_PNAM) {
        pnamStart = chunkStart;
        pnamEnd = nextStart;
      }
      prevOffset = nextStart;
    }

    const sentinelOffset = chunkCount * MIDX_CHUNK_ENTRY_BYTES;
    const sentinelId = tableBuf.readUInt32BE(sentinelOffset);
    const sentinelPos = tableBuf.readBigUInt64BE(sentinelOffset + 4);
    if (sentinelId !== 0 || sentinelPos !== checksumStart) {
      return fail(
        `Refusing to run Git: ${label} chunk table sentinel is invalid.`,
      );
    }

    if (pnamStart === undefined || pnamEnd === undefined) {
      return fail(
        `Refusing to run Git: ${label} is missing required PNAM chunk.`,
      );
    }
    const pnamLenBig = pnamEnd - pnamStart;
    if (pnamLenBig > BigInt(MAX_MIDX_PNAM_BYTES)) {
      return fail(
        `Refusing to run Git: ${label} PNAM chunk exceeds safe size limit.`,
      );
    }

    const pnamLen = Number(pnamLenBig);
    const pnamBytes =
      pnamLen === 0
        ? Buffer.alloc(0)
        : await readExactAt(fh, pnamLen, Number(pnamStart));
    if (!pnamBytes) {
      return fail(`Refusing to run Git: unable to read ${label} PNAM chunk.`);
    }

    pnamResult = parseMidxPnamChunk(pnamBytes, packCount, platform);
  } catch {
    return fail(`Refusing to run Git: failed while validating ${label}.`);
  } finally {
    await fh.close().catch(() => undefined);
  }

  if (!pnamResult.ok) return pnamResult;

  for (const packName of pnamResult.packNames) {
    const idxPath = api.join(normPackDir, packName);
    let idxStat: BigIntStats;
    try {
      idxStat = await fsp.lstat(idxPath, { bigint: true });
    } catch {
      return fail(
        `Refusing to run Git: ${label} references a missing or unreadable pack index.`,
      );
    }
    if (idxStat.isSymbolicLink() || isUnsafeRegularFileStat(idxStat)) {
      return fail(
        `Refusing to run Git: ${label} references a symlink, hardlinked, or non-regular pack index.`,
      );
    }
    let idxReal: string;
    try {
      idxReal = normalizePlatformPath(await fsp.realpath(idxPath), platform);
    } catch {
      return fail(
        `Refusing to run Git: unable to resolve pack index referenced by ${label}.`,
      );
    }
    if (
      !isStrictDescendantPath(normPackDir, idxReal, platform) ||
      !sameCanonPath(api.dirname(idxReal), normPackDir, platform)
    ) {
      return fail(
        `Refusing to run Git: pack index referenced by ${label} escapes objects/pack.`,
      );
    }
  }

  return { ok: true };
}

async function validateMultiPackIndexIncrementalDir(
  normPackDir: string,
  platform: NodeJS.Platform,
): Promise<MetadataCheckResult> {
  const api = pathApi(platform);
  const foldCase = isCaseInsensitivePlatform(platform);
  const midxDirPath = api.join(normPackDir, "multi-pack-index.d");

  let dirStat: BigIntStats;
  try {
    dirStat = await fsp.lstat(midxDirPath, { bigint: true });
  } catch (error) {
    if (isNotFoundCode(error)) return { ok: true };
    return fail(
      "Refusing to run Git: unable to inspect git objects/pack/multi-pack-index.d.",
    );
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return fail(
      "Refusing to run Git: git objects/pack/multi-pack-index.d must be a real non-symlink directory.",
    );
  }

  let midxDirReal: string;
  try {
    midxDirReal = normalizePlatformPath(
      await fsp.realpath(midxDirPath),
      platform,
    );
  } catch {
    return fail(
      "Refusing to run Git: unable to resolve git objects/pack/multi-pack-index.d.",
    );
  }
  if (
    !isStrictDescendantPath(normPackDir, midxDirReal, platform) ||
    !sameCanonPath(api.dirname(midxDirReal), normPackDir, platform)
  ) {
    return fail(
      "Refusing to run Git: git objects/pack/multi-pack-index.d escapes objects/pack.",
    );
  }

  let entries: Dirent[];
  try {
    entries = await fsp.readdir(midxDirReal, { withFileTypes: true });
  } catch {
    return fail(
      "Refusing to run Git: unable to scan git objects/pack/multi-pack-index.d.",
    );
  }
  if (entries.length > MAX_MIDX_DIR_ENTRIES) {
    return fail(
      "Refusing to run Git: git objects/pack/multi-pack-index.d exceeded safe entry limit.",
    );
  }

  const validatedMidxFiles = new Set<string>();
  for (const entry of entries) {
    const childPath = api.join(midxDirReal, entry.name);
    let lst: BigIntStats;
    try {
      lst = await fsp.lstat(childPath, { bigint: true });
    } catch {
      return fail(
        "Refusing to run Git: unable to inspect entry inside git objects/pack/multi-pack-index.d.",
      );
    }
    if (
      lst.isSymbolicLink() ||
      lst.isDirectory() ||
      isUnsafeRegularFileStat(lst)
    ) {
      return fail(
        "Refusing to run Git: git objects/pack/multi-pack-index.d must contain only single-link regular files.",
      );
    }
    const folded = foldCase ? entry.name.toLowerCase() : entry.name;
    if (folded.endsWith(".midx")) {
      const checked = await validateSingleMidxFile(
        childPath,
        midxDirReal,
        normPackDir,
        `git objects/pack/multi-pack-index.d/${entry.name}`,
        platform,
        false,
      );
      if (!checked.ok) return checked;
      validatedMidxFiles.add(folded);
    }
  }

  const chainPath = api.join(midxDirReal, "multi-pack-index-chain");
  let chainStat: BigIntStats;
  try {
    chainStat = await fsp.lstat(chainPath, { bigint: true });
  } catch (error) {
    if (isNotFoundCode(error)) return { ok: true };
    return fail(
      "Refusing to run Git: unable to inspect git multi-pack-index-chain.",
    );
  }
  if (
    chainStat.isSymbolicLink() ||
    isUnsafeRegularFileStat(chainStat) ||
    chainStat.size > BigInt(MAX_MIDX_CHAIN_BYTES)
  ) {
    return fail(
      "Refusing to run Git: git multi-pack-index-chain must be a bounded single-link regular file.",
    );
  }

  const readRes = await readConfinedRegularFileAsync(
    chainPath,
    MAX_MIDX_CHAIN_BYTES,
  );
  if (!readRes.ok || readRes.sizeBytes > MAX_MIDX_CHAIN_BYTES) {
    return fail(
      "Refusing to run Git: unable to read git multi-pack-index-chain.",
    );
  }
  if (
    readRes.bytes.byteLength === 0 ||
    readRes.bytes.includes(0) ||
    readRes.bytes.includes(13)
  ) {
    return fail(
      "Refusing to run Git: git multi-pack-index-chain is empty or contains disallowed control bytes.",
    );
  }

  let text: string;
  try {
    text = STRICT_UTF8_DECODER.decode(readRes.bytes);
  } catch {
    return fail(
      "Refusing to run Git: git multi-pack-index-chain is not valid UTF-8.",
    );
  }

  const body = text.endsWith("\n") ? text.slice(0, -1) : text;
  if (body.length === 0) {
    return fail(
      "Refusing to run Git: git multi-pack-index-chain contains a blank line.",
    );
  }
  const lines = body.split("\n");
  if (lines.length > MAX_MIDX_CHAIN_ENTRIES) {
    return fail(
      "Refusing to run Git: git multi-pack-index-chain exceeded safe entry limit.",
    );
  }

  for (const line of lines) {
    if (
      !MIDX_CHAIN_HASH_RE.test(line) ||
      CONTROL_CHAR_RE.test(line) ||
      hasWindowsAdsPath(line, platform)
    ) {
      return fail(
        "Refusing to run Git: git multi-pack-index-chain contains an invalid or traversal hash entry.",
      );
    }
    const expectedName = `multi-pack-index-${line}.midx`;
    const expectedKey = foldCase ? expectedName.toLowerCase() : expectedName;
    if (!validatedMidxFiles.has(expectedKey)) {
      const checked = await validateSingleMidxFile(
        api.join(midxDirReal, expectedName),
        midxDirReal,
        normPackDir,
        `git objects/pack/multi-pack-index.d/${expectedName}`,
        platform,
        false,
      );
      if (!checked.ok) return checked;
      validatedMidxFiles.add(expectedKey);
    }
  }

  return { ok: true };
}

/**
 * Validates optional `<packDirReal>/multi-pack-index` and
 * `<packDirReal>/multi-pack-index.d/` incremental chains before any Git spawn:
 * enforces non-symlink single-link file identity, validates the binary `MIDX`
 * v1 header/chunk table/`PNAM` packfile names as strict single-segment `.idx`
 * basenames confined inside `packDirReal`, and verifies `multi-pack-index-chain`
 * hex entries resolve strictly to validated `.midx` files inside
 * `multi-pack-index.d/`.
 */
export async function validateMultiPackIndexFiles(
  packDirReal: string,
  platform: NodeJS.Platform = process.platform,
): Promise<MetadataCheckResult> {
  const api = pathApi(platform);
  const normPackDir = normalizePlatformPath(packDirReal, platform);

  const singleRes = await validateSingleMidxFile(
    api.join(normPackDir, "multi-pack-index"),
    normPackDir,
    normPackDir,
    "git objects/pack/multi-pack-index",
    platform,
    true,
  );
  if (!singleRes.ok) return singleRes;

  return validateMultiPackIndexIncrementalDir(normPackDir, platform);
}
