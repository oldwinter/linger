import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  isCanonicalPathStrictlyInsideRoot,
  pinParentDirSync,
  verifyConfinedRegularFileSync,
  type PinnedParentDir,
} from "../confined-file-io.js";
import { hasAsciiControlChars } from "./voice-hardening-lingerx.js";

export const VOICE_RUNTIME_PACKAGE = "@linger/voice-runtime";
export const VOICE_RUNTIME_WORKER_SPECIFIER = "@linger/voice-runtime/worker";

export type VoiceRuntimeSource = "package" | "env_dir" | "optional_pack";

export interface ResolvedVoiceRuntime {
  /** Absolute path to the voice worker entrypoint (`.js` or `.ts`). */
  readonly workerEntry: string;
  /** Where the entrypoint was located. */
  readonly source: VoiceRuntimeSource;
  /**
   * Optional `@linger/voice-runtime` package directory forwarded as
   * `LINGER_VOICE_RUNTIME_DIR` when resolved from an explicit directory or
   * installed optional capability pack.
   */
  readonly voiceRuntimeDir?: string;
  /**
   * Optional `node_modules` overlay directory from an installed optional pack,
   * added to child `NODE_PATH` so CJS/createRequire lookups find co-packaged
   * voice dependencies (`@livekit/*`, `sharp`).
   */
  readonly extraNodePath?: string;
}

export interface ResolveVoiceRuntimeOptions {
  /** Override `import.meta.resolve` (for tests). */
  readonly resolveSpecifier?: (specifier: string) => string;
  /** Override `fs.existsSync` (for tests). */
  readonly fileExists?: (filePath: string) => boolean;
  /** Override `os.homedir()` (for tests). */
  readonly homeDir?: string;
}

const NON_RETRYABLE_MODULE_ERROR_CODES: ReadonlySet<string> = new Set([
  "ERR_MODULE_NOT_FOUND",
  "MODULE_NOT_FOUND",
  "ERR_PACKAGE_PATH_NOT_EXPORTED",
]);

/**
 * Returns the structured Node.js module-resolution error code when an error
 * (or its `.cause` chain) represents a permanent missing-module failure that
 * backoff retries cannot heal.
 */
export function nonRetryableVoiceWorkerErrorCode(
  error: unknown,
): string | undefined {
  const queue: unknown[] = [error];
  const visited = new Set<unknown>();
  let inspected = 0;
  while (queue.length > 0 && inspected < 16) {
    const current = queue.shift();
    if (
      current === null ||
      current === undefined ||
      typeof current !== "object" ||
      visited.has(current)
    ) {
      continue;
    }
    visited.add(current);
    inspected += 1;
    const record = current as {
      code?: unknown;
      cause?: unknown;
      errors?: unknown;
    };
    if (
      typeof record.code === "string" &&
      NON_RETRYABLE_MODULE_ERROR_CODES.has(record.code)
    ) {
      return record.code;
    }
    if (record.cause !== undefined) {
      queue.push(record.cause);
    }
    if (Array.isArray(record.errors)) {
      for (const nested of record.errors) {
        queue.push(nested);
      }
    }
  }
  return undefined;
}

/** Whether `error` is a permanent missing-module error that must halt retries. */
export function isNonRetryableVoiceWorkerError(error: unknown): boolean {
  return nonRetryableVoiceWorkerErrorCode(error) !== undefined;
}

function safeTrimmedEnvPath(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed || hasAsciiControlChars(trimmed)) return undefined;
  return trimmed;
}

function candidateOptionalVoicePackDirs(
  env: NodeJS.ProcessEnv,
  resolveHomeDir: () => string | undefined,
): string[] {
  const dirs: string[] = [];
  const pushUnique = (dir: string) => {
    const resolved = path.resolve(dir);
    if (!dirs.includes(resolved)) dirs.push(resolved);
  };
  const explicitPacksDir = safeTrimmedEnvPath(env.LINGER_OPTIONAL_PACKS_DIR);
  const installExtensionsDir = safeTrimmedEnvPath(
    env.LINGER_INSTALL_EXTENSIONS_DIR,
  );
  if (explicitPacksDir) {
    pushUnique(path.join(explicitPacksDir, "voice"));
    if (installExtensionsDir) {
      pushUnique(path.join(installExtensionsDir, "voice"));
    }
    return dirs;
  }
  if (installExtensionsDir) {
    pushUnique(path.join(installExtensionsDir, "voice"));
  }
  const lingerHome = safeTrimmedEnvPath(env.LINGER_HOME);
  if (lingerHome) {
    pushUnique(path.join(lingerHome, "optional-packs", "voice"));
    pushUnique(path.join(lingerHome, "extensions", "voice"));
    return dirs;
  }
  const homeDir = resolveHomeDir();
  if (homeDir) {
    pushUnique(path.join(homeDir, ".lingerx", "optional-packs", "voice"));
    pushUnique(path.join(homeDir, ".lingerx", "extensions", "voice"));
  }
  return dirs;
}

function defaultIsConfinedRegularFile(
  filePath: string,
  confinedRoot?: PinnedParentDir,
): boolean {
  if (!filePath || hasAsciiControlChars(filePath)) return false;
  try {
    verifyConfinedRegularFileSync(filePath, {
      allowEmpty: true,
      label: "Voice runtime entrypoint",
      ...(confinedRoot ? { confinedRoot } : {}),
    });
    return true;
  } catch {
    return false;
  }
}

