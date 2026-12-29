import { createHash } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import { crc32, createInflateRaw } from "node:zlib";

import { isWindowsReservedName } from "@linger/service-kit";

import { UpdateVerificationError } from "./update-download.js";
import type { UpdatePackage } from "./update-manifest.js";
import {
  assertCanonicalChildPath,
  readOnlyNoFollowFlags,
  realpathNative,
  sha256DigestsEqual,
  type UnpatchedFsPromises,
} from "./updater-staged-bundle.js";

const EOCD_SIG = 0x06054b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const CD_ENTRY_SIG = 0x02014b50;
const LOCAL_HEADER_SIG = 0x04034b50;
const ZIP64_EXTRA_HEADER_ID = 0x0001;

const MAX_STAGED_ZIP_ARCHIVE_BYTES = 2 * 1024 ** 3;
const MAX_ZIP_UNCOMPRESSED_BYTES = 2 * 1024 ** 3;
const MAX_ZIP_ENTRY_BYTES = 512 * 1024 ** 2;
const MAX_ZIP_ENTRIES = 100_000;
const MAX_CENTRAL_DIRECTORY_BYTES = 64 * 1024 * 1024;
const MAX_COMPRESSION_RATIO = 100;
const MIN_RATIO_CHECK_BYTES = 1024 * 1024;
const IO_CHUNK_BYTES = 64 * 1024;

export interface ExpectedZipFileDigest {
  readonly size: number;
  readonly sha256: string;
}

export interface VerifiedZipExpectedTree {
  readonly files: ReadonlyMap<string, ExpectedZipFileDigest>;
  readonly dirs: ReadonlySet<string>;
}

interface EocdSummary {
  readonly entryCount: number;
  readonly cdSize: number;
  readonly cdOffset: number;
}

interface RawCentralDirEntry {
  readonly rawName: string;
  readonly parts: readonly string[];
  readonly isDir: boolean;
  readonly flags: number;
  readonly method: number;
  readonly crc32: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function toSafeUint(value: bigint, message: string): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new UpdateVerificationError(message);
  }
  return Number(value);
}

async function readExactFromHandle(
  handle: FileHandle,
  position: number,
  length: number,
): Promise<Buffer> {
  const buf = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await handle.read(
      buf,
      offset,
      length - offset,
      position + offset,
    );
    if (bytesRead <= 0) {
      throw new UpdateVerificationError(
        "Staged Windows update archive is truncated",
      );
    }
    offset += bytesRead;
  }
  return buf;
}

function validateZipEntryParts(rawName: string): {
  readonly parts: readonly string[];
  readonly isDir: boolean;
} {
  if (
    !rawName ||
    rawName.startsWith("/") ||
    rawName.includes("\\") ||
    rawName.includes(":") ||
    hasControlChar(rawName)
  ) {
    throw new UpdateVerificationError(
      "Staged Windows update archive contains an unsafe entry path",
    );
  }
  const isDir = rawName.endsWith("/");
  const trimmed = isDir ? rawName.slice(0, -1) : rawName;
  if (!trimmed || trimmed.endsWith("/")) {
    throw new UpdateVerificationError(
      "Staged Windows update archive contains an unsafe entry path",
    );
  }
  const parts = trimmed.split("/");
  for (const part of parts) {
    if (
      !part ||
      part === "." ||
      part === ".." ||
      part.includes(":") ||
      /[. ]$/.test(part) ||
      isWindowsReservedName(part)
    ) {
      throw new UpdateVerificationError(
        "Staged Windows update archive contains an unsafe entry path",
      );
    }
  }
  return { parts, isDir };
}

function assertSafeZipUnixMode(
  versionMadeBy: number,
  externalAttr: number,
  isDir: boolean,
): void {
  const fileType = (externalAttr >>> 16) & 0o170000;
  // Unconditionally reject POSIX symlink mode regardless of host OS marker.
  if (fileType === 0o120000) {
    throw new UpdateVerificationError(
      "Staged Windows update archive contains a disallowed symlink entry",
    );
  }
  const hostOs = versionMadeBy >>> 8;
  if (
    (hostOs === 0 || hostOs === 3 || hostOs === 19) &&
    fileType !== 0 &&
    fileType !== (isDir ? 0o040000 : 0o100000)
  ) {
    throw new UpdateVerificationError(
      "Staged Windows update archive contains an unsupported entry type",
    );
  }
}

