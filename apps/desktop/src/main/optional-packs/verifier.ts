import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  stat,
  type FileHandle,
} from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import zlib, {
  createGunzip,
  createGzip,
  createZstdCompress,
  createZstdDecompress,
} from "node:zlib";

import type { OptionalPackArchiveFormat } from "../../shared/optional-packs-api.js";
import {
  CUA_MACOS_CODESIGN_REQUIREMENT,
  CUA_MACOS_TEAM_ID,
} from "./profile.js";

const execFileAsync = promisify(execFile);

export interface FileDigestCheck {
  readonly sha256: string;
  readonly bytes: number;
  readonly valid: boolean;
}

export async function verifyFileSha256(
  filePath: string,
  expectedSha256: string,
  expectedBytes?: number,
): Promise<FileDigestCheck> {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(filePath)) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buf.length;
    hash.update(buf);
  }
  const actualSha256 = hash.digest("hex");
  const sizeOk = expectedBytes === undefined || bytes === expectedBytes;
  return {
    sha256: actualSha256,
    bytes,
    valid: sizeOk && actualSha256 === expectedSha256.toLowerCase(),
  };
}

export type CodesignRunner = (
  file: string,
  args: readonly string[],
  options: {
    env: Record<string, string>;
    timeout: number;
    signal?: AbortSignal;
  },
) => Promise<unknown>;

export interface MacOsCodesignVerifyOptions {
  readonly platform?: NodeJS.Platform;
  readonly signal?: AbortSignal;
  readonly exec?: CodesignRunner;
  readonly candidateBinaries?: readonly string[];
}

export interface MacOsCodesignResult {
  readonly checked: boolean;
  readonly verified: boolean;
  readonly teamId: string;
  readonly verifiedBinaries: readonly string[];
}

const DEFAULT_CUA_MACOS_BINARIES = [
  "cua/cua-driver",
  "cua/CuaDriver.app/Contents/MacOS/cua-driver",
] as const;

/**
 * Verifies every extracted macOS CuaDriver binary against Apple's Developer ID
 * chain pinned to Team ID `YCK386LBJ7` before promoting the pack out of staging.
 */
export async function verifyMacOsCuaCodesign(
  extractedDir: string,
  options: MacOsCodesignVerifyOptions = {},
): Promise<MacOsCodesignResult> {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") {
    return {
      checked: false,
      verified: true,
      teamId: CUA_MACOS_TEAM_ID,
      verifiedBinaries: [],
    };
  }
  const rootReal = await realpath(extractedDir);
  const candidates = options.candidateBinaries ?? DEFAULT_CUA_MACOS_BINARIES;
  const targets: string[] = [];
  for (const relative of candidates) {
    const full = path.join(rootReal, ...relative.split("/"));
    if (!existsSync(full)) continue;
    const info = await lstat(full);
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new Error(`CuaDriver binary is not a regular file: ${relative}`);
    }
    const resolved = await realpath(full);
    if (resolved !== full || !resolved.startsWith(`${rootReal}${path.sep}`)) {
      throw new Error(
        `CuaDriver binary escapes staging directory: ${relative}`,
      );
    }
    targets.push(resolved);
  }
  if (targets.length === 0) {
    throw new Error(
      "macOS computer-use pack is missing required CuaDriver executable",
    );
  }
  const runner: CodesignRunner =
    options.exec ??
    ((file, args, opts) =>
      execFileAsync(file, [...args], { ...opts, windowsHide: true }));
  for (const binary of targets) {
    try {
      await runner(
        "/usr/bin/codesign",
        [
          "--verify",
          "--strict",
          `-R=${CUA_MACOS_CODESIGN_REQUIREMENT}`,
          binary,
        ],
        { env: {}, timeout: 30_000, signal: options.signal },
      );
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(
        `macOS codesign verification failed for CuaDriver (expected Team ID ${CUA_MACOS_TEAM_ID}): ${detail}`,
        { cause: error },
      );
    }
  }
  return {
    checked: true,
    verified: true,
    teamId: CUA_MACOS_TEAM_ID,
    verifiedBinaries: targets,
  };
}

function readTarField(header: Buffer, start: number, length: number): string {
  return header
    .subarray(start, start + length)
    .toString("utf8")
    .replace(/\0.*$/s, "");
}

function parseOctalField(
  header: Buffer,
  start: number,
  length: number,
): number {
  const raw = readTarField(header, start, length).trim();
  if (!raw) return 0;
  const parsed = Number.parseInt(raw, 8);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`Invalid tar numeric header field: "${raw}"`);
  }
  return parsed;
}

