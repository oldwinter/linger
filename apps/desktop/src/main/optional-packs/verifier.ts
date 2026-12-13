import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  stat,
  writeFile,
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
    ((file, args, opts) => execFileAsync(file, [...args], opts));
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

function parsePaxPath(payload: Buffer): string | undefined {
  const text = payload.toString("utf8");
  for (const line of text.split("\n")) {
    const match = /^\d+ path=(.+)$/.exec(line);
    if (match?.[1]) return match[1];
  }
  return undefined;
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

async function decompressArchiveToBuffer(
  archivePath: string,
  format: OptionalPackArchiveFormat,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const decoder =
    format === "tar.zst" ? createZstdDecompress() : createGunzip();
  await pipeline(createReadStream(archivePath), decoder, async (source) => {
    for await (const chunk of source) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
  });
  return Buffer.concat(chunks);
}

/**
 * Safely unpacks a `.tar.zst` or `.tar.gz` optional pack into `stagingDir`.
 * Rejects symlinks, hardlinks, device nodes, and path traversal entries.
 */
export async function extractPackArchive(
  archivePath: string,
  format: OptionalPackArchiveFormat,
  stagingDir: string,
): Promise<readonly string[]> {
  await mkdir(stagingDir, { recursive: true, mode: 0o700 });
  const tarBuffer = await decompressArchiveToBuffer(archivePath, format);
  const extractedFiles: string[] = [];
  let paxPath: string | undefined;
  let gnuLongName: string | undefined;

  for (let offset = 0; offset + 512 <= tarBuffer.length; ) {
    const header = tarBuffer.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const size = parseOctalField(header, 124, 12);
    const mode = parseOctalField(header, 100, 8);
    const typeFlag = readTarField(header, 156, 1) || "0";
    const bodyStart = offset + 512;
    const bodyEnd = bodyStart + size;
    if (bodyEnd > tarBuffer.length) {
      throw new Error("Truncated tar archive entry");
    }
    const body = tarBuffer.subarray(bodyStart, bodyEnd);
    offset = bodyStart + Math.ceil(size / 512) * 512;

    if (typeFlag === "x") {
      paxPath = parsePaxPath(body);
      continue;
    }
    if (typeFlag === "g") {
      continue;
    }
    if (typeFlag === "L") {
      gnuLongName = body.toString("utf8").replace(/\0+$/u, "");
      continue;
    }
    const prefix = readTarField(header, 345, 155);
    const baseName = readTarField(header, 0, 100);
    const rawName =
      paxPath ?? gnuLongName ?? (prefix ? `${prefix}/${baseName}` : baseName);
    paxPath = undefined;
    gnuLongName = undefined;

    if (typeFlag === "1" || typeFlag === "2") {
      throw new Error(`Archive links are not permitted: "${rawName}"`);
    }
    const relative = sanitizeTarEntryPath(rawName);
    if (!relative) continue;
    const target = path.join(stagingDir, ...relative.split("/"));
    if (typeFlag === "5") {
      await mkdir(target, { recursive: true });
      continue;
    }
    if (typeFlag !== "0") {
      throw new Error(
        `Unsupported tar entry type "${typeFlag}" for "${rawName}"`,
      );
    }
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, body);
    const fileMode = mode & 0o111 ? 0o755 : 0o644;
    await chmod(target, fileMode).catch(() => undefined);
    extractedFiles.push(relative);
  }
  return extractedFiles;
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