function defaultIsConfinedDirectory(
  dirPath: string,
  confinedRoot: PinnedParentDir,
): boolean {
  if (!dirPath || hasAsciiControlChars(dirPath)) return false;
  try {
    const pinned = pinParentDirSync(dirPath, "Voice optional pack directory");
    return isCanonicalPathStrictlyInsideRoot(
      confinedRoot.canonicalPath,
      pinned.canonicalPath,
    );
  } catch {
    return false;
  }
}

function tryPinVoiceRootDir(
  dirPath: string,
  label: string,
): PinnedParentDir | undefined {
  if (!dirPath || hasAsciiControlChars(dirPath)) return undefined;
  try {
    return pinParentDirSync(dirPath, label);
  } catch {
    return undefined;
  }
}

/**
 * Probes whether `@linger/voice-runtime` is installed and resolvable from:
 * 1. Standard ESM resolution (`import.meta.resolve("@linger/voice-runtime/worker")`),
 *    which covers dev workspaces, Docker images, `offline-full` installers, and
 *    V2 bundles wired via `v2-esm-resolve.mjs`.
 * 2. Explicit `LINGER_VOICE_RUNTIME_DIR` (`<dir>/dist/main.js`).
 * 3. Wave 2B optional `voice` capability pack overlays (`<packsRoot>/voice/`).
 *
 * Returns `undefined` when absent (e.g. a Slim install before the optional
 * voice pack is installed) without throwing.
 */
export function resolveVoiceRuntime(
  env: NodeJS.ProcessEnv = process.env,
  options: ResolveVoiceRuntimeOptions = {},
): ResolvedVoiceRuntime | undefined {
  const resolveSpecifier =
    options.resolveSpecifier ?? ((spec: string) => import.meta.resolve(spec));
  const checkEntryFile = (
    filePath: string,
    confinedRoot?: PinnedParentDir,
  ): boolean => {
    if (!filePath || hasAsciiControlChars(filePath)) return false;
    if (options.fileExists) {
      try {
        return options.fileExists(filePath);
      } catch {
        return false;
      }
    }
    return defaultIsConfinedRegularFile(filePath, confinedRoot);
  };
  const checkConfinedDirExists = (
    dirPath: string,
    confinedRoot?: PinnedParentDir,
  ): boolean => {
    if (!dirPath || hasAsciiControlChars(dirPath)) return false;
    if (options.fileExists) {
      try {
        return options.fileExists(dirPath);
      } catch {
        return false;
      }
    }
    if (!confinedRoot) return false;
    return defaultIsConfinedDirectory(dirPath, confinedRoot);
  };
  const resolveHomeDir = (): string | undefined => {
    if (options.homeDir !== undefined) {
      return safeTrimmedEnvPath(options.homeDir);
    }
    try {
      return safeTrimmedEnvPath(os.homedir());
    } catch {
      return undefined;
    }
  };

  try {
    const resolvedUrl = resolveSpecifier(VOICE_RUNTIME_WORKER_SPECIFIER);
    const candidate = resolvedUrl.startsWith("file:")
      ? fileURLToPath(resolvedUrl)
      : path.resolve(resolvedUrl);
    if (checkEntryFile(candidate)) {
      return { workerEntry: candidate, source: "package" };
    }
  } catch {
    // Package is absent from the main node_modules / V2 loader; probe overlays.
  }

  const explicitRuntimeDir = safeTrimmedEnvPath(env.LINGER_VOICE_RUNTIME_DIR);
  if (explicitRuntimeDir) {
    const resolvedDir = path.resolve(explicitRuntimeDir);
    const pinnedRuntimeDir = options.fileExists
      ? undefined
      : tryPinVoiceRootDir(resolvedDir, "Voice runtime directory");
    const candidate = path.join(resolvedDir, "dist", "main.js");
    if (
      (options.fileExists || pinnedRuntimeDir) &&
      checkEntryFile(candidate, pinnedRuntimeDir)
    ) {
      return {
        workerEntry: candidate,
        source: "env_dir",
        voiceRuntimeDir: resolvedDir,
      };
    }
  }

  for (const packDir of candidateOptionalVoicePackDirs(env, resolveHomeDir)) {
    const pinnedPackDir = options.fileExists
      ? undefined
      : tryPinVoiceRootDir(packDir, "Voice optional pack directory");
    if (!options.fileExists && !pinnedPackDir) {
      continue;
    }
    const packNodeModules = path.join(packDir, "node_modules");
    const packageDir = path.join(packNodeModules, "@linger", "voice-runtime");
    const packagedEntry = path.join(packageDir, "dist", "main.js");
    if (checkEntryFile(packagedEntry, pinnedPackDir)) {
      return {
        workerEntry: packagedEntry,
        source: "optional_pack",
        voiceRuntimeDir: packageDir,
        extraNodePath: packNodeModules,
      };
    }
    const flatDir = path.join(packDir, "voice-runtime");
    const flatEntry = path.join(flatDir, "dist", "main.js");
    if (checkEntryFile(flatEntry, pinnedPackDir)) {
      return {
        workerEntry: flatEntry,
        source: "optional_pack",
        voiceRuntimeDir: flatDir,
        ...(checkConfinedDirExists(packNodeModules, pinnedPackDir)
          ? { extraNodePath: packNodeModules }
          : {}),
      };
    }
  }

  return undefined;
}
