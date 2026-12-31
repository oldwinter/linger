import fs from "node:fs/promises";
import path from "node:path";

import type { LocalModelsStorageActionResult } from "../shared/api.js";

const MAX_PATH_LENGTH = 4096;
const WINDOWS_DRIVE_ABSOLUTE = /^[A-Za-z]:[\\/]/;
const WINDOWS_UNC_ABSOLUTE =
  /^\\\\(?!\.{1,2}(?:[\\/]|$))(?!\?(?:[\\/]|$))[^\\/]+[\\/][^\\/]+/;
const WINDOWS_DEVICE_NAMESPACE_PREFIX = /^[\\/]{2}\.(?:[\\/]|$)/;
const WINDOWS_NT_OBJECT_PREFIX = /^\\\?\?[\\/]/;
const WINDOWS_EXTENDED_ANY_PREFIX = /^[\\/]{2}\?(?:[\\/]|$)/;
const WINDOWS_EXTENDED_DRIVE_PREFIX = /^[\\/]{2}\?[\\/](?=[A-Za-z]:[\\/])/;
const WINDOWS_EXTENDED_UNC_PREFIX =
  /^[\\/]{2}\?[\\/]unc[\\/](?!\.{1,2}(?:[\\/]|$))(?!\?(?:[\\/]|$))[^\\/]+[\\/][^\\/]+/i;
const WINDOWS_PREFIXED_UNC_RE = /^[\\/]{2}[.?][\\/]unc(?:[\\/]|$)/i;
const WINDOWS_DOUBLE_SEP_PREFIX = /^[\\/]{2}/;

export interface LocalModelsStorageFs {
  realpath(filePath: string): Promise<string>;
  stat(
    filePath: string,
  ): Promise<{ isDirectory(): boolean; isFile(): boolean }>;
}

export interface LocalModelsStorageHost {
  openFolder(): Promise<LocalModelsStorageActionResult>;
  revealPath(targetPath: string): Promise<LocalModelsStorageActionResult>;
}

export interface LocalModelsStorageOptions {
  readonly platform?: NodeJS.Platform;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly resolveBaseDir: () => string | undefined;
  readonly fs?: LocalModelsStorageFs;
  readonly openPath: (directoryPath: string) => Promise<string>;
  readonly openWithXdg?: (directoryPath: string) => Promise<void>;
  readonly showItemInFolder: (filePath: string) => void;
}

/**
 * Reports whether `platform` uses case-insensitive filesystem semantics by
 * default (Windows NTFS and macOS APFS).
 */
export function isCaseInsensitivePlatform(platform: NodeJS.Platform): boolean {
  return platform === "win32" || platform === "darwin";
}

/**
 * Reports whether `rawPath` targets a Win32 device or NT object namespace
 * (`\\.\...`, `//./...`, `\??\...`, or non-standard `\\?\...` targets such as
 * `\\?\GLOBALROOT\...`, `\\?\Volume{...}`, or raw volume `\\?\C:`). Standard
 * extended drive (`\\?\C:\...`) and extended UNC (`\\?\UNC\server\share...`)
 * filesystem paths return false.
 */
export function isWindowsDeviceNamespacePath(rawPath: string): boolean {
  if (
    WINDOWS_DEVICE_NAMESPACE_PREFIX.test(rawPath) ||
    WINDOWS_NT_OBJECT_PREFIX.test(rawPath)
  ) {
    return true;
  }
  if (WINDOWS_EXTENDED_ANY_PREFIX.test(rawPath)) {
    return (
      !WINDOWS_EXTENDED_DRIVE_PREFIX.test(rawPath) &&
      !WINDOWS_EXTENDED_UNC_PREFIX.test(rawPath)
    );
  }
  return false;
}

/**
 * Reports whether `rawPath` targets a Windows UNC network share
 * (`\\host\share`, `//host/share`, `\/host/share`, `/\host\share`,
 * `\\?\UNC\...`, `\\.\UNC\...`, `//?/UNC/...`, `//./UNC/...`,
 * case-insensitive) while returning false for local drive paths (including
 * `\\?\C:\...`) and non-UNC Win32 device namespace paths.
 */
export function isWindowsUncPath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed) return false;
  if (WINDOWS_PREFIXED_UNC_RE.test(trimmed)) {
    return true;
  }
  if (
    WINDOWS_EXTENDED_DRIVE_PREFIX.test(trimmed) ||
    isWindowsDeviceNamespacePath(trimmed)
  ) {
    return false;
  }
  const stripped = stripWindowsExtendedPrefix(trimmed);
  return (
    WINDOWS_DOUBLE_SEP_PREFIX.test(trimmed) ||
    WINDOWS_DOUBLE_SEP_PREFIX.test(stripped)
  );
}

/**
 * Strips valid Windows extended-length filesystem prefixes (`\\?\<drive>:\`,
 * `\\?\UNC\server\share`, and slash variants) that `realpath` can return,
 * because Explorer APIs reject extended prefixes. Win32 device namespace paths
 * are left untouched so callers reject them explicitly.
 */
