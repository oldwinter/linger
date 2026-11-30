import { createReadStream } from "node:fs";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip, createZstdDecompress } from "node:zlib";
import { x as extractTar } from "tar";
import {
  DEFAULT_MAX_ZIP_BYTES,
  DEFAULT_MAX_ZIP_ENTRIES,
  DEFAULT_MAX_ZIP_ENTRY_BYTES,
  extractZip,
} from "./zip.js";

export interface ExtractArchiveFallbackOptions {
  strip?: number;
  signal?: AbortSignal;
  maxBytes?: number;
  maxEntryBytes?: number;
  maxEntries?: number;
}

const TAR_OVERHEAD_BYTES = 65_536;

function createByteLimiter(getMaxBytes: () => number): Transform {
  let seen = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      seen += chunk.length;
      if (seen > getMaxBytes()) {
        callback(new Error("Archive exceeds extraction limit."));
        return;
      }
      callback(null, chunk);
    },
  });
}

// Windows' built-in bsdtar accepts drive-letter paths (C:\...), whereas MSYS
// GNU tar earlier on PATH (Git Bash) treats "C:" as a remote host name.
export function tarCommand(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (platform !== "win32") return "tar";
  const systemRoot =
    env.SystemRoot?.trim() || env.windir?.trim() || "C:\\Windows";
  return path.win32.join(systemRoot, "System32", "tar.exe");
}

/**
 * Pure-Node fallback extractor used when system tar.exe is absent on stripped
 * Windows images. Supports verified .zip, .tar, .tar.gz/.tgz, and .tar.zst.
 */
export async function extractArchiveFallback(
  file: string,
  directory: string,
  options: ExtractArchiveFallbackOptions = {},
): Promise<void> {
  const {
    strip = 0,
    signal,
    maxBytes = DEFAULT_MAX_ZIP_BYTES,
    maxEntryBytes = DEFAULT_MAX_ZIP_ENTRY_BYTES,
    maxEntries = DEFAULT_MAX_ZIP_ENTRIES,
  } = options;
  signal?.throwIfAborted();
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1)
    throw new Error("Invalid archive byte limit.");
  if (!Number.isSafeInteger(maxEntryBytes) || maxEntryBytes < 1)
    throw new Error("Invalid archive entry byte limit.");
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1)
    throw new Error("Invalid archive entry limit.");
  const lower = path.basename(file).toLowerCase();
  if (lower.endsWith(".zip")) {
    await extractZip(
      file,
      directory,
      () => {
        signal?.throwIfAborted();
        return true;
      },
      { strip, maxBytes, maxEntryBytes, maxEntries },
    );
    return;
  }
  const createTarPipeline = () => {
    let entries = 0;
    let extractedBytes = 0;
    let limitError: Error | undefined;
    const limiter = createByteLimiter(
      () => maxBytes + entries * 1024 + TAR_OVERHEAD_BYTES,
    );
    const extractor = extractTar({
      cwd: directory,
      strip,
      strict: true,
      filter: (_entryPath, entry) => {
        entries += 1;
        const size =
          "size" in entry && typeof entry.size === "number" ? entry.size : 0;
        extractedBytes += size;
        if (
          entries > maxEntries ||
          size > maxEntryBytes ||
          extractedBytes > maxBytes
        ) {
          limitError = new Error("Archive exceeds extraction limit.");
          limiter.destroy(limitError);
          return false;
        }
        return !limitError;
      },
    });
    return { extractor, limiter, getLimitError: () => limitError };
  };
  if (lower.endsWith(".tar.zst") || lower.endsWith(".tzst")) {
    const { extractor, limiter, getLimitError } = createTarPipeline();
    await pipeline(
      createReadStream(file, { signal }),
      createZstdDecompress(),
      limiter,
      extractor,
      { signal },
    );
    const limitError = getLimitError();
    if (limitError) throw limitError;
    return;
  }
  if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz")) {
    const { extractor, limiter, getLimitError } = createTarPipeline();
    await pipeline(
      createReadStream(file, { signal }),
      createGunzip(),
      limiter,
      extractor,
      { signal },
    );
    const limitError = getLimitError();
    if (limitError) throw limitError;
    return;
  }
  if (lower.endsWith(".tar")) {
    const { extractor, limiter, getLimitError } = createTarPipeline();
    await pipeline(createReadStream(file, { signal }), limiter, extractor, {
      signal,
    });
    const limitError = getLimitError();
    if (limitError) throw limitError;
    return;
  }
  throw new Error(`Unsupported archive format: ${path.basename(file)}`);
}
