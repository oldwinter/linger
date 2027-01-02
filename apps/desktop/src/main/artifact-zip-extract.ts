import fsp from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";

import { sanitizeFolderSegment } from "./artifact-fs.js";
import {
  codeOfErrno,
  ensureAndPinConfinedDirectory,
  ensureChildDirectory,
  EXCL_CREATE_FLAGS,
  isSafeSingleBasename,
  isSingleLinkRegularFile,
  linuxFdMatches,
  matchesEntryIdentity,
  openRegularFileInPinnedDir,
  pinExistingConfinedDirectory,
  readEntryIdentity,
  safeRegularFileSize,
  type PinnedConfinedDirectory,
} from "./confined-dirfd-fs.js";
import { normalizePlatformPath } from "./local-models-storage.js";

const inflateRawAsync = promisify(zlib.inflateRaw);

export const MAX_ZIP_ARCHIVE_FILES = 64;
export const MAX_ZIP_SINGLE_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_ZIP_TOTAL_BYTES = 512 * 1024 * 1024;
export const MAX_ZIP_ARCHIVE_OVERHEAD_BYTES = 16 * 1024 * 1024;
const MAX_CENTRAL_DIR_BYTES = 4 * 1024 * 1024;
const MAX_PATH_DEPTH = 32;

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;
const UNIX_TYPE_MASK = 0o170000;
const UNIX_SYMLINK = 0o120000;
const UNIX_DIR = 0o040000;

interface ParsedZipEntry {
  readonly name: string;
  readonly method: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
  readonly isDirectory: boolean;
}

export interface ZipExtractionLimits {
  readonly maxFiles?: number;
  readonly maxFileBytes?: number;
  readonly maxTotalBytes?: number;
  readonly pinnedZipDir?: PinnedConfinedDirectory;
  readonly pinnedParentDir?: PinnedConfinedDirectory;
  readonly pinnedDestDir?: PinnedConfinedDirectory;
  readonly rootDir?: string;
  readonly platform?: NodeJS.Platform;
}

interface ZipByteSource {
  readonly size: number;
  read(offset: number, length: number): Promise<Uint8Array>;
}

export interface ZipExtractionResult {
  readonly fileCount: number;
  readonly containsInfoPlist: boolean;
}

/** Validates and normalizes a ZIP member path, blocking traversal and escapes. */
export function normalizeSafeZipMemberPath(rawName: string): string | null {
  if (!rawName || rawName.includes("\0") || /^[/\\]/.test(rawName)) return null;
  const slashNorm = rawName.replaceAll("\\", "/").replace(/\/+$/, "");
  if (!slashNorm) return null;
  const segments = slashNorm.split("/");
  if (segments.length > MAX_PATH_DEPTH) return null;
  const safeSegments: string[] = [];
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || /^[A-Za-z]:/.test(seg)) {
      return null;
    }
    const safe = sanitizeFolderSegment(seg);
    if (!safe) return null;
    safeSegments.push(safe);
  }
  return safeSegments.join("/");
}

/** Extracts a ZIP archive into `destDir` via pinned dirfds without following symlinks. */
export async function extractSafeZipArchive(
  zipBytes: Uint8Array,
  destDir: string,
  limits: ZipExtractionLimits = {},
): Promise<ZipExtractionResult> {
  const source: ZipByteSource = {
    size: zipBytes.byteLength,
    read: async (offset, length) => {
      if (offset < 0 || length < 0 || offset + length > zipBytes.byteLength) {
        throw new Error("INVALID_ZIP");
      }
      return zipBytes.subarray(offset, offset + length);
    },
  };
  return extractSafeZipFromSource(source, destDir, limits);
}

/** Streams extraction straight from a confined `.zip` file handle using bounded positioned reads. */
export async function extractSafeZipArchiveFromFile(
  zipFilePath: string,
  destDir: string,
  limits: ZipExtractionLimits = {},
): Promise<ZipExtractionResult> {
  const leafName = path.basename(zipFilePath);
  if (!isSafeSingleBasename(leafName)) throw new Error("INVALID_ZIP");
  const ownedZipDir = !limits.pinnedZipDir;
  const zipDir =
    limits.pinnedZipDir ??
    (await pinExistingConfinedDirectory(
      path.dirname(path.resolve(zipFilePath)),
    ));
  if (!zipDir) throw new Error("INVALID_ZIP");
  try {
    const opened = await openRegularFileInPinnedDir(zipDir, leafName);
    if (!opened.ok) throw new Error("INVALID_ZIP");
    const { handle, stat } = opened;
    const zipSize = safeRegularFileSize(stat);
    try {
      const source: ZipByteSource = {
        size: zipSize,
        read: async (offset, length) => {
          if (offset < 0 || length < 0 || offset + length > zipSize) {
            throw new Error("INVALID_ZIP");
          }
          const buf = Buffer.allocUnsafe(length);
          let filled = 0;
          while (filled < length) {
            const { bytesRead } = await handle.read(
              buf,
              filled,
              length - filled,
              offset + filled,
            );
            if (bytesRead === 0) throw new Error("INVALID_ZIP");
            filled += bytesRead;
          }
          return buf;
        },
      };
      return await extractSafeZipFromSource(source, destDir, limits);
    } finally {
      await handle.close().catch(() => undefined);
    }
  } finally {
    if (ownedZipDir) await zipDir.close();
  }
}

