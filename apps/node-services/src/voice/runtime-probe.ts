import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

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
  let current: unknown = error;
  for (
    let depth = 0;
    depth < 4 && current !== null && current !== undefined;
    depth += 1
  ) {
    if (typeof current !== "object") break;
    const record = current as { code?: unknown; cause?: unknown };
    if (
      typeof record.code === "string" &&
      NON_RETRYABLE_MODULE_ERROR_CODES.has(record.code)
    ) {
      return record.code;
    }
    current = record.cause;
  }
  return undefined;
}

/** Whether `error` is a permanent missing-module error that must halt retries. */
export function isNonRetryableVoiceWorkerError(error: unknown): boolean {
  return nonRetryableVoiceWorkerErrorCode(error) !== undefined;
}

function candidateOptionalVoicePackDirs(
  env: NodeJS.ProcessEnv,
  homeDir: string,
): string[] {
  const dirs: string[] = [];
  const pushUnique = (dir: string) => {
    const resolved = path.resolve(dir);
    if (!dirs.includes(resolved)) dirs.push(resolved);
  };
  const explicitPacksDir = env.LINGER_OPTIONAL_PACKS_DIR?.trim();
  const installExtensionsDir = env.LINGER_INSTALL_EXTENSIONS_DIR?.trim();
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
  const lingerHome = env.LINGER_HOME?.trim();
  if (lingerHome) {
    pushUnique(path.join(lingerHome, "optional-packs", "voice"));
    pushUnique(path.join(lingerHome, "extensions", "voice"));
    return dirs;
  }
  pushUnique(path.join(homeDir, ".lingerx", "optional-packs", "voice"));
  pushUnique(path.join(homeDir, ".lingerx", "extensions", "voice"));
  return dirs;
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
  const fileExists = options.fileExists ?? existsSync;
  const homeDir = options.homeDir ?? os.homedir();

  try {
    const resolvedUrl = resolveSpecifier(VOICE_RUNTIME_WORKER_SPECIFIER);
    const candidate = resolvedUrl.startsWith("file:")
      ? fileURLToPath(resolvedUrl)
      : path.resolve(resolvedUrl);
    if (fileExists(candidate)) {
      return { workerEntry: candidate, source: "package" };
    }
  } catch {
    // Package is absent from the main node_modules / V2 loader; probe overlays.
  }

  const explicitRuntimeDir = env.LINGER_VOICE_RUNTIME_DIR?.trim();
  if (explicitRuntimeDir) {
    const resolvedDir = path.resolve(explicitRuntimeDir);
    const candidate = path.join(resolvedDir, "dist", "main.js");
    if (fileExists(candidate)) {
      return {
        workerEntry: candidate,
        source: "env_dir",
        voiceRuntimeDir: resolvedDir,
      };
    }
  }

  for (const packDir of candidateOptionalVoicePackDirs(env, homeDir)) {
    const packNodeModules = path.join(packDir, "node_modules");
    const packageDir = path.join(packNodeModules, "@linger", "voice-runtime");
    const packagedEntry = path.join(packageDir, "dist", "main.js");
    if (fileExists(packagedEntry)) {
      return {
        workerEntry: packagedEntry,
        source: "optional_pack",
        voiceRuntimeDir: packageDir,
        extraNodePath: packNodeModules,
      };
    }
    const flatDir = path.join(packDir, "voice-runtime");
    const flatEntry = path.join(flatDir, "dist", "main.js");
    if (fileExists(flatEntry)) {
      return {
        workerEntry: flatEntry,
        source: "optional_pack",
        voiceRuntimeDir: flatDir,
        ...(fileExists(packNodeModules)
          ? { extraNodePath: packNodeModules }
          : {}),
      };
    }
  }

  return undefined;
}
