import { constants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readFile,
  rm,
  rmdir,
  stat,
} from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { inflateRaw } from "node:zlib";
import { isWindowsReservedName } from "@linger/service-kit";

const inflate = promisify(inflateRaw);

export const DEFAULT_MAX_ZIP_BYTES = 2 * 1024 ** 3;
export const DEFAULT_MAX_ZIP_ENTRY_BYTES = 512 * 1024 ** 2;
export const DEFAULT_MAX_ZIP_ENTRIES = 100_000;
const DEFAULT_MAX_COMPRESSION_RATIO = 100;
const MIN_RATIO_CHECK_BYTES = 1024 * 1024;

export interface ZipEntry {
  name: string;
  directory: boolean;
  size: number;
}
export interface ExtractZipOptions {
  strip?: number;
  maxBytes?: number;
  maxEntryBytes?: number;
  maxEntries?: number;
  maxCompressionRatio?: number;
  signal?: AbortSignal;
}
interface EocdRecord {
  count: number;
  cdSize: number;
  cdOffset: number;
}
interface PlannedZipEntry {
  readonly target: string;
  readonly directory: boolean;
  readonly method: number;
  readonly size: number;
  readonly start: number;
  readonly compressed: number;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function resolveZipTarget(
  name: string,
  strip: number,
  resolvedDest: string,
): string | undefined {
  // Windows joins "\" as a path separator, ":" introduces drive letters or
  // NTFS alternate data streams, and control characters can break paths.
  if (
    !name ||
    name.startsWith("/") ||
    name.includes("\\") ||
    name.includes(":") ||
    hasControlChar(name)
  )
    throw new Error("Unsafe zip entry.");
  const normalized = name.replace(/\/+$/, "");
  const parts = normalized.split("/");
  if (
    parts.some(
      (part) =>
        part === "" ||
        part === "." ||
        part === ".." ||
        part.includes(":") ||
        /[. ]$/.test(part) ||
        isWindowsReservedName(part),
    )
  )
    throw new Error("Unsafe zip entry.");
  const kept = strip > 0 ? parts.slice(strip) : parts;
  if (!kept.length) return undefined;
  const target = path.resolve(resolvedDest, ...kept);
  const relative = path.relative(resolvedDest, target);
  if (
    !relative ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    relative.startsWith("../") ||
    path.isAbsolute(relative)
  )
    throw new Error("Unsafe zip entry.");
  return target;
}
function isUnsupportedUnixFileType(
  versionMadeBy: number,
  externalAttr: number,
  directoryEntry: boolean,
): boolean {
  const hostOs = versionMadeBy >>> 8;
  // Unix (3) and macOS (19) encode POSIX mode bits in the high 16 bits, and
  // some creators also populate those bits under MS-DOS (0).
  if (hostOs !== 0 && hostOs !== 3 && hostOs !== 19) return false;
  const fileType = (externalAttr >>> 16) & 0o170000;
  if (fileType === 0) return false;
  return fileType !== (directoryEntry ? 0o040000 : 0o100000);
}
function validateLimit(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1)
    throw new Error(`Invalid zip ${label}.`);
  return value;
}
function locateEocd(data: Buffer): EocdRecord {
  const candidates: EocdRecord[] = [];
  let sawUnsupported = false;
  const floor = Math.max(0, data.length - 65_557);
  for (let at = data.length - 22; at >= floor; at--) {
    if (data.readUInt32LE(at) !== 0x06054b50) continue;
    const commentLength = data.readUInt16LE(at + 20);
    if (at + 22 + commentLength !== data.length) continue;
    const disk = data.readUInt16LE(at + 4);
    const cdDisk = data.readUInt16LE(at + 6);
    const entriesOnDisk = data.readUInt16LE(at + 8);
    const count = data.readUInt16LE(at + 10);
    const cdSize = data.readUInt32LE(at + 12);
    const cdOffset = data.readUInt32LE(at + 16);
    if (
      disk === 0xffff ||
      cdDisk === 0xffff ||
      entriesOnDisk === 0xffff ||
      count === 0xffff ||
      cdSize === 0xffffffff ||
      cdOffset === 0xffffffff
    ) {
      sawUnsupported = true;
      continue;
    }
    if (disk !== 0 || cdDisk !== 0 || entriesOnDisk !== count) continue;
    if (cdOffset + cdSize !== at) continue;
    if (
      count === 0
        ? cdSize !== 0
        : cdSize < 46 || data.readUInt32LE(cdOffset) !== 0x02014b50
    )
      continue;
    candidates.push({ count, cdSize, cdOffset });
  }
  if (candidates.length === 0)
    throw new Error(
      sawUnsupported ? "Unsupported zip archive." : "Invalid zip archive.",
    );
  if (candidates.length > 1) throw new Error("Invalid zip archive.");
  return candidates[0]!;
}
async function ensurePrivateDirectoryChain(
  directory: string,
  resolvedRoot: string,
  createdDirs: string[],
): Promise<void> {
  const relative = path.relative(resolvedRoot, directory);
  if (!relative) return;
  let current = resolvedRoot;
  for (const segment of relative.split(path.sep)) {
    current = path.join(current, segment);
    try {
      await mkdir(current, { mode: 0o700 });
      createdDirs.push(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
      const existing = await lstat(current);
      if (existing.isSymbolicLink() || !existing.isDirectory()) {
        throw new Error("Unsafe zip entry.", { cause: error });
      }
    }
  }
}
/**
 * Minimal reader for verified release zips (Go and Node for Windows): stored
 * and deflated entries only, no ZIP64 and no encryption. The caller has already
 * checked the archive digest, so entry CRCs add nothing here. Every entry is
 * validated against path traversal and archive bounds before any file is
 * written to disk.
 */
export async function extractZip(
  file: string,
  directory: string,
  accept: (entry: ZipEntry) => boolean,
  options: ExtractZipOptions = {},
): Promise<void> {
  const strip = options.strip ?? 0;
  if (!Number.isSafeInteger(strip) || strip < 0)
    throw new Error("Invalid zip strip option.");
  const signal = options.signal;
  signal?.throwIfAborted();
  const maxBytes = validateLimit(
    options.maxBytes ?? DEFAULT_MAX_ZIP_BYTES,
    "byte limit",
  );
  const maxEntryBytes = validateLimit(
    options.maxEntryBytes ?? DEFAULT_MAX_ZIP_ENTRY_BYTES,
    "entry byte limit",
  );
  const maxEntries = validateLimit(
    options.maxEntries ?? DEFAULT_MAX_ZIP_ENTRIES,
    "entry limit",
  );
  const maxCompressionRatio = validateLimit(
    options.maxCompressionRatio ?? DEFAULT_MAX_COMPRESSION_RATIO,
    "compression ratio limit",
  );
  const resolvedRoot = path.resolve(directory);
  const archiveInfo = await stat(file);
  const maxArchiveBytes =
    maxBytes + Math.min(maxEntries * 512, 64 * 1024 * 1024) + 65_557;
  if (!archiveInfo.isFile() || archiveInfo.size > maxArchiveBytes)
    throw new Error("Zip archive exceeds extraction limit.");
  const data = await readFile(file, { signal });
  const { count, cdSize, cdOffset } = locateEocd(data);
  if (count > maxEntries)
    throw new Error("Zip archive exceeds extraction limit.");
  const cdEnd = cdOffset + cdSize;
  const planned: PlannedZipEntry[] = [];
  const seenFiles = new Set<string>();
  const caseInsensitive =
    process.platform === "win32" || process.platform === "darwin";
  let totalBytes = 0;
  let offset = cdOffset;
  for (let index = 0; index < count; index++) {
    signal?.throwIfAborted();
    if (offset + 46 > cdEnd || data.readUInt32LE(offset) !== 0x02014b50)
      throw new Error("Invalid zip archive.");
    const versionMadeBy = data.readUInt16LE(offset + 4);
    const flags = data.readUInt16LE(offset + 8);
    const method = data.readUInt16LE(offset + 10);
    const compressed = data.readUInt32LE(offset + 20);
    const size = data.readUInt32LE(offset + 24);
    const nameLength = data.readUInt16LE(offset + 28);
    const extraLength = data.readUInt16LE(offset + 30);
    const commentLength = data.readUInt16LE(offset + 32);
    const externalAttr = data.readUInt32LE(offset + 38);
    const local = data.readUInt32LE(offset + 42);
    const nextOffset = offset + 46 + nameLength + extraLength + commentLength;
    if (nextOffset > cdEnd) throw new Error("Invalid zip archive.");
    if (
      compressed === 0xffffffff ||
      size === 0xffffffff ||
      local === 0xffffffff
    )
      throw new Error("Unsupported zip archive.");
    const name = data.toString("utf8", offset + 46, offset + 46 + nameLength);
    offset = nextOffset;
    const directoryEntry = name.endsWith("/");
    if (
      !accept({
        name: name.replace(/\/$/, ""),
        directory: directoryEntry,
        size,
      })
    )
      return;
    if (isUnsupportedUnixFileType(versionMadeBy, externalAttr, directoryEntry))
      throw new Error("Unsafe zip entry.");
    const target = resolveZipTarget(name, strip, resolvedRoot);
    if (!target) continue;
    if (directoryEntry) {
      planned.push({
        target,
        directory: true,
        method,
        size: 0,
        start: 0,
        compressed: 0,
      });
      continue;
    }
    if (flags & 1 || (method !== 0 && method !== 8))
      throw new Error("Unsupported zip archive.");
    if (local + 30 > cdOffset || data.readUInt32LE(local) !== 0x04034b50)
      throw new Error("Invalid zip archive.");
    const start =
      local +
      30 +
      data.readUInt16LE(local + 26) +
      data.readUInt16LE(local + 28);
    if (start + compressed > cdOffset) throw new Error("Invalid zip archive.");
    if (method === 0 && compressed !== size)
      throw new Error("Invalid zip archive.");
    if (size > maxEntryBytes || totalBytes + size > maxBytes)
      throw new Error("Zip archive exceeds extraction limit.");
    if (
      method === 8 &&
      size > MIN_RATIO_CHECK_BYTES &&
      (compressed === 0 || size / compressed > maxCompressionRatio)
    )
      throw new Error("Zip archive exceeds extraction limit.");
    const seenKey = caseInsensitive ? target.toLowerCase() : target;
    if (seenFiles.has(seenKey)) throw new Error("Unsafe zip entry.");
    seenFiles.add(seenKey);
    totalBytes += size;
    planned.push({
      target,
      directory: false,
      method,
      size,
      start,
      compressed,
    });
  }
  if (offset !== cdEnd) throw new Error("Invalid zip archive.");

  const createdFiles: string[] = [];
  const createdDirs: string[] = [];
  signal?.throwIfAborted();
  try {
    if (planned.length > 0)
      await mkdir(resolvedRoot, { recursive: true, mode: 0o700 });
    for (const entry of planned) {
      signal?.throwIfAborted();
      if (entry.directory) {
        await ensurePrivateDirectoryChain(
          entry.target,
          resolvedRoot,
          createdDirs,
        );
        continue;
      }
      const raw = data.subarray(entry.start, entry.start + entry.compressed);
      let contents: Buffer;
      if (entry.method === 0) {
        contents = raw;
      } else {
        try {
          contents = await inflate(raw, { maxOutputLength: entry.size || 1 });
        } catch (error) {
          const code = (error as NodeJS.ErrnoException)?.code;
          if (
            code === "ERR_BUFFER_TOO_LARGE" ||
            (typeof code === "string" && code.startsWith("Z_"))
          )
            throw new Error("Invalid zip archive.", { cause: error });
          throw error;
        }
      }
      signal?.throwIfAborted();
      if (contents.length !== entry.size)
        throw new Error("Invalid zip archive.");
      await ensurePrivateDirectoryChain(
        path.dirname(entry.target),
        resolvedRoot,
        createdDirs,
      );
      const openFlags =
        process.platform === "win32"
          ? "wx"
          : constants.O_WRONLY |
            constants.O_CREAT |
            constants.O_EXCL |
            constants.O_NOFOLLOW;
      const handle = await open(entry.target, openFlags, 0o700);
      createdFiles.push(entry.target);
      try {
        await handle.writeFile(contents);
      } finally {
        await handle.close();
      }
    }
  } catch (error) {
    if (!signal?.aborted) {
      for (let i = createdFiles.length - 1; i >= 0; i--)
        await rm(createdFiles[i]!, { force: true }).catch(() => {});
      for (let i = createdDirs.length - 1; i >= 0; i--)
        await rmdir(createdDirs[i]!).catch(() => {});
    }
    throw error;
  }
  signal?.throwIfAborted();
}
