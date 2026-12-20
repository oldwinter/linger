#!/usr/bin/env node
// Streaming .tar.zst payload extractor run by the Windows NSIS installer via
// the bundled Node 26 runtime (which ships native libzstd with --long=27).
// Paths and the expected SHA-256 digest are passed through environment
// variables by installer.nsi to avoid Windows command-line quoting hazards
// with Unicode paths or trailing backslashes.
import { createHash } from "node:crypto";
import {
  closeSync,
  createReadStream,
  existsSync,
  mkdirSync,
  openSync,
  statSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import process from "node:process";
import { Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { constants as zlibConstants, createZstdDecompress } from "node:zlib";

export const ZSTD_WINDOW_LOG_MAX = 27;
const TAR_BLOCK_SIZE = 512;
const MAX_EXTRACTED_BYTES = 4 * 1024 ** 3;

function readCString(buffer, start, length) {
  const end = buffer.indexOf(0, start);
  const sliceEnd = end === -1 || end > start + length ? start + length : end;
  return buffer.subarray(start, sliceEnd).toString("utf8");
}

function parseTarNumber(buffer, start, length) {
  const first = buffer[start];
  if (first !== undefined && (first & 0x80) !== 0) {
    // POSIX base-256 binary encoding for large values.
    let value = 0;
    for (let i = start + 1; i < start + length; i += 1) {
      value = value * 256 + buffer[i];
    }
    return value;
  }
  const raw = readCString(buffer, start, length).trim();
  if (!raw) return 0;
  const parsed = Number.parseInt(raw, 8);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`Invalid tar numeric field: ${JSON.stringify(raw)}`);
  }
  return parsed;
}

function parsePaxRecords(data) {
  const out = {};
  let offset = 0;
  while (offset < data.length) {
    const spaceIdx = data.indexOf(0x20, offset);
    if (spaceIdx === -1) break;
    const lenText = data.subarray(offset, spaceIdx).toString("ascii");
    const recordLen = Number.parseInt(lenText, 10);
    if (!Number.isSafeInteger(recordLen) || recordLen <= 0) break;
    const end = offset + recordLen;
    if (end > data.length) break;
    const body = data
      .subarray(spaceIdx + 1, end - (data[end - 1] === 0x0a ? 1 : 0))
      .toString("utf8");
    const eqIdx = body.indexOf("=");
    if (eqIdx > 0) {
      out[body.slice(0, eqIdx)] = body.slice(eqIdx + 1);
    }
    offset = end;
  }
  return out;
}

function isZeroBlock(block) {
  for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) {
    if (block[i] !== 0) return false;
  }
  return true;
}

export function normalizeSafeRelativePath(rawName) {
  if (typeof rawName !== "string") {
    throw new Error("Tar entry name must be a string");
  }
  let normalized = rawName.replaceAll("\\", "/");
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  normalized = normalized.replace(/\/+$/u, "");
  if (!normalized || normalized === ".") return "";
  if (normalized.startsWith("/") || /^[A-Za-z]:/u.test(normalized)) {
    throw new Error(`Unsafe absolute tar path: ${JSON.stringify(rawName)}`);
  }
  const parts = normalized.split("/");
  for (const part of parts) {
    if (!part || part === "." || part === "..") {
      throw new Error(`Unsafe tar path segment: ${JSON.stringify(rawName)}`);
    }
    for (let i = 0; i < part.length; i += 1) {
      const code = part.charCodeAt(i);
      if (code < 32 || code === 127) {
        throw new Error(`Unsafe tar path segment: ${JSON.stringify(rawName)}`);
      }
    }
  }
  return parts.join("/");
}

function isAppleDouble(relPath) {
  const base = relPath.slice(relPath.lastIndexOf("/") + 1);
  return base.startsWith("._") && base.length > 2;
}

/**
 * Streams a solid `.tar.zst` payload into `destDir` while optionally
 * verifying the compressed file's SHA-256 digest in the same read pass.
 */