function parseZip64ExtraField(
  extra: Buffer,
  needUncompressed: boolean,
  needCompressed: boolean,
  needLocalOffset: boolean,
  needDiskStart: boolean,
): {
  readonly uncompressed?: number;
  readonly compressed?: number;
  readonly localOffset?: number;
  readonly diskStart?: number;
} {
  let cursor = 0;
  while (cursor + 4 <= extra.length) {
    const headerId = extra.readUInt16LE(cursor);
    const dataSize = extra.readUInt16LE(cursor + 2);
    const dataStart = cursor + 4;
    const dataEnd = dataStart + dataSize;
    if (dataEnd > extra.length) {
      throw new UpdateVerificationError(
        "Staged Windows update archive has a malformed extra field",
      );
    }
    if (headerId === ZIP64_EXTRA_HEADER_ID) {
      let fieldPos = dataStart;
      let uncompressed: number | undefined;
      let compressed: number | undefined;
      let localOffset: number | undefined;
      let diskStart: number | undefined;
      const readU64 = (): number => {
        if (fieldPos + 8 > dataEnd) {
          throw new UpdateVerificationError(
            "Staged Windows update archive has a truncated ZIP64 extra field",
          );
        }
        const value = extra.readBigUInt64LE(fieldPos);
        fieldPos += 8;
        return toSafeUint(
          value,
          "Staged Windows update archive has an out-of-range ZIP64 field",
        );
      };
      if (needUncompressed) uncompressed = readU64();
      if (needCompressed) compressed = readU64();
      if (needLocalOffset) localOffset = readU64();
      if (needDiskStart) {
        if (fieldPos + 4 > dataEnd) {
          throw new UpdateVerificationError(
            "Staged Windows update archive has a truncated ZIP64 extra field",
          );
        }
        diskStart = extra.readUInt32LE(fieldPos);
      }
      return { uncompressed, compressed, localOffset, diskStart };
    }
    cursor = dataEnd;
  }
  throw new UpdateVerificationError(
    "Staged Windows update archive is missing a required ZIP64 extra field",
  );
}