export const DEFAULT_MAX_PACK_TOTAL_BYTES = 1536 * 1024 * 1024; // 1.5 GiB
export const DEFAULT_MAX_PACK_FILE_BYTES = 512 * 1024 * 1024; // 512 MiB
export const DEFAULT_MAX_PACK_ENTRIES = 50_000;
const MAX_TAR_METADATA_BYTES = 64 * 1024; // 64 KiB cap for PAX / GNU longname metadata
const ZSTD_WINDOW_LOG_MAX = 27;

export interface ExtractPackArchiveOptions {
  /** Maximum cumulative extracted file bytes (default: 1.5 GiB). */
  readonly maxTotalBytes?: number;
  /** Maximum single extracted file size in bytes (default: 512 MiB). */
  readonly maxFileBytes?: number;
  /** Maximum number of tar entries (files + directories, default: 50,000). */
  readonly maxEntries?: number;
  /** Optional signal to cancel extraction promptly. */
  readonly signal?: AbortSignal;
}

interface ParsedPaxAttributes {
  readonly path?: string;
  readonly size?: number;
}

function parsePaxAttributes(payload: Buffer): ParsedPaxAttributes {
  const text = payload.toString("utf8");
  let paxPath: string | undefined;
  let paxSize: number | undefined;
  for (const line of text.split("\n")) {
    const pathMatch = /^\d+ path=(.+)$/.exec(line);
    if (pathMatch?.[1]) {
      paxPath = pathMatch[1];
      continue;
    }
    const sizeMatch = /^\d+ size=(\d+)$/.exec(line);
    if (sizeMatch?.[1]) {
      const parsed = Number.parseInt(sizeMatch[1], 10);
      if (!Number.isSafeInteger(parsed) || parsed < 0) {
        throw new Error(`Invalid PAX size attribute: "${sizeMatch[1]}"`);
      }
      paxSize = parsed;
    }
  }
  return {
    ...(paxPath !== undefined ? { path: paxPath } : {}),
    ...(paxSize !== undefined ? { size: paxSize } : {}),
  };
}