export async function extractPayloadArchive({
  payloadPath,
  destDir,
  expectedSha256 = "",
  requiredFiles = [],
  onProgress = null,
} = {}) {
  if (!payloadPath || !existsSync(payloadPath)) {
    throw new Error(`Payload archive not found: ${payloadPath}`);
  }
  if (!destDir) {
    throw new Error("Destination directory is required");
  }
  const normalizedExpected = expectedSha256.trim().toLowerCase();
  if (normalizedExpected && !/^[0-9a-f]{64}$/u.test(normalizedExpected)) {
    throw new Error(`Invalid expected SHA-256 digest: ${expectedSha256}`);
  }

  const totalCompressedBytes = statSync(payloadPath).size;
  const resolvedDest = path.resolve(destDir);
  mkdirSync(resolvedDest, { recursive: true });
  const createdDirs = new Set([resolvedDest]);
  const ensureDir = (dirPath) => {
    if (createdDirs.has(dirPath)) return;
    mkdirSync(dirPath, { recursive: true });
    createdDirs.add(dirPath);
  };
  const resolveInsideDest = (relPath) => {
    const target = path.resolve(resolvedDest, ...relPath.split("/"));
    if (
      target !== resolvedDest &&
      !target.startsWith(`${resolvedDest}${path.sep}`)
    ) {
      throw new Error(`Tar entry escapes destination: ${relPath}`);
    }
    return target;
  };

  const hash = createHash("sha256");
  let readCompressedBytes = 0;
  let lastReportedBucket = -1;

  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      hash.update(buf);
      readCompressedBytes += buf.length;
      if (onProgress && totalCompressedBytes > 0) {
        const pct = Math.min(
          100,
          Math.floor((readCompressedBytes * 100) / totalCompressedBytes),
        );
        const bucket = Math.floor(pct / 20);
        if (bucket > lastReportedBucket) {
          lastReportedBucket = bucket;
          onProgress(pct);
        }
      }
      callback(null, buf);
    },
  });

  // Streaming tar state machine over arbitrary chunk boundaries.
  let state = "header";
  let headerBuf = Buffer.alloc(TAR_BLOCK_SIZE);
  let headerFilled = 0;
  let entryRemaining = 0;
  let entryPadding = 0;
  let currentFd = null;
  let metaChunks = [];
  let currentMetaKind = "";
  let paxGlobal = {};
  let paxNext = {};
  let gnuLongName = null;
  let extractedFiles = 0;
  let extractedBytes = 0;
  let finished = false;

  const closeCurrentFd = () => {
    if (currentFd !== null) {
      closeSync(currentFd);
      currentFd = null;
    }
  };

  const openEntryFromHeader = (block) => {
    if (isZeroBlock(block)) {
      finished = true;
      return;
    }
    const typeFlag = String.fromCharCode(block[156] || 0x30);
    const baseName = readCString(block, 0, 100);
    const prefix = readCString(block, 345, 155);
    let rawName = prefix ? `${prefix}/${baseName}` : baseName;
    let size = parseTarNumber(block, 124, 12);

    if (typeFlag === "x" || typeFlag === "g" || typeFlag === "L") {
      currentMetaKind = typeFlag;
      metaChunks = [];
      entryRemaining = size;
      entryPadding =
        (TAR_BLOCK_SIZE - (size % TAR_BLOCK_SIZE)) % TAR_BLOCK_SIZE;
      state = entryRemaining > 0 ? "meta" : entryPadding > 0 ? "pad" : "header";
      return;
    }

    const mergedPax = { ...paxGlobal, ...paxNext };
    paxNext = {};
    if (gnuLongName !== null) {
      rawName = gnuLongName;
      gnuLongName = null;
    }
    if (typeof mergedPax.path === "string" && mergedPax.path.length > 0) {
      rawName = mergedPax.path;
    }
    if (typeof mergedPax.size === "string" && mergedPax.size.length > 0) {
      const paxSize = Number.parseInt(mergedPax.size, 10);
      if (!Number.isSafeInteger(paxSize) || paxSize < 0) {
        throw new Error(`Invalid PAX size: ${mergedPax.size}`);
      }
      size = paxSize;
    }

    const relPath = normalizeSafeRelativePath(rawName);
    entryRemaining = size;
    entryPadding = (TAR_BLOCK_SIZE - (size % TAR_BLOCK_SIZE)) % TAR_BLOCK_SIZE;

    if (typeFlag === "5") {
      if (relPath) {
        ensureDir(resolveInsideDest(relPath));
      }
      state = entryRemaining > 0 ? "skip" : entryPadding > 0 ? "pad" : "header";
      return;
    }

    if (typeFlag !== "0" && typeFlag !== "\0") {
      throw new Error(
        `Unsupported tar entry type ${JSON.stringify(typeFlag)} for ${rawName}`,
      );
    }

    if (!relPath) {
      throw new Error(`Unsafe empty file entry: ${JSON.stringify(rawName)}`);
    }

    if (isAppleDouble(relPath)) {
      state = entryRemaining > 0 ? "skip" : entryPadding > 0 ? "pad" : "header";
      return;
    }

    extractedBytes += size;
    if (extractedBytes > MAX_EXTRACTED_BYTES) {
      throw new Error(
        `Payload exceeds extraction limit of ${MAX_EXTRACTED_BYTES} bytes`,
      );
    }

    const destPath = resolveInsideDest(relPath);
    ensureDir(path.dirname(destPath));
    currentFd = openSync(destPath, "w");
    extractedFiles += 1;

    if (entryRemaining === 0) {
      closeCurrentFd();
      state = entryPadding > 0 ? "pad" : "header";
    } else {
      state = "file";
    }
  };

  const finishMeta = () => {
    const payload = Buffer.concat(metaChunks);
    metaChunks = [];
    if (currentMetaKind === "x") {
      paxNext = { ...paxNext, ...parsePaxRecords(payload) };
    } else if (currentMetaKind === "g") {
      paxGlobal = { ...paxGlobal, ...parsePaxRecords(payload) };
    } else if (currentMetaKind === "L") {
      gnuLongName = readCString(payload, 0, payload.length);
    }
    currentMetaKind = "";
  };

  const sink = new Writable({
    write(chunk, _encoding, callback) {
      try {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        let offset = 0;
        while (offset < buf.length && !finished) {
          if (state === "header") {
            const take = Math.min(
              TAR_BLOCK_SIZE - headerFilled,
              buf.length - offset,
            );
            buf.copy(headerBuf, headerFilled, offset, offset + take);
            headerFilled += take;
            offset += take;
            if (headerFilled === TAR_BLOCK_SIZE) {
              headerFilled = 0;
              openEntryFromHeader(headerBuf);
            }
          } else if (state === "file") {
            const take = Math.min(entryRemaining, buf.length - offset);
            let written = 0;
            while (written < take) {
              written += writeSync(
                currentFd,
                buf,
                offset + written,
                take - written,
              );
            }
            offset += take;
            entryRemaining -= take;
            if (entryRemaining === 0) {
              closeCurrentFd();
              state = entryPadding > 0 ? "pad" : "header";
            }
          } else if (state === "meta") {
            const take = Math.min(entryRemaining, buf.length - offset);
            metaChunks.push(Buffer.from(buf.subarray(offset, offset + take)));
            offset += take;
            entryRemaining -= take;
            if (entryRemaining === 0) {
              finishMeta();
              state = entryPadding > 0 ? "pad" : "header";
            }
          } else if (state === "skip") {
            const take = Math.min(entryRemaining, buf.length - offset);
            offset += take;
            entryRemaining -= take;
            if (entryRemaining === 0) {
              state = entryPadding > 0 ? "pad" : "header";
            }
          } else if (state === "pad") {
            const take = Math.min(entryPadding, buf.length - offset);
            offset += take;
            entryPadding -= take;
            if (entryPadding === 0) {
              state = "header";
            }
          }
        }
        callback();
      } catch (error) {
        closeCurrentFd();
        callback(error);
      }
    },
    final(callback) {
      closeCurrentFd();
      if (state !== "header" || headerFilled !== 0) {
        callback(new Error("Truncated tar payload archive"));
        return;
      }
      callback();
    },
  });

  try {
    await pipeline(
      createReadStream(payloadPath, { highWaterMark: 1 << 20 }),
      meter,
      createZstdDecompress({
        params: {
          [zlibConstants.ZSTD_d_windowLogMax]: ZSTD_WINDOW_LOG_MAX,
        },
      }),
      sink,
    );
  } finally {
    closeCurrentFd();
  }

  const actualSha256 = hash.digest("hex");
  if (normalizedExpected && actualSha256 !== normalizedExpected) {
    throw new Error(
      `Payload SHA-256 mismatch: expected ${normalizedExpected}, got ${actualSha256}`,
    );
  }
  if (extractedFiles === 0) {
    throw new Error("Payload archive contained no files");
  }
  for (const rel of requiredFiles) {
    const full = resolveInsideDest(rel);
    if (!existsSync(full) || statSync(full).size <= 0) {
      throw new Error(`Extracted payload is missing non-empty ${rel}`);
    }
  }
  return {
    extractedFiles,
    extractedBytes,
    sha256: actualSha256,
  };
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const payloadPath =
    process.env.LINGERX_PAYLOAD_FILE?.trim() || process.argv[2] || "";
  const destDir =
    process.env.LINGERX_EXTRACT_DEST?.trim() || process.argv[3] || "";
  const expectedSha256 =
    process.env.LINGERX_PAYLOAD_SHA256?.trim() || process.argv[4] || "";
  const expectFileEnv = process.env.LINGERX_EXPECT_FILE?.trim();
  const requiredFiles =
    expectFileEnv !== undefined
      ? expectFileEnv
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : process.env.LINGERX_EXTRACT_DEST
        ? ["LingerX.exe"]
        : [];
  const started = Date.now();
  const result = await extractPayloadArchive({
    payloadPath,
    destDir,
    expectedSha256,
    requiredFiles,
    onProgress: (pct) => {
      console.log(`Extracting LingerX... ${pct}%`);
    },
  });
  const elapsedSec = ((Date.now() - started) / 1000).toFixed(1);
  console.log(
    `Extracted ${result.extractedFiles} files (${Math.round(result.extractedBytes / (1024 * 1024))} MB) in ${elapsedSec}s`,
  );
}