async function locateZipEocdFromHandle(
  handle: FileHandle,
  fileSize: number,
): Promise<EocdSummary> {
  if (fileSize < 22) {
    throw new UpdateVerificationError(
      "Staged Windows update archive is not a valid ZIP file",
    );
  }
  const tailLen = Math.min(fileSize, 65_557);
  const tailStart = fileSize - tailLen;
  const tail = await readExactFromHandle(handle, tailStart, tailLen);
  const candidates: EocdSummary[] = [];

  for (let rel = tailLen - 22; rel >= 0; rel--) {
    if (tail.readUInt32LE(rel) !== EOCD_SIG) continue;
    const commentLen = tail.readUInt16LE(rel + 20);
    if (rel + 22 + commentLen !== tailLen) continue;

    const eocdOffset = tailStart + rel;
    const disk = tail.readUInt16LE(rel + 4);
    const cdDisk = tail.readUInt16LE(rel + 6);
    const entriesOnDisk = tail.readUInt16LE(rel + 8);
    const count = tail.readUInt16LE(rel + 10);
    const cdSize = tail.readUInt32LE(rel + 12);
    const cdOffset = tail.readUInt32LE(rel + 16);

    let resolved: EocdSummary | undefined;
    if (eocdOffset >= 20) {
      const locatorBuf = await readExactFromHandle(handle, eocdOffset - 20, 20);
      if (locatorBuf.readUInt32LE(0) === ZIP64_LOCATOR_SIG) {
        const zip64Disk = locatorBuf.readUInt32LE(4);
        const zip64OffsetBig = locatorBuf.readBigUInt64LE(8);
        const totalDisks = locatorBuf.readUInt32LE(16);
        if (
          zip64Disk === 0 &&
          totalDisks === 1 &&
          zip64OffsetBig <= BigInt(eocdOffset - 20 - 56)
        ) {
          const zip64Offset = Number(zip64OffsetBig);
          const rec = await readExactFromHandle(handle, zip64Offset, 56);
          if (rec.readUInt32LE(0) === ZIP64_EOCD_SIG) {
            const recSize = rec.readBigUInt64LE(4);
            const recDisk = rec.readUInt32LE(16);
            const recCdDisk = rec.readUInt32LE(20);
            const recEntriesOnDisk = rec.readBigUInt64LE(24);
            const recTotalEntries = rec.readBigUInt64LE(32);
            const recCdSize = rec.readBigUInt64LE(40);
            const recCdOffset = rec.readBigUInt64LE(48);
            const fieldsMatch =
              recSize >= 44n &&
              zip64OffsetBig + 12n + recSize === BigInt(eocdOffset - 20) &&
              recDisk === 0 &&
              recCdDisk === 0 &&
              recEntriesOnDisk === recTotalEntries &&
              recCdOffset + recCdSize === zip64OffsetBig &&
              (disk === 0xffff || disk === 0) &&
              (cdDisk === 0xffff || cdDisk === 0) &&
              (entriesOnDisk === 0xffff ||
                BigInt(entriesOnDisk) === recEntriesOnDisk) &&
              (count === 0xffff || BigInt(count) === recTotalEntries) &&
              (cdSize === 0xffffffff || BigInt(cdSize) === recCdSize) &&
              (cdOffset === 0xffffffff || BigInt(cdOffset) === recCdOffset);
            if (fieldsMatch) {
              resolved = {
                entryCount: toSafeUint(
                  recTotalEntries,
                  "Staged Windows update archive exceeds entry limits",
                ),
                cdSize: toSafeUint(
                  recCdSize,
                  "Staged Windows update archive central directory is too large",
                ),
                cdOffset: toSafeUint(
                  recCdOffset,
                  "Staged Windows update archive central directory offset is invalid",
                ),
              };
            }
          }
        }
      }
    }

    if (!resolved) {
      if (
        disk === 0xffff ||
        cdDisk === 0xffff ||
        entriesOnDisk === 0xffff ||
        count === 0xffff ||
        cdSize === 0xffffffff ||
        cdOffset === 0xffffffff
      ) {
        continue;
      }
      if (disk !== 0 || cdDisk !== 0 || entriesOnDisk !== count) continue;
      if (cdOffset + cdSize !== eocdOffset) continue;
      resolved = { entryCount: count, cdSize, cdOffset };
    }

    if (resolved.entryCount === 0) {
      if (resolved.cdSize !== 0) continue;
    } else {
      if (resolved.cdSize < 46) continue;
      const firstSig = (
        await readExactFromHandle(handle, resolved.cdOffset, 4)
      ).readUInt32LE(0);
      if (firstSig !== CD_ENTRY_SIG) continue;
    }
    candidates.push(resolved);
  }

  if (candidates.length !== 1) {
    throw new UpdateVerificationError(
      "Staged Windows update archive has a missing or ambiguous ZIP directory",
    );
  }
  const summary = candidates[0]!;
  if (
    summary.entryCount > MAX_ZIP_ENTRIES ||
    summary.cdSize > MAX_CENTRAL_DIRECTORY_BYTES
  ) {
    throw new UpdateVerificationError(
      "Staged Windows update archive exceeds entry limits",
    );
  }
  return summary;
}

function detectSingleWrapperStrip(
  entries: readonly RawCentralDirEntry[],
): 0 | 1 {
  if (entries.length === 0) return 0;
  let sharedTop: string | undefined;
  let sharedTopLower: string | undefined;
  let hasNested = false;
  for (const entry of entries) {
    const top = entry.parts[0]!;
    const topLower = top.toLowerCase();
    if (sharedTop === undefined) {
      sharedTop = top;
      sharedTopLower = topLower;
    } else if (topLower !== sharedTopLower) {
      return 0;
    } else if (top !== sharedTop) {
      throw new UpdateVerificationError(
        "Staged Windows update archive has ambiguous top-level directory casing",
      );
    }
    if (entry.parts.length === 1 && !entry.isDir) {
      return 0;
    }
    if (entry.parts.length >= 2) {
      hasNested = true;
    }
  }
  return hasNested ? 1 : 0;
}