function sanitizeTarEntryPath(rawName: string): string {
  const trimmed = rawName.replace(/^\.\//u, "").replace(/\/+$/u, "");
  if (!trimmed || trimmed === ".") return "";
  if (
    trimmed.startsWith("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("\0") ||
    /^[A-Za-z]:/.test(trimmed)
  ) {
    throw new Error(`Unsafe archive entry path: "${rawName}"`);
  }
  const parts = trimmed.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) {
    throw new Error(`Unsafe archive traversal path: "${rawName}"`);
  }
  return parts.join("/");
}

async function writeBufferFully(
  handle: FileHandle,
  chunk: Buffer,
): Promise<void> {
  let offset = 0;
  while (offset < chunk.length) {
    const { bytesWritten } = await handle.write(
      chunk,
      offset,
      chunk.length - offset,
    );
    if (bytesWritten <= 0) {
      throw new Error("Short write while extracting optional pack file");
    }
    offset += bytesWritten;
  }
}

/**
 * Safely unpacks a `.tar.zst` or `.tar.gz` optional pack into `stagingDir`
 * using a streaming tar parser so large packs (such as `windows-shell`) never
 * buffer the full uncompressed archive in RAM. Rejects symlinks, hardlinks,
 * device nodes, path traversal entries, and decompression bombs exceeding
 * configured total-byte, single-file, or entry-count caps.
 */
export async function extractPackArchive(
  archivePath: string,
  format: OptionalPackArchiveFormat,
  stagingDir: string,
  options: ExtractPackArchiveOptions = {},
): Promise<readonly string[]> {
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_PACK_TOTAL_BYTES;
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_PACK_FILE_BYTES;
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_PACK_ENTRIES;
  if (!Number.isSafeInteger(maxTotalBytes) || maxTotalBytes < 0) {
    throw new Error(`Invalid maxTotalBytes limit: ${String(maxTotalBytes)}`);
  }
  if (!Number.isSafeInteger(maxFileBytes) || maxFileBytes < 0) {
    throw new Error(`Invalid maxFileBytes limit: ${String(maxFileBytes)}`);
  }
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 0) {
    throw new Error(`Invalid maxEntries limit: ${String(maxEntries)}`);
  }

  options.signal?.throwIfAborted();
  const resolvedStaging = path.resolve(stagingDir);
  await mkdir(resolvedStaging, { recursive: true, mode: 0o700 });

  const source = createReadStream(archivePath);
  const decoder =
    format === "tar.zst"
      ? createZstdDecompress({
          params: {
            [zlib.constants.ZSTD_d_windowLogMax]: ZSTD_WINDOW_LOG_MAX,
          },
        })
      : createGunzip();
  source.on("error", (err) => {
    decoder.destroy(err);
  });
  source.pipe(decoder);

  const onAbort = (): void => {
    const reason =
      options.signal?.reason instanceof Error
        ? options.signal.reason
        : new Error("Optional pack extraction was cancelled");
    source.destroy();
    decoder.destroy(reason);
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });

  // Bound total raw decompressed stream bytes (headers + padding + payloads)
  // so corrupt or trailing-garbage streams cannot expand indefinitely.
  const maxDecompressedStreamBytes =
    maxTotalBytes + Math.min(maxEntries * 1024, 64 * 1024 * 1024) + 1024 * 1024;

  const extractedFiles: string[] = [];
  const headerBuf = Buffer.allocUnsafe(512);
  let headerOffset = 0;
  let state: "header" | "metadata" | "file" | "padding" = "header";
  let seenZeroBlock = false;

  let paxPath: string | undefined;
  let paxSize: number | undefined;
  let gnuLongName: string | undefined;

  let metaType: "x" | "g" | "L" | undefined;
  let metaBuf: Buffer | undefined;
  let metaOffset = 0;

  let activeHandle: FileHandle | undefined;
  let activeFilePath = "";
  let activeFileMode = 0o644;
  let activeRelative = "";
  let fileRemaining = 0;
  let padRemaining = 0;

  let entryCount = 0;
  let totalExtractedBytes = 0;
  let totalDecompressedStreamBytes = 0;

  try {
    for await (const rawChunk of decoder) {
      options.signal?.throwIfAborted();
      const chunk = Buffer.isBuffer(rawChunk)
        ? rawChunk
        : Buffer.from(rawChunk);
      if (chunk.length === 0) continue;

      totalDecompressedStreamBytes += chunk.length;
      if (totalDecompressedStreamBytes > maxDecompressedStreamBytes) {
        throw new Error(
          `Optional pack decompressed stream exceeded maximum limit (${maxTotalBytes} bytes)`,
        );
      }

      let pos = 0;
      while (pos < chunk.length) {
        if (state === "header") {
          const take = Math.min(512 - headerOffset, chunk.length - pos);
          chunk.copy(headerBuf, headerOffset, pos, pos + take);
          headerOffset += take;
          pos += take;
          if (headerOffset < 512) continue;

          headerOffset = 0;
          if (headerBuf.every((byte) => byte === 0)) {
            seenZeroBlock = true;
            break;
          }

          const rawOctalSize = parseOctalField(headerBuf, 124, 12);
          const mode = parseOctalField(headerBuf, 100, 8);
          const typeFlag = readTarField(headerBuf, 156, 1) || "0";

          if (typeFlag === "x" || typeFlag === "g" || typeFlag === "L") {
            if (rawOctalSize > MAX_TAR_METADATA_BYTES) {
              throw new Error(
                `Optional pack tar metadata entry (${rawOctalSize} bytes) exceeds limit (${MAX_TAR_METADATA_BYTES} bytes)`,
              );
            }
            padRemaining = (512 - (rawOctalSize % 512)) % 512;
            if (rawOctalSize === 0) {
              if (typeFlag === "x") {
                paxPath = undefined;
                paxSize = undefined;
              } else if (typeFlag === "L") {
                gnuLongName = "";
              }
              state = "header";
            } else {
              metaType = typeFlag;
              metaBuf = Buffer.allocUnsafe(rawOctalSize);
              metaOffset = 0;
              state = "metadata";
            }
            continue;
          }

          const size = paxSize ?? rawOctalSize;
          const prefix = readTarField(headerBuf, 345, 155);
          const baseName = readTarField(headerBuf, 0, 100);
          const rawName =
            paxPath ??
            gnuLongName ??
            (prefix ? `${prefix}/${baseName}` : baseName);
          paxPath = undefined;
          paxSize = undefined;
          gnuLongName = undefined;

          if (typeFlag === "1" || typeFlag === "2") {
            throw new Error(`Archive links are not permitted: "${rawName}"`);
          }
          if (typeFlag !== "0" && typeFlag !== "5") {
            throw new Error(
              `Unsupported tar entry type "${typeFlag}" for "${rawName}"`,
            );
          }

          const relative = sanitizeTarEntryPath(rawName);
          padRemaining = (512 - (size % 512)) % 512;
          if (!relative) {
            if (size > maxFileBytes) {
              throw new Error(
                `Archive entry "${rawName}" (${size} bytes) exceeds maximum file size (${maxFileBytes} bytes)`,
              );
            }
            if (size > 0) {
              padRemaining += size;
              state = "padding";
            }
            continue;
          }

          entryCount += 1;
          if (entryCount > maxEntries) {
            throw new Error(
              `Optional pack archive exceeds maximum entry count (${maxEntries})`,
            );
          }

          const target = path.resolve(resolvedStaging, ...relative.split("/"));
          if (
            target !== resolvedStaging &&
            !target.startsWith(`${resolvedStaging}${path.sep}`)
          ) {
            throw new Error(
              `Archive entry escapes staging directory: "${rawName}"`,
            );
          }

          if (typeFlag === "5") {
            if (size > 0) {
              throw new Error(
                `Directory tar entry "${rawName}" has unexpected non-zero size (${size})`,
              );
            }
            await mkdir(target, { recursive: true });
            state = "header";
            continue;
          }

          if (size > maxFileBytes) {
            throw new Error(
              `Optional pack archive entry "${relative}" (${size} bytes) exceeds maximum file size (${maxFileBytes} bytes)`,
            );
          }
          totalExtractedBytes += size;
          if (totalExtractedBytes > maxTotalBytes) {
            throw new Error(
              `Optional pack archive decompressed size exceeds maximum limit (${maxTotalBytes} bytes)`,
            );
          }

          await mkdir(path.dirname(target), { recursive: true });
          const fileMode = mode & 0o111 ? 0o755 : 0o644;
          const handle = await open(target, "w", 0o600);
          if (size === 0) {
            await handle.close();
            await chmod(target, fileMode).catch(() => undefined);
            extractedFiles.push(relative);
            state = "header";
          } else {
            activeHandle = handle;
            activeFilePath = target;
            activeFileMode = fileMode;
            activeRelative = relative;
            fileRemaining = size;
            state = "file";
          }
          continue;
        }

        if (state === "metadata") {
          const buf = metaBuf!;
          const take = Math.min(buf.length - metaOffset, chunk.length - pos);
          chunk.copy(buf, metaOffset, pos, pos + take);
          metaOffset += take;
          pos += take;
          if (metaOffset === buf.length) {
            if (metaType === "x") {
              const pax = parsePaxAttributes(buf);
              paxPath = pax.path;
              paxSize = pax.size;
            } else if (metaType === "L") {
              gnuLongName = buf.toString("utf8").replace(/\0+$/u, "");
            }
            metaBuf = undefined;
            metaType = undefined;
            state = padRemaining > 0 ? "padding" : "header";
          }
          continue;
        }

        if (state === "file") {
          const take = Math.min(fileRemaining, chunk.length - pos);
          const slice = chunk.subarray(pos, pos + take);
          await writeBufferFully(activeHandle!, slice);
          fileRemaining -= take;
          pos += take;
          if (fileRemaining === 0) {
            const closing = activeHandle!;
            activeHandle = undefined;
            await closing.close();
            await chmod(activeFilePath, activeFileMode).catch(() => undefined);
            extractedFiles.push(activeRelative);
            state = padRemaining > 0 ? "padding" : "header";
          }
          continue;
        }

        // state === "padding"
        const skip = Math.min(padRemaining, chunk.length - pos);
        padRemaining -= skip;
        pos += skip;
        if (padRemaining === 0) {
          state = "header";
        }
      }

      if (seenZeroBlock) break;
    }

    if (!seenZeroBlock && (state !== "header" || headerOffset !== 0)) {
      throw new Error("Truncated tar archive entry");
    }
    return extractedFiles;
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
    if (activeHandle) {
      await activeHandle.close().catch(() => undefined);
    }
    source.unpipe(decoder);
    if (!source.destroyed) source.destroy();
    if (!decoder.destroyed) decoder.destroy();
  }
}