async function resolveExtractionDestPin(
  destDir: string,
  limits: ZipExtractionLimits,
): Promise<{ readonly dir: PinnedConfinedDirectory; readonly owned: boolean }> {
  if (limits.pinnedDestDir) {
    if (!(await limits.pinnedDestDir.verifyStillConfined())) {
      throw new Error("UNSAFE_ARCHIVE_PATH");
    }
    return { dir: limits.pinnedDestDir, owned: false };
  }
  const platform = limits.platform ?? process.platform;
  const pinned = limits.pinnedParentDir
    ? isSafeSingleBasename(destDir)
      ? await ensureChildDirectory(limits.pinnedParentDir, destDir, {
          mode: 0o700,
          exclusive: true,
          platform,
        })
      : null
    : await ensureAndPinConfinedDirectory(destDir, {
        rootDir: limits.rootDir,
        mode: 0o700,
        platform,
      });
  if (!pinned) throw new Error("UNSAFE_ARCHIVE_PATH");
  return { dir: pinned, owned: true };
}

async function verifyHandleConfined(
  rootDir: PinnedConfinedDirectory,
  leafDir: PinnedConfinedDirectory,
  fd: number,
  expectedFile: string,
): Promise<boolean> {
  return (
    (await rootDir.verifyStillConfined()) &&
    (await leafDir.verifyStillConfined()) &&
    (process.platform !== "linux" ||
      (await linuxFdMatches(fd, expectedFile, leafDir.baseReal)))
  );
}

function mapZipWriteError(err: unknown): Error {
  if (err instanceof Error && err.message === "UNSAFE_ARCHIVE_PATH") return err;
  const code = codeOfErrno(err);
  return code === "EEXIST" || code === "ELOOP" || code === "ENOTDIR"
    ? new Error("UNSAFE_ARCHIVE_PATH", { cause: err })
    : err instanceof Error
      ? err
      : new Error(String(err));
}

async function writeExclusiveFileInPinnedDir(
  rootDir: PinnedConfinedDirectory,
  leafDir: PinnedConfinedDirectory,
  leafName: string,
  data: Uint8Array,
  platform: NodeJS.Platform,
): Promise<void> {
  if (
    !isSafeSingleBasename(leafName) ||
    !(await rootDir.verifyStillConfined()) ||
    !(await leafDir.verifyStillConfined()) ||
    (await leafDir.lstatEntry(leafName)) !== null
  ) {
    throw new Error("UNSAFE_ARCHIVE_PATH");
  }
  const expectedFile = normalizePlatformPath(
    path.join(leafDir.expectedDir, leafName),
    process.platform,
  );
  let handle: fsp.FileHandle | undefined;
  try {
    handle = await fsp.open(
      leafDir.entryPath(leafName),
      EXCL_CREATE_FLAGS,
      0o644,
    );
    const openStat = await handle.stat({ bigint: true });
    const id = readEntryIdentity(openStat);
    if (
      !id ||
      !isSingleLinkRegularFile(openStat) ||
      !(await verifyHandleConfined(rootDir, leafDir, handle.fd, expectedFile))
    ) {
      throw new Error("UNSAFE_ARCHIVE_PATH");
    }
    let written = 0;
    while (written < data.byteLength) {
      const res = await handle.write(data, written, data.byteLength - written);
      written += res.bytesWritten;
    }
    if (platform !== "win32" && process.platform !== "win32") {
      await handle.chmod(0o644);
    }
    const postStat = await handle.stat({ bigint: true });
    if (
      !isSingleLinkRegularFile(postStat) ||
      !matchesEntryIdentity(postStat, id) ||
      postStat.size !== BigInt(data.byteLength) ||
      !(await verifyHandleConfined(rootDir, leafDir, handle.fd, expectedFile))
    ) {
      throw new Error("UNSAFE_ARCHIVE_PATH");
    }
  } catch (err) {
    throw mapZipWriteError(err);
  } finally {
    if (handle) await handle.close().catch(() => undefined);
  }
}