async function hashZipEntryFromHandle(
  handle: FileHandle,
  entry: RawCentralDirEntry,
  cdOffset: number,
  maxRemainingTotalBytes: number,
): Promise<ExpectedZipFileDigest> {
  if (entry.localHeaderOffset + 30 > cdOffset) {
    throw new UpdateVerificationError(
      "Staged Windows update archive local header is out of bounds",
    );
  }
  const lfh = await readExactFromHandle(handle, entry.localHeaderOffset, 30);
  if (lfh.readUInt32LE(0) !== LOCAL_HEADER_SIG) {
    throw new UpdateVerificationError(
      "Staged Windows update archive local header signature is invalid",
    );
  }
  const localFlags = lfh.readUInt16LE(6);
  const localMethod = lfh.readUInt16LE(8);
  const localCrc32 = lfh.readUInt32LE(14);
  const localCompressed32 = lfh.readUInt32LE(18);
  const localUncompressed32 = lfh.readUInt32LE(22);
  const localNameLen = lfh.readUInt16LE(26);
  const localExtraLen = lfh.readUInt16LE(28);
  if (
    (localFlags & 0x2041) !== 0 ||
    localMethod !== entry.method ||
    entry.localHeaderOffset + 30 + localNameLen + localExtraLen > cdOffset
  ) {
    throw new UpdateVerificationError(
      "Staged Windows update archive local header is inconsistent",
    );
  }
  const localMeta = await readExactFromHandle(
    handle,
    entry.localHeaderOffset + 30,
    localNameLen + localExtraLen,
  );
  const localName = localMeta.subarray(0, localNameLen).toString("utf8");
  if (localName !== entry.rawName) {
    throw new UpdateVerificationError(
      "Staged Windows update archive local header name mismatch",
    );
  }
  if ((localFlags & 0x0008) === 0) {
    let localCompressed = localCompressed32;
    let localUncompressed = localUncompressed32;
    if (
      localCompressed32 === 0xffffffff ||
      localUncompressed32 === 0xffffffff
    ) {
      const localExtra = localMeta.subarray(localNameLen);
      const z64 = parseZip64ExtraField(localExtra, true, true, false, false);
      localUncompressed = z64.uncompressed!;
      localCompressed = z64.compressed!;
    }
    if (
      localCrc32 !== entry.crc32 ||
      localCompressed !== entry.compressedSize ||
      localUncompressed !== entry.uncompressedSize
    ) {
      throw new UpdateVerificationError(
        "Staged Windows update archive local header metadata mismatch",
      );
    }
  }

  const dataStart = entry.localHeaderOffset + 30 + localNameLen + localExtraLen;
  if (dataStart + entry.compressedSize > cdOffset) {
    throw new UpdateVerificationError(
      "Staged Windows update archive entry payload is out of bounds",
    );
  }
  if (
    entry.uncompressedSize > MAX_ZIP_ENTRY_BYTES ||
    entry.uncompressedSize > maxRemainingTotalBytes
  ) {
    throw new UpdateVerificationError(
      "Staged Windows update archive exceeds extraction size limit",
    );
  }

  if (entry.method === 0) {
    if (entry.compressedSize !== entry.uncompressedSize) {
      throw new UpdateVerificationError(
        "Staged Windows update archive stored entry size is inconsistent",
      );
    }
    const hash = createHash("sha256");
    let crc = 0;
    let remaining = entry.compressedSize;
    let pos = dataStart;
    const chunkBuf = Buffer.allocUnsafe(
      Math.min(IO_CHUNK_BYTES, Math.max(1, remaining)),
    );
    while (remaining > 0) {
      const want = Math.min(chunkBuf.length, remaining);
      const { bytesRead } = await handle.read(chunkBuf, 0, want, pos);
      if (bytesRead <= 0) {
        throw new UpdateVerificationError(
          "Staged Windows update archive is truncated",
        );
      }
      const slice = chunkBuf.subarray(0, bytesRead);
      hash.update(slice);
      crc = crc32(slice, crc) >>> 0;
      pos += bytesRead;
      remaining -= bytesRead;
    }
    if (crc !== entry.crc32) {
      throw new UpdateVerificationError(
        "Staged Windows update archive entry CRC32 verification failed",
      );
    }
    return { size: entry.uncompressedSize, sha256: hash.digest("hex") };
  }

  if (
    entry.uncompressedSize > MIN_RATIO_CHECK_BYTES &&
    (entry.compressedSize === 0 ||
      entry.uncompressedSize / entry.compressedSize > MAX_COMPRESSION_RATIO)
  ) {
    throw new UpdateVerificationError(
      "Staged Windows update archive exceeds compression ratio limit",
    );
  }

  const inflater = createInflateRaw();
  const hash = createHash("sha256");
  let actualBytes = 0;
  let crc = 0;
  const maxAllowed = Math.min(
    entry.uncompressedSize,
    MAX_ZIP_ENTRY_BYTES,
    maxRemainingTotalBytes,
  );
  const finished = new Promise<void>((resolve, reject) => {
    inflater.on("data", (chunk: Buffer) => {
      actualBytes += chunk.length;
      if (actualBytes > maxAllowed) {
        inflater.destroy(
          new UpdateVerificationError(
            "Staged Windows update archive entry exceeds declared size",
          ),
        );
        return;
      }
      hash.update(chunk);
      crc = crc32(chunk, crc) >>> 0;
    });
    inflater.once("end", resolve);
    inflater.once("error", (error) => {
      reject(
        error instanceof UpdateVerificationError
          ? error
          : new UpdateVerificationError(
              "Staged Windows update archive contains corrupt deflated data",
            ),
      );
    });
  });
  finished.catch(() => undefined);

  let remaining = entry.compressedSize;
  let pos = dataStart;
  while (remaining > 0 && !inflater.destroyed) {
    const want = Math.min(IO_CHUNK_BYTES, remaining);
    const slice = Buffer.allocUnsafe(want);
    const { bytesRead } = await handle.read(slice, 0, want, pos);
    if (bytesRead <= 0) {
      inflater.destroy(
        new UpdateVerificationError(
          "Staged Windows update archive is truncated",
        ),
      );
      break;
    }
    const payload = bytesRead === want ? slice : slice.subarray(0, bytesRead);
    pos += bytesRead;
    remaining -= bytesRead;
    if (!inflater.write(payload) && !inflater.destroyed) {
      await new Promise<void>((resolve) => {
        const settle = () => {
          inflater.off("drain", settle);
          inflater.off("close", settle);
          inflater.off("error", settle);
          resolve();
        };
        inflater.once("drain", settle);
        inflater.once("close", settle);
        inflater.once("error", settle);
      });
    }
  }
  if (!inflater.destroyed) {
    inflater.end();
  }
  await finished;

  if (actualBytes !== entry.uncompressedSize) {
    throw new UpdateVerificationError(
      "Staged Windows update archive entry size mismatch",
    );
  }
  if (crc !== entry.crc32) {
    throw new UpdateVerificationError(
      "Staged Windows update archive entry CRC32 verification failed",
    );
  }
  return { size: actualBytes, sha256: hash.digest("hex") };
}