export function stripWindowsExtendedPrefix(rawPath: string): string {
  if (WINDOWS_EXTENDED_UNC_PREFIX.test(rawPath)) {
    return `\\\\${rawPath.slice(8)}`;
  }
  if (WINDOWS_EXTENDED_DRIVE_PREFIX.test(rawPath)) {
    return rawPath.slice(4);
  }
  return rawPath;
}

/**
 * Normalizes a path for the given platform and strips Windows `\\?\` prefixes
 * so shell open/reveal APIs receive clean native separators.
 */
export function normalizePlatformPath(
  rawPath: string,
  platform: NodeJS.Platform,
): string {
  if (platform === "win32") {
    return path.win32.normalize(stripWindowsExtendedPrefix(rawPath));
  }
  return path.posix.normalize(rawPath);
}

/**
 * Reports whether `candidate` is a syntactically valid absolute path on
 * `platform`. On Windows, requires a drive root (`C:\...`) or UNC share
 * (`\\host\share\...`), rejecting drive-relative (`C:foo`) and root-relative
 * (`\foo`) paths.
 */
export function isAbsolutePlatformPath(
  candidate: string,
  platform: NodeJS.Platform,
): boolean {
  if (
    candidate.length === 0 ||
    candidate.length > MAX_PATH_LENGTH ||
    candidate.includes("\0")
  ) {
    return false;
  }
  if (platform === "win32") {
    if (isWindowsDeviceNamespacePath(candidate)) {
      return false;
    }
    const stripped = stripWindowsExtendedPrefix(candidate);
    return (
      WINDOWS_DRIVE_ABSOLUTE.test(stripped) ||
      WINDOWS_UNC_ABSOLUTE.test(stripped)
    );
  }
  return path.posix.isAbsolute(candidate);
}

/**
 * The path of canonical `targetReal` relative to canonical `rootReal` ("" for
 * the root itself), or undefined when it lies outside. Blocks `..` traversal,
 * prefix-sibling escapes (`models-evil`), Win32 device namespace paths, and
 * Windows cross-drive escapes while folding case on Windows and macOS APFS.
 */
function relativeToRoot(
  rootReal: string,
  targetReal: string,
  platform: NodeJS.Platform,
): string | undefined {
  if (
    platform === "win32" &&
    (isWindowsDeviceNamespacePath(rootReal) ||
      isWindowsDeviceNamespacePath(targetReal))
  ) {
    return undefined;
  }
  const normalizedRoot = normalizePlatformPath(rootReal, platform);
  const normalizedTarget = normalizePlatformPath(targetReal, platform);
  const platformPath = platform === "win32" ? path.win32 : path.posix;
  const compareRoot = isCaseInsensitivePlatform(platform)
    ? normalizedRoot.toLowerCase()
    : normalizedRoot;
  const compareTarget = isCaseInsensitivePlatform(platform)
    ? normalizedTarget.toLowerCase()
    : normalizedTarget;
  const rel = platformPath.relative(compareRoot, compareTarget);
  const outside =
    rel === ".." ||
    rel.startsWith(`..${platformPath.sep}`) ||
    platformPath.isAbsolute(rel);
  return outside ? undefined : rel;
}

/** Reports whether canonical `targetReal` lies at or beneath canonical `rootReal`. */
export function isPathWithinRoot(
  rootReal: string,
  targetReal: string,
  platform: NodeJS.Platform,
): boolean {
  return relativeToRoot(rootReal, targetReal, platform) !== undefined;
}

function isMissingPathError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Scoped main-process opener for local model weight storage. All actions are
 * pinned to `<baseDir>/models` (excluding `<baseDir>/engines` and
 * `<baseDir>/deployments`). `openPath` only ever receives the root itself;
 * every file or directory below it is revealed via `showItemInFolder`, so
 * nothing the renderer names is executed or launched.
 */
export class LocalModelsStorage implements LocalModelsStorageHost {
  readonly #platform: NodeJS.Platform;
  readonly #env: Readonly<Record<string, string | undefined>>;
  readonly #resolveBaseDir: () => string | undefined;
  readonly #fs: LocalModelsStorageFs;
  readonly #openPath: (directoryPath: string) => Promise<string>;
  readonly #openWithXdg: ((directoryPath: string) => Promise<void>) | undefined;
  readonly #showItemInFolder: (filePath: string) => void;

  constructor(options: LocalModelsStorageOptions) {
    this.#platform = options.platform ?? process.platform;
    this.#env = options.env ?? process.env;
    this.#resolveBaseDir = options.resolveBaseDir;
    this.#fs = options.fs ?? fs;
    this.#openPath = options.openPath;
    this.#openWithXdg = options.openWithXdg;
    this.#showItemInFolder = options.showItemInFolder;
  }

  async openFolder(): Promise<LocalModelsStorageActionResult> {
    const resolved = await this.#resolveCanonicalModelsRoot();
    if (!resolved.ok) return resolved.result;
    return this.#openVerifiedDirectory(resolved.cleanRoot);
  }