async function writeZipEntryInPinnedTree(
  rootDir: PinnedConfinedDirectory,
  segments: readonly string[],
  data: Uint8Array,
  platform: NodeJS.Platform,
): Promise<void> {
  const leafName = segments[segments.length - 1]!;
  const dirSegments = segments.slice(0, -1);
  let cur: PinnedConfinedDirectory = rootDir;
  let curOwned = false;
  try {
    for (const seg of dirSegments) {
      if (!(await rootDir.verifyStillConfined())) {
        throw new Error("UNSAFE_ARCHIVE_PATH");
      }
      const next = await ensureChildDirectory(cur, seg, {
        mode: 0o700,
        platform,
      });
      if (curOwned) await cur.close();
      if (!next) throw new Error("UNSAFE_ARCHIVE_PATH");
      cur = next;
      curOwned = true;
    }
    await writeExclusiveFileInPinnedDir(rootDir, cur, leafName, data, platform);
  } finally {
    if (curOwned) await cur.close();
  }
}

async function extractSafeZipFromSource(
  source: ZipByteSource,
  destDir: string,
  limits: ZipExtractionLimits = {},
): Promise<ZipExtractionResult> {
  const maxFiles = limits.maxFiles ?? MAX_ZIP_ARCHIVE_FILES;
  const maxFileBytes = limits.maxFileBytes ?? MAX_ZIP_SINGLE_FILE_BYTES;
  const maxTotalBytes = limits.maxTotalBytes ?? MAX_ZIP_TOTAL_BYTES;
  const platform = limits.platform ?? process.platform;

  const fileEntries = (await parseZipCentralDirectory(source)).filter(
    (entry) => !entry.isDirectory,
  );
  if (fileEntries.length === 0) throw new Error("EMPTY_ARCHIVE");
  if (fileEntries.length > maxFiles) throw new Error("TOO_MANY_FILES");

  const normalizedFiles = fileEntries.map((entry) => {
    const relPath = normalizeSafeZipMemberPath(entry.name);
    if (!relPath) throw new Error("UNSAFE_ARCHIVE_PATH");
    return { entry, relPath };
  });

  // Strip a single shared enclosing directory written by archive streaming.
  const firstTop = normalizedFiles[0]!.relPath.split("/")[0];
  const hasSharedWrapper =
    Boolean(firstTop) &&
    normalizedFiles.every((item) => item.relPath.startsWith(`${firstTop}/`));

  const { dir: pinnedDest, owned } = await resolveExtractionDestPin(
    destDir,
    limits,
  );
  const seen = new Set<string>();
  let totalUncompressed = 0;
  let containsInfoPlist = false;

  try {
    for (const { entry, relPath } of normalizedFiles) {
      const relative = hasSharedWrapper
        ? relPath.slice(firstTop!.length + 1)
        : relPath;
      if (!relative) throw new Error("UNSAFE_ARCHIVE_PATH");
      const lowerKey = relative.toLowerCase();
      if (seen.has(lowerKey)) throw new Error("DUPLICATE_ARCHIVE_PATH");
      seen.add(lowerKey);
      if (
        lowerKey === "contents/info.plist" ||
        lowerKey.endsWith("/contents/info.plist")
      ) {
        containsInfoPlist = true;
      }
      if (
        entry.uncompressedSize > maxFileBytes ||
        entry.compressedSize > maxFileBytes + MAX_ZIP_ARCHIVE_OVERHEAD_BYTES
      ) {
        throw new Error("FILE_TOO_LARGE");
      }
      if (totalUncompressed + entry.uncompressedSize > maxTotalBytes) {
        throw new Error("ARCHIVE_TOO_LARGE");
      }
      const compressed = await readLocalFileData(source, entry);
      const data = await decompressEntry(
        compressed,
        entry.method,
        entry.uncompressedSize,
        Math.min(maxFileBytes, maxTotalBytes - totalUncompressed),
      );
      totalUncompressed += data.byteLength;
      await writeZipEntryInPinnedTree(
        pinnedDest,
        relative.split("/"),
        data,
        platform,
      );
    }
    return { fileCount: normalizedFiles.length, containsInfoPlist };
  } finally {
    if (owned) await pinnedDest.close();
  }
}

