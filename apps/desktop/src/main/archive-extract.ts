import { execFile, spawn } from "node:child_process";
import { createReadStream, existsSync } from "node:fs";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import {
  constants as zlibConstants,
  createZstdDecompress,
  type ZstdDecompress,
} from "node:zlib";

import {
  archivePackageFor,
  isSafeReleaseDownloadPath,
  packageFor,
  type UpdateManifest,
  type UpdatePackage,
} from "./update-manifest.js";

const execFileAsync = promisify(execFile);

/**
 * Matches the `--long=27` (128 MiB) window log used by Wave 2A solid `.tar.zst`
 * desktop update archives and V2 app bundles.
 */
export const ZSTD_WINDOW_LOG_MAX = 27;

const MAX_TAR_LISTING_BYTES = 32 * 1024 * 1024;

export function createDesktopZstdDecompress(): ZstdDecompress {
  return createZstdDecompress({
    params: { [zlibConstants.ZSTD_d_windowLogMax]: ZSTD_WINDOW_LOG_MAX },
  });
}

export function isZstdTarArchive(archivePath: string): boolean {
  const lower = path.basename(archivePath).toLowerCase();
  return lower.endsWith(".tar.zst") || lower.endsWith(".tzst");
}

export function zstPackageFor(
  manifest: UpdateManifest,
  platform: string,
  arch: string,
): UpdatePackage | undefined {
  const key = `${platform}-${arch}-zst`;
  return Object.hasOwn(manifest.packages, key)
    ? manifest.packages[key]
    : undefined;
}

/**
 * Extracts a cross-tag `.tar.zst` core update package from Plan A manifests'
 * `components[id="core"].targets["<platform>-<arch>"]` (for example hosted on
 * `packs-v<version>` while `packages` keeps `.tar.gz` on `v<version>` for
 * older `v0.5.0`-`v0.8.0` auto-updaters).
 */
export function coreComponentZstPackageFor(
  manifest: UpdateManifest,
  platform: string,
  arch: string,
): UpdatePackage | undefined {
  const components = manifest.components;
  if (!components || components.length === 0) return undefined;
  const core = components.find((entry) => entry.id === "core");
  const targets = core?.targets;
  const key = `${platform}-${arch}`;
  if (!targets || !Object.hasOwn(targets, key)) return undefined;
  const spec = targets[key];
  if (!spec || !isSafeReleaseDownloadPath(spec.url)) return undefined;
  const file = spec.url.slice(spec.url.lastIndexOf("/") + 1);
  if (!file || (!isZstdTarArchive(file) && spec.format !== "tar.zst")) {
    return undefined;
  }
  return {
    file,
    url: spec.url,
    sha256: spec.sha256,
    size: spec.sizeBytes,
  };
}

export interface SelectedUpdatePackage {
  readonly selectedPkg: UpdatePackage | undefined;
  readonly archivePkg: UpdatePackage | undefined;
}

/**
 * Selects the preferred update package for this install layout while preserving
 * full backward compatibility with legacy Schema 2 manifests:
 * - Windows setup installs prefer `win32-x64-archive` (portable zip) over `win32-x64`.
 * - macOS app bundles prefer `darwin-<arch>-zst`, then Plan A `components[core]` `.tar.zst`,
 *   falling back to `darwin-<arch>` (`.app.tar.gz`).
 * - Download-only installs (Linux / portable Windows) prefer `<target>-zst`, then
 *   Plan A `components[core]` `.tar.zst`, falling back to `<target>`.
 */
export function selectUpdatePackage(
  manifest: UpdateManifest,
  installKind: "app-bundle" | "windows-setup" | "download",
  platform: string,
  arch: string,
  hasInstallDir = false,
): SelectedUpdatePackage {
  const basePkg = packageFor(manifest, platform, arch);
  if (installKind === "windows-setup" && hasInstallDir) {
    const archivePkg = archivePackageFor(manifest, platform, arch);
    return { selectedPkg: archivePkg ?? basePkg, archivePkg };
  }
  return {
    selectedPkg:
      zstPackageFor(manifest, platform, arch) ??
      coreComponentZstPackageFor(manifest, platform, arch) ??
      basePkg,
    archivePkg: undefined,
  };
}

/**
 * Checks whether any `nativeSources` entry in `distribution.json` or
 * `LINGER_NATIVE_DEPENDENCIES_JSON` covers `target`, supporting flattened
 * `directory` bundles, legacy bundled `.tar.gz`/`.tar.zst` files, and remote URLs.
 */
export function nativeSourceAvailable(
  sources: unknown,
  target: string,
  installerDirectory: string,
): boolean {
  if (!Array.isArray(sources)) return false;
  return sources.some((source) => {
    const value = source as {
      target?: unknown;
      directory?: unknown;
      file?: unknown;
    } | null;
    if (value?.target !== target) return false;
    if (typeof value.directory === "string") {
      if (existsSync(path.resolve(installerDirectory, value.directory))) {
        return true;
      }
      return (
        typeof value.file === "string" &&
        existsSync(path.resolve(installerDirectory, value.file))
      );
    }
    return (
      value.file === undefined ||
      (typeof value.file === "string" &&
        existsSync(path.resolve(installerDirectory, value.file)))
    );
  });
}

function tarCLocaleEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    LC_ALL: "C",
    LANG: "C",
    LANGUAGE: "",
  };
}

function runTarWithZstdStdin(
  tarBin: string,
  args: readonly string[],
  archivePath: string,
  options: { collectStdout: boolean; maxStdoutBytes?: number },
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const child = spawn(tarBin, [...args], {
      env: tarCLocaleEnv(),
      stdio: ["pipe", options.collectStdout ? "pipe" : "ignore", "pipe"],
      windowsHide: true,
    });
    const source = createReadStream(archivePath);
    const decompressor = createDesktopZstdDecompress();
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let settled = false;
    let streamError: Error | undefined;

    const cleanupStreams = (): void => {
      if (!source.destroyed) source.destroy();
      if (!decompressor.destroyed) decompressor.destroy();
    };

    const fail = (error: unknown): void => {
      if (settled) return;
      settled = true;
      cleanupStreams();
      if (
        !child.killed &&
        child.exitCode === null &&
        child.signalCode === null
      ) {
        child.kill();
      }
      reject(error instanceof Error ? error : new Error(String(error)));
    };

    const maxBytes = options.maxStdoutBytes ?? MAX_TAR_LISTING_BYTES;
    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxBytes) {
        fail(new Error("Update archive listing exceeded maximum buffer size"));
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrChunks.length < 32) stderrChunks.push(chunk);
    });
    source.on("error", (error) => {
      streamError = error;
      fail(error);
    });
    decompressor.on("error", (error) => {
      streamError = error;
      fail(error);
    });
    const stdin = child.stdin;
    if (!stdin) {
      fail(new Error(`Failed to open stdin for ${tarBin}`));
      return;
    }
    stdin.on("error", (error: NodeJS.ErrnoException) => {
      // tar may close stdin right after reading trailing zero blocks.
      if (error.code === "EPIPE" || error.code === "ERR_STREAM_DESTROYED") {
        cleanupStreams();
        return;
      }
      fail(error);
    });
    child.once("error", fail);
    child.once("close", (code, signal) => {
      cleanupStreams();
      if (settled) return;
      if (streamError) {
        settled = true;
        reject(streamError);
        return;
      }
      if (code !== 0 || signal) {
        const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
        settled = true;
        reject(
          new Error(
            `${tarBin} exited with ${signal ? `signal ${signal}` : `code ${String(code)}`}${stderr ? `: ${stderr}` : ""}`,
          ),
        );
        return;
      }
      settled = true;
      resolve(Buffer.concat(stdoutChunks).toString("utf8"));
    });

    source.pipe(decompressor).pipe(stdin);
  });
}

export interface ExtractMacUpdateArchiveOptions {
  readonly validateListing: (listing: string, destinationDir: string) => void;
  readonly createError?: (message: string) => Error;
  readonly tarBin?: string;
}

/**
 * Validates and extracts a macOS `.app.tar.zst` or `.app.tar.gz` update archive
 * via `/usr/bin/tar` so symlinks, permissions, and Mach-O code signatures stay
 * intact. For `.tar.zst`, decompresses in-process via Node's built-in zlib so
 * stock macOS needs no external `zstd` binary.
 */
export async function extractMacUpdateArchive(
  archive: string,
  directory: string,
  options: ExtractMacUpdateArchiveOptions,
): Promise<void> {
  const tarBin = options.tarBin ?? "/usr/bin/tar";
  const makeError =
    options.createError ?? ((message: string) => new Error(message));
  const resolvedArchive = path.resolve(archive);
  const resolvedDirectory = path.resolve(directory);
  const archiveInfo = await lstat(resolvedArchive).catch(() => undefined);
  if (!archiveInfo || archiveInfo.isSymbolicLink() || !archiveInfo.isFile()) {
    throw makeError("Update archive is missing or not a regular file");
  }

  if (isZstdTarArchive(resolvedArchive)) {
    const listing = await runTarWithZstdStdin(
      tarBin,
      ["-tvf", "-"],
      resolvedArchive,
      { collectStdout: true, maxStdoutBytes: MAX_TAR_LISTING_BYTES },
    );
    options.validateListing(listing, resolvedDirectory);
    await runTarWithZstdStdin(
      tarBin,
      [
        "--no-same-owner",
        "--no-same-permissions",
        "-xf",
        "-",
        "-C",
        resolvedDirectory,
      ],
      resolvedArchive,
      { collectStdout: false },
    );
    return;
  }

  const { stdout } = await execFileAsync(tarBin, ["-tvzf", resolvedArchive], {
    env: tarCLocaleEnv(),
    maxBuffer: MAX_TAR_LISTING_BYTES,
    windowsHide: true,
  });
  options.validateListing(String(stdout ?? ""), resolvedDirectory);
  await execFileAsync(
    tarBin,
    [
      "--no-same-owner",
      "--no-same-permissions",
      "-xzf",
      resolvedArchive,
      "-C",
      resolvedDirectory,
    ],
    { windowsHide: true },
  );
}