  async revealPath(
    targetPath: string,
  ): Promise<LocalModelsStorageActionResult> {
    if (
      typeof targetPath !== "string" ||
      !isAbsolutePlatformPath(targetPath, this.#platform)
    ) {
      return { ok: false, code: "INVALID_PATH" };
    }
    const resolved = await this.#resolveCanonicalModelsRoot();
    if (!resolved.ok) return resolved.result;
    if (
      this.#platform === "win32" &&
      isWindowsUncPath(targetPath) &&
      !isWindowsUncPath(resolved.rootReal)
    ) {
      return { ok: false, code: "OUTSIDE_ROOT" };
    }

    let targetReal: string;
    try {
      targetReal = await this.#fs.realpath(targetPath);
    } catch (error) {
      if (isMissingPathError(error)) {
        return { ok: false, code: "NOT_FOUND" };
      }
      return { ok: false, code: "OPEN_FAILED", message: errorMessage(error) };
    }

    const rel = relativeToRoot(resolved.rootReal, targetReal, this.#platform);
    if (rel === undefined) {
      return { ok: false, code: "OUTSIDE_ROOT" };
    }

    let targetStat: { isDirectory(): boolean; isFile(): boolean };
    try {
      targetStat = await this.#fs.stat(targetReal);
    } catch (error) {
      if (isMissingPathError(error)) {
        return { ok: false, code: "NOT_FOUND" };
      }
      return { ok: false, code: "OPEN_FAILED", message: errorMessage(error) };
    }

    const cleanTarget = normalizePlatformPath(targetReal, this.#platform);
    // Only the root itself is opened; anything below it, including a
    // directory such as a macOS .app bundle that openPath would launch, is
    // revealed in its parent folder instead.
    if (targetStat.isDirectory() && rel === "") {
      return this.#openVerifiedDirectory(resolved.cleanRoot);
    }
    if (targetStat.isFile() || targetStat.isDirectory()) {
      return this.#revealInFolder(cleanTarget);
    }
    return { ok: false, code: "INVALID_PATH" };
  }

  async #resolveCanonicalModelsRoot(): Promise<
    | {
        readonly ok: true;
        readonly rootReal: string;
        readonly cleanRoot: string;
      }
    | { readonly ok: false; readonly result: LocalModelsStorageActionResult }
  > {
    const baseDir = this.#resolveBaseDir();
    if (!baseDir || !isAbsolutePlatformPath(baseDir, this.#platform)) {
      return { ok: false, result: { ok: false, code: "NOT_AVAILABLE" } };
    }
    const platformPath = this.#platform === "win32" ? path.win32 : path.posix;
    const modelsRoot = platformPath.join(baseDir, "models");
    let rootReal: string;
    try {
      rootReal = await this.#fs.realpath(modelsRoot);
    } catch (error) {
      if (isMissingPathError(error)) {
        return { ok: false, result: { ok: false, code: "NOT_FOUND" } };
      }
      return {
        ok: false,
        result: {
          ok: false,
          code: "OPEN_FAILED",
          message: errorMessage(error),
        },
      };
    }
    try {
      const rootStat = await this.#fs.stat(rootReal);
      if (!rootStat.isDirectory()) {
        return { ok: false, result: { ok: false, code: "NOT_FOUND" } };
      }
    } catch (error) {
      if (isMissingPathError(error)) {
        return { ok: false, result: { ok: false, code: "NOT_FOUND" } };
      }
      return {
        ok: false,
        result: {
          ok: false,
          code: "OPEN_FAILED",
          message: errorMessage(error),
        },
      };
    }
    return {
      ok: true,
      rootReal,
      cleanRoot: normalizePlatformPath(rootReal, this.#platform),
    };
  }

  #hasLinuxDisplay(): boolean {
    return Boolean(this.#env.DISPLAY || this.#env.WAYLAND_DISPLAY);
  }

  async #openVerifiedDirectory(
    cleanDirectory: string,
  ): Promise<LocalModelsStorageActionResult> {
    if (this.#platform === "linux") {
      if (!this.#hasLinuxDisplay()) {
        return {
          ok: false,
          code: "OPEN_FAILED",
          message: "No graphical desktop session is available.",
        };
      }
      if (this.#openWithXdg) {
        try {
          await this.#openWithXdg(cleanDirectory);
          return { ok: true };
        } catch (error) {
          return {
            ok: false,
            code: "OPEN_FAILED",
            message: errorMessage(error),
          };
        }
      }
    }
    try {
      const failure = await this.#openPath(cleanDirectory);
      if (failure) {
        return { ok: false, code: "OPEN_FAILED", message: failure };
      }
      return { ok: true };
    } catch (error) {
      return { ok: false, code: "OPEN_FAILED", message: errorMessage(error) };
    }
  }

  #revealInFolder(cleanTarget: string): LocalModelsStorageActionResult {
    if (this.#platform === "linux" && !this.#hasLinuxDisplay()) {
      return {
        ok: false,
        code: "OPEN_FAILED",
        message: "No graphical desktop session is available.",
      };
    }
    try {
      this.#showItemInFolder(cleanTarget);
      return { ok: true };
    } catch (error) {
      return { ok: false, code: "OPEN_FAILED", message: errorMessage(error) };
    }
  }
}