async function parseZipCentralDirectory(
  source: ZipByteSource,
): Promise<ParsedZipEntry[]> {
  if (source.size < 22) throw new Error("INVALID_ZIP");
  const tailStart = Math.max(0, source.size - 65_557);
  const tail = await source.read(tailStart, source.size - tailStart);
  const tv = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
  let eocdLocal = -1;
  for (let off = tail.byteLength - 22; off >= 0; off -= 1) {
    if (
      tv.getUint32(off, true) === EOCD_SIG &&
      off + 22 + tv.getUint16(off + 20, true) === tail.byteLength
    ) {
      eocdLocal = off;
      break;
    }
  }
  if (eocdLocal < 0) throw new Error("INVALID_ZIP");
  const total = tv.getUint16(eocdLocal + 10, true);
  const cdSize = tv.getUint32(eocdLocal + 12, true);
  const cdOff = tv.getUint32(eocdLocal + 16, true);
  if (
    total === 0xffff ||
    cdSize === 0xffffffff ||
    cdOff === 0xffffffff ||
    cdSize > MAX_CENTRAL_DIR_BYTES ||
    cdOff + cdSize > tailStart + eocdLocal
  ) {
    throw new Error("UNSUPPORTED_ZIP");
  }
  const cd = await source.read(cdOff, cdSize);
  const v = new DataView(cd.buffer, cd.byteOffset, cd.byteLength);
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const entries: ParsedZipEntry[] = [];
  for (let i = 0, c = 0; i < total; i += 1) {
    if (c + 46 > cd.byteLength || v.getUint32(c, true) !== CD_SIG) {
      throw new Error("INVALID_ZIP");
    }
    if ((v.getUint16(c + 8, true) & 0x0001) !== 0) {
      throw new Error("ENCRYPTED_ZIP_UNSUPPORTED");
    }
    const [method, cSize, uSize, nLen, eLen, cmLen, locOff] = [
      v.getUint16(c + 10, true),
      v.getUint32(c + 20, true),
      v.getUint32(c + 24, true),
      v.getUint16(c + 28, true),
      v.getUint16(c + 30, true),
      v.getUint16(c + 32, true),
      v.getUint32(c + 42, true),
    ];
    if (c + 46 + nLen + eLen + cmLen > cd.byteLength) {
      throw new Error("INVALID_ZIP");
    }
    if (cSize === 0xffffffff || uSize === 0xffffffff || locOff === 0xffffffff) {
      throw new Error("UNSUPPORTED_ZIP");
    }
    const unixMode = (v.getUint32(c + 38, true) >>> 16) & UNIX_TYPE_MASK;
    if (unixMode === UNIX_SYMLINK) throw new Error("SYMLINK_UNSUPPORTED");
    const name = decoder.decode(cd.subarray(c + 46, c + 46 + nLen));
    entries.push({
      compressedSize: cSize,
      isDirectory: name.endsWith("/") || unixMode === UNIX_DIR,
      localHeaderOffset: locOff,
      method,
      name,
      uncompressedSize: uSize,
    });
    c += 46 + nLen + eLen + cmLen;
  }
  return entries;
}

async function readLocalFileData(
  source: ZipByteSource,
  entry: ParsedZipEntry,
): Promise<Uint8Array> {
  const off = entry.localHeaderOffset;
  if (off + 30 > source.size) throw new Error("INVALID_ZIP");
  const hdr = await source.read(off, 30);
  const v = new DataView(hdr.buffer, hdr.byteOffset, hdr.byteLength);
  if (v.getUint32(0, true) !== LOCAL_SIG) throw new Error("INVALID_ZIP");
  const start = off + 30 + v.getUint16(26, true) + v.getUint16(28, true);
  if (start + entry.compressedSize > source.size)
    throw new Error("INVALID_ZIP");
  return source.read(start, entry.compressedSize);
}

async function decompressEntry(
  compressed: Uint8Array,
  method: number,
  expectedSize: number,
  maxBytes: number,
): Promise<Uint8Array> {
  if (method !== 0 && method !== 8) throw new Error("UNSUPPORTED_COMPRESSION");
  let out: Uint8Array = compressed;
  if (method === 8) {
    try {
      out = await inflateRawAsync(compressed, {
        maxOutputLength: Math.max(1, maxBytes),
      });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      throw new Error(
        code === "ERR_BUFFER_TOO_LARGE" ? "FILE_TOO_LARGE" : "INVALID_ZIP",
        { cause: error },
      );
    }
  }
  if (out.byteLength > maxBytes) throw new Error("FILE_TOO_LARGE");
  if (out.byteLength !== expectedSize) throw new Error("INVALID_ZIP");
  return out;
}