function writeTarHeader(
  name: string,
  size: number,
  mode: number,
  typeFlag: string,
): Buffer {
  const header = Buffer.alloc(512, 0);
  const nameBuf = Buffer.from(name, "utf8");
  if (nameBuf.length <= 100) {
    nameBuf.copy(header, 0);
  } else {
    const splitIdx = name.lastIndexOf("/", 155);
    if (splitIdx <= 0) {
      throw new Error(`Tar entry name too long for ustar header: ${name}`);
    }
    const prefix = Buffer.from(name.slice(0, splitIdx), "utf8");
    const suffix = Buffer.from(name.slice(splitIdx + 1), "utf8");
    if (prefix.length > 155 || suffix.length > 100) {
      throw new Error(`Tar entry path exceeds ustar limits: ${name}`);
    }
    suffix.copy(header, 0);
    prefix.copy(header, 345);
  }
  header.write(mode.toString(8).padStart(7, "0") + "\0", 100, "ascii");
  header.write("0000000\0", 108, "ascii");
  header.write("0000000\0", 116, "ascii");
  header.write(size.toString(8).padStart(11, "0") + "\0", 124, "ascii");
  header.write("00000000000\0", 136, "ascii");
  header.fill(0x20, 148, 156);
  header.write(typeFlag, 156, 1, "ascii");
  header.write("ustar\0", 257, "ascii");
  header.write("00", 263, "ascii");
  let checksum = 0;
  for (let i = 0; i < 512; i += 1) checksum += header[i] ?? 0;
  header.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148, "ascii");
  return header;
}

