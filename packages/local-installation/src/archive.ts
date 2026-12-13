import { createReadStream } from "node:fs";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  constants as zlibConstants,
  createGunzip,
  createZstdDecompress,
} from "node:zlib";
import { isWindowsReservedName } from "@linger/service-kit";
import { x as extractTar, type ReadEntry } from "tar";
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

const ALLOWED_TAR_ENTRY_TYPES = new Set([
  "File",
  "OldFile",
  "ContiguousFile",
  "Directory",
  "SymbolicLink",
  "Link",
]);

function hasTarControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function isAppleDoubleTarEntry(
  entry: ReadEntry,
  strippedParts: readonly string[],
): boolean {
  if (
    entry.type !== "File" &&
    entry.type !== "OldFile" &&
    entry.type !== "ContiguousFile"
  ) {
    return false;
  }
  const leaf = strippedParts[strippedParts.length - 1];
  return Boolean(leaf && leaf.startsWith("._"));
}

function tarStrippedParts(rawPath: string, strip: number): string[] {
  return rawPath
    .replace(/\\/g, "/")
    .split("/")
    .filter((part) => part.length > 0 && part !== ".")
    .slice(strip);
}

function validateTarEntry(
  entry: ReadEntry,
  resolvedDest: string,
  strip: number,
): Error | undefined {
  if (!ALLOWED_TAR_ENTRY_TYPES.has(entry.type)) {
    return new Error(
      `Unsupported tar archive entry type rejected: ${entry.type}`,
    );
  }
  const rawPath = entry.path;
  if (!rawPath || hasTarControlChar(rawPath)) {
    return new Error(`Unsafe tar archive entry rejected: ${rawPath}`);
  }
  const normalized = rawPath.replace(/\\/g, "/");
  const segments = normalized.split("/");
  if (
    normalized.startsWith("/") ||
    /^[A-Za-z]:/.test(normalized) ||
    segments.includes("..")
  ) {
    return new Error(`Unsafe tar archive entry rejected: ${rawPath}`);
  }

  const strippedParts = segments
    .filter((part) => part.length > 0 && part !== ".")
    .slice(strip);
  const appleDouble = isAppleDoubleTarEntry(entry, strippedParts);
  const partsToValidate = appleDouble
    ? strippedParts.slice(0, -1)
    : strippedParts;
  const leaf = strippedParts[strippedParts.length - 1];
  if (
    partsToValidate.some(
      (part) =>
        part.includes(":") || /[. ]$/.test(part) || isWindowsReservedName(part),
    ) ||
    (appleDouble &&
      leaf !== undefined &&
      (leaf.includes(":") || leaf.endsWith(" ")))
  ) {
    return new Error(`Unsafe tar archive entry rejected: ${rawPath}`);
  }
  const entryTarget = path.resolve(resolvedDest, ...strippedParts);
  const entryRel = path.relative(resolvedDest, entryTarget);
  if (entryRel.startsWith("..") || path.isAbsolute(entryRel)) {
    return new Error(
      `Unsafe tar archive entry escapes destination: ${rawPath}`,
    );
  }

  if (entry.type === "SymbolicLink" || entry.type === "Link") {
    const linkpath = entry.linkpath;
    if (!linkpath || hasTarControlChar(linkpath)) {
      return new Error(`Unsafe tar link entry rejected: ${rawPath}`);
    }
    const normalizedLink = linkpath.replace(/\\/g, "/");
    if (normalizedLink.startsWith("/") || /^[A-Za-z]:/.test(normalizedLink)) {
      return new Error(
        `Unsafe absolute tar link target rejected: ${rawPath} -> ${linkpath}`,
      );
    }
    const resolvedLinkTarget =
      entry.type === "SymbolicLink"
        ? path.resolve(path.dirname(entryTarget), normalizedLink)
        : path.resolve(
            resolvedDest,
            ...normalizedLink
              .split("/")
              .filter((part) => part.length > 0 && part !== ".")
              .slice(strip),
          );
    const linkRel = path.relative(resolvedDest, resolvedLinkTarget);
    if (linkRel.startsWith("..") || path.isAbsolute(linkRel)) {
      return new Error(
        `Unsafe tar link target escapes destination: ${rawPath} -> ${linkpath}`,
      );
    }
  }
  return undefined;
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
 * Windows images or for streaming verified V2 `.tar.zst` bundles without a
 * system `tar` dependency or 1 MB listing buffer limit. Rejects absolute paths,
 * `..` traversal, and symlink/hardlink targets escaping `directory`.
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
  const resolvedDest = path.resolve(directory);
  const lower = path.basename(file).toLowerCase();
  if (lower.endsWith(".zip")) {
    await extractZip(
      file,
      resolvedDest,
      () => {
        signal?.throwIfAborted();
        return true;
      },
      { strip, signal, maxBytes, maxEntryBytes, maxEntries },
    );
    return;
  }
  const createTarPipeline = () => {
    let entries = 0;
    let extractedBytes = 0;
    let validationError: Error | undefined;
    let limitError: Error | undefined;
    const limiter = createByteLimiter(
      () => maxBytes + entries * 1024 + TAR_OVERHEAD_BYTES,
    );
    const failValidation = (err: Error): void => {
      if (!validationError) {
        validationError = err;
      }
      limiter.destroy(err);
      extractor.abort(err);
    };
    const extractor = extractTar({
      cwd: resolvedDest,
      strip,
      strict: true,
      preservePaths: false,
      onReadEntry: (entry) => {
        if (validationError) return;
        const err = validateTarEntry(entry, resolvedDest, strip);
        if (err) {
          failValidation(err);
        }
      },
      filter: (entryPath, entry) => {
        if (validationError || limitError) return false;
        if ("type" in entry) {
          // Validate before any AppleDouble filter return so adversarial
          // AppleDouble paths (traversal, reserved parents, colons, trailing
          // spaces) fail closed instead of bypassing onReadEntry.
          const err = validateTarEntry(entry, resolvedDest, strip);
          if (err) {
            failValidation(err);
            return false;
          }
        }
        entries += 1;
        const size =
          "size" in entry && typeof entry.size === "number" ? entry.size : 0;
        if (!Number.isFinite(size) || size < 0) {
          limitError = new Error("Archive exceeds extraction limit.");
          limiter.destroy(limitError);
          return false;
        }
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
        if (
          "type" in entry &&
          isAppleDoubleTarEntry(
            entry,
            tarStrippedParts(
              "path" in entry && typeof entry.path === "string"
                ? entry.path
                : entryPath,
              strip,
            ),
          )
        ) {
          return false;
        }
        return !limitError;
      },
    });
    return {
      extractor,
      limiter,
      throwIfInvalid: () => {
        if (validationError) throw validationError;
        if (limitError) throw limitError;
      },
    };
  };
  if (lower.endsWith(".tar.zst") || lower.endsWith(".tzst")) {
    const { extractor, limiter, throwIfInvalid } = createTarPipeline();
    try {
      await pipeline(
        createReadStream(file, { signal }),
        createZstdDecompress({
          params: { [zlibConstants.ZSTD_d_windowLogMax]: 27 },
        }),
        limiter,
        extractor,
        { signal },
      );
    } catch (error) {
      throwIfInvalid();
      throw error;
    }
    throwIfInvalid();
    return;
  }
  if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz")) {
    const { extractor, limiter, throwIfInvalid } = createTarPipeline();
    try {
      await pipeline(
        createReadStream(file, { signal }),
        createGunzip(),
        limiter,
        extractor,
        { signal },
      );
    } catch (error) {
      throwIfInvalid();
      throw error;
    }
    throwIfInvalid();
    return;
  }
  if (lower.endsWith(".tar")) {
    const { extractor, limiter, throwIfInvalid } = createTarPipeline();
    try {
      await pipeline(createReadStream(file, { signal }), limiter, extractor, {
        signal,
      });
    } catch (error) {
      throwIfInvalid();
      throw error;
    }
    throwIfInvalid();
    return;
  }
  throw new Error(`Unsupported archive format: ${path.basename(file)}`);
}