/**
 * Pins `archivePath` on one open file descriptor, verifies its full size and
 * SHA-256 against the Ed25519-verified `expectedPkg`, and computes exact
 * expected file digests and directories directly from that same open `fd` with
 * zero re-open TOCTOU.
 */
export async function readVerifiedZipExpectedTree(
  archivePath: string,
  expectedPkg: UpdatePackage,
  fsOps: UnpatchedFsPromises,
): Promise<VerifiedZipExpectedTree> {
  if (
    !Number.isSafeInteger(expectedPkg.size) ||
    expectedPkg.size <= 0 ||
    expectedPkg.size > MAX_STAGED_ZIP_ARCHIVE_BYTES
  ) {
    throw new UpdateVerificationError(
      "Staged Windows update archive size exceeds allowed bounds",
    );
  }
  const resolvedArchive = path.resolve(archivePath);
  const preStat = await fsOps.lstat(resolvedArchive).catch(() => undefined);
  if (!preStat || preStat.isSymbolicLink() || !preStat.isFile()) {
    throw new UpdateVerificationError(
      "Staged Windows update archive is missing or invalid",
    );
  }
  if (preStat.nlink !== 1) {
    throw new UpdateVerificationError(
      "Staged Windows update archive must not be hard-linked",
    );
  }
  if (preStat.size !== expectedPkg.size) {
    throw new UpdateVerificationError(
      "Staged Windows update archive does not match signed manifest size",
    );
  }
  if (process.platform === "win32") {
    try {
      const parentReal = await realpathNative(
        path.dirname(resolvedArchive),
        fsOps,
      );
      await assertCanonicalChildPath(
        resolvedArchive,
        parentReal,
        fsOps,
        "Staged Windows update archive is missing or invalid",
        "win32",
      );
    } catch {
      throw new UpdateVerificationError(
        "Staged Windows update archive is missing or invalid",
      );
    }
  }

  const handle = await fsOps.open(resolvedArchive, readOnlyNoFollowFlags());
  try {
    const fdStat = await handle.stat();
    if (
      !fdStat.isFile() ||
      fdStat.nlink !== 1 ||
      fdStat.dev !== preStat.dev ||
      fdStat.ino !== preStat.ino ||
      fdStat.size !== expectedPkg.size
    ) {
      throw new UpdateVerificationError(
        "Staged Windows update archive changed during verification",
      );
    }

    // Step A: Stream-hash the exact pinned fd and bind to Ed25519 manifest SHA-256.
    const archiveHash = createHash("sha256");
    let hashedBytes = 0;
    const hashBuf = Buffer.allocUnsafe(IO_CHUNK_BYTES);
    while (hashedBytes < expectedPkg.size) {
      const want = Math.min(hashBuf.length, expectedPkg.size - hashedBytes);
      const { bytesRead } = await handle.read(hashBuf, 0, want, hashedBytes);
      if (bytesRead <= 0) break;
      archiveHash.update(hashBuf.subarray(0, bytesRead));
      hashedBytes += bytesRead;
    }
    const extraProbe = Buffer.allocUnsafe(1);
    const { bytesRead: trailingRead } = await handle.read(
      extraProbe,
      0,
      1,
      hashedBytes,
    );
    if (
      hashedBytes !== expectedPkg.size ||
      trailingRead !== 0 ||
      !sha256DigestsEqual(archiveHash.digest("hex"), expectedPkg.sha256)
    ) {
      throw new UpdateVerificationError(
        "Staged Windows update archive does not match signed manifest checksum",
      );
    }

    // Step B: Parse Central Directory and compute expected file digests from the SAME fd.
    const eocd = await locateZipEocdFromHandle(handle, expectedPkg.size);
    const cd =
      eocd.cdSize > 0
        ? await readExactFromHandle(handle, eocd.cdOffset, eocd.cdSize)
        : Buffer.alloc(0);

    const rawEntries: RawCentralDirEntry[] = [];
    let offset = 0;
    for (let i = 0; i < eocd.entryCount; i++) {
      if (offset + 46 > cd.length || cd.readUInt32LE(offset) !== CD_ENTRY_SIG) {
        throw new UpdateVerificationError(
          "Staged Windows update archive central directory is corrupt",
        );
      }
      const versionMadeBy = cd.readUInt16LE(offset + 4);
      const flags = cd.readUInt16LE(offset + 8);
      const method = cd.readUInt16LE(offset + 10);
      const entryCrc = cd.readUInt32LE(offset + 16);
      const compressed32 = cd.readUInt32LE(offset + 20);
      const uncompressed32 = cd.readUInt32LE(offset + 24);
      const nameLen = cd.readUInt16LE(offset + 28);
      const extraLen = cd.readUInt16LE(offset + 30);
      const commentLen = cd.readUInt16LE(offset + 32);
      const diskStart32 = cd.readUInt16LE(offset + 34);
      const externalAttr = cd.readUInt32LE(offset + 38);
      const localOffset32 = cd.readUInt32LE(offset + 42);
      const nextOffset = offset + 46 + nameLen + extraLen + commentLen;
      if (nextOffset > cd.length) {
        throw new UpdateVerificationError(
          "Staged Windows update archive central directory entry is truncated",
        );
      }

      const rawName = cd
        .subarray(offset + 46, offset + 46 + nameLen)
        .toString("utf8");
      const extra = cd.subarray(
        offset + 46 + nameLen,
        offset + 46 + nameLen + extraLen,
      );
      offset = nextOffset;

      if ((flags & 0x2041) !== 0) {
        throw new UpdateVerificationError(
          "Staged Windows update archive contains an encrypted entry",
        );
      }
      if (method !== 0 && method !== 8) {
        throw new UpdateVerificationError(
          "Staged Windows update archive uses an unsupported compression method",
        );
      }

      let uncompressedSize = uncompressed32;
      let compressedSize = compressed32;
      let localHeaderOffset = localOffset32;
      let diskStart = diskStart32;
      if (
        uncompressed32 === 0xffffffff ||
        compressed32 === 0xffffffff ||
        localOffset32 === 0xffffffff ||
        diskStart32 === 0xffff
      ) {
        const z64 = parseZip64ExtraField(
          extra,
          uncompressed32 === 0xffffffff,
          compressed32 === 0xffffffff,
          localOffset32 === 0xffffffff,
          diskStart32 === 0xffff,
        );
        if (z64.uncompressed !== undefined) uncompressedSize = z64.uncompressed;
        if (z64.compressed !== undefined) compressedSize = z64.compressed;
        if (z64.localOffset !== undefined) localHeaderOffset = z64.localOffset;
        if (z64.diskStart !== undefined) diskStart = z64.diskStart;
      }
      if (diskStart !== 0) {
        throw new UpdateVerificationError(
          "Staged Windows update archive spans multiple disks",
        );
      }

      const { parts, isDir } = validateZipEntryParts(rawName);
      assertSafeZipUnixMode(versionMadeBy, externalAttr, isDir);
      rawEntries.push({
        rawName,
        parts,
        isDir,
        flags,
        method,
        crc32: entryCrc,
        compressedSize,
        uncompressedSize,
        localHeaderOffset,
      });
    }
    if (offset !== cd.length) {
      throw new UpdateVerificationError(
        "Staged Windows update archive central directory has trailing bytes",
      );
    }

    const strip = detectSingleWrapperStrip(rawEntries);
    const files = new Map<string, ExpectedZipFileDigest>();
    const dirs = new Set<string>();
    const seenFileFolded = new Set<string>();
    const seenDirFolded = new Set<string>();
    let totalUncompressed = 0;

    for (const entry of rawEntries) {
      const kept = strip === 1 ? entry.parts.slice(1) : entry.parts;
      if (kept.length === 0) continue;
      const relPosix = kept.join("/");
      const relFolded = relPosix.toLowerCase();

      let ancestor = "";
      for (let i = 0; i < kept.length - 1; i++) {
        ancestor = ancestor ? `${ancestor}/${kept[i]!}` : kept[i]!;
        const ancestorFolded = ancestor.toLowerCase();
        if (seenFileFolded.has(ancestorFolded)) {
          throw new UpdateVerificationError(
            "Staged Windows update archive has conflicting file and directory paths",
          );
        }
        dirs.add(ancestor);
        seenDirFolded.add(ancestorFolded);
      }

      if (entry.isDir) {
        if (seenFileFolded.has(relFolded)) {
          throw new UpdateVerificationError(
            "Staged Windows update archive has conflicting file and directory paths",
          );
        }
        dirs.add(relPosix);
        seenDirFolded.add(relFolded);
        continue;
      }

      if (seenFileFolded.has(relFolded) || seenDirFolded.has(relFolded)) {
        throw new UpdateVerificationError(
          "Staged Windows update archive contains duplicate or conflicting entries",
        );
      }
      seenFileFolded.add(relFolded);

      const digest = await hashZipEntryFromHandle(
        handle,
        entry,
        eocd.cdOffset,
        MAX_ZIP_UNCOMPRESSED_BYTES - totalUncompressed,
      );
      totalUncompressed += digest.size;
      files.set(relPosix, digest);
    }

    if (files.size === 0) {
      throw new UpdateVerificationError(
        "Staged Windows update archive contains no files",
      );
    }

    const postStat = await fsOps.lstat(resolvedArchive).catch(() => undefined);
    if (
      !postStat ||
      postStat.isSymbolicLink() ||
      !postStat.isFile() ||
      postStat.nlink !== 1 ||
      postStat.dev !== fdStat.dev ||
      postStat.ino !== fdStat.ino ||
      postStat.size !== expectedPkg.size
    ) {
      throw new UpdateVerificationError(
        "Staged Windows update archive changed during verification",
      );
    }
    return { files, dirs };
  } finally {
    await handle.close();
  }
}