function buildPaxHeaderRecord(entryPath: string): Buffer[] {
  const bodyCore = `path=${entryPath}\n`;
  let total = Buffer.byteLength(bodyCore) + 2;
  while (true) {
    const line = `${total} ${bodyCore}`;
    const byteLen = Buffer.byteLength(line);
    if (byteLen === total) {
      const payload = Buffer.from(line, "utf8");
      const padLen = (512 - (payload.length % 512)) % 512;
      const paxName = `PaxHeaders.0/${path.posix.basename(entryPath).slice(0, 60)}`;
      return [
        writeTarHeader(paxName, payload.length, 0o644, "x"),
        payload,
        ...(padLen > 0 ? [Buffer.alloc(padLen, 0)] : []),
      ];
    }
    total = byteLen;
  }
}

async function collectFilesSorted(
  rootDir: string,
  relative = "",
): Promise<string[]> {
  const dirPath = relative ? path.join(rootDir, relative) : rootDir;
  const entries = (await readdir(dirPath)).sort();
  const files: string[] = [];
  for (const entry of entries) {
    const rel = relative ? `${relative}/${entry}` : entry;
    const full = path.join(rootDir, rel);
    const info = await lstat(full);
    if (info.isSymbolicLink()) {
      throw new Error(`Refusing to archive symlink: ${rel}`);
    }
    if (info.isDirectory()) {
      files.push(...(await collectFilesSorted(rootDir, rel)));
    } else if (info.isFile()) {
      files.push(rel);
    }
  }
  return files;
}

/**
 * Deterministic pure-Node `.tar.zst` / `.tar.gz` pack builder (zero external
 * `tar` dependency, sorted entries, mtime=0, reproducible SHA-256).
 */
export async function createPackArchive(
  sourceDir: string,
  archivePath: string,
  format: OptionalPackArchiveFormat = "tar.zst",
): Promise<{ bytes: number; sha256: string; fileCount: number }> {
  const files = await collectFilesSorted(sourceDir);
  const blocks: Buffer[] = [];
  for (const relative of files) {
    const full = path.join(sourceDir, ...relative.split("/"));
    const info = await stat(full);
    const data = await readFile(full);
    const mode = info.mode & 0o111 ? 0o755 : 0o644;
    if (Buffer.byteLength(relative, "utf8") > 100) {
      blocks.push(...buildPaxHeaderRecord(relative));
      blocks.push(
        writeTarHeader(
          path.posix.basename(relative).slice(0, 96),
          data.length,
          mode,
          "0",
        ),
      );
    } else {
      blocks.push(writeTarHeader(relative, data.length, mode, "0"));
    }
    blocks.push(data);
    const padLen = (512 - (data.length % 512)) % 512;
    if (padLen > 0) blocks.push(Buffer.alloc(padLen, 0));
  }
  blocks.push(Buffer.alloc(1024, 0));
  const tarPayload = Buffer.concat(blocks);

  await mkdir(path.dirname(archivePath), { recursive: true });
  const compressor =
    format === "tar.zst"
      ? createZstdCompress({
          params: {
            [zlib.constants.ZSTD_c_compressionLevel]: 12,
          },
        })
      : createGzip({ level: 6 });

  const hash = createHash("sha256");
  let bytes = 0;
  const hashMeter = new Transform({
    transform(chunk, _encoding, callback) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buf.length;
      hash.update(buf);
      callback(null, buf);
    },
  });
  const output = createWriteStream(archivePath, { mode: 0o644 });
  await pipeline(Readable.from([tarPayload]), compressor, hashMeter, output);
  return { bytes, sha256: hash.digest("hex"), fileCount: files.length };
}
