import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export interface PythonCommand {
  readonly command: string;
  readonly prefixArgs: readonly string[];
}

export interface ResolvePythonOptions {
  readonly platform?: NodeJS.Platform;
  readonly pathEnv?: string;
  readonly extraDirs?: readonly string[];
  readonly probeTimeoutMs?: number;
  readonly spawn?: typeof spawnSync;
  readonly fileExists?: (filePath: string) => boolean;
}

export interface RunPythonOptions {
  readonly timeoutMs?: number;
}

export const DEFAULT_PYTHON_PROBE_TIMEOUT_MS = 5_000;
export const DEFAULT_PYTHON_RUN_TIMEOUT_MS = 30_000;

const WINDOWS_APPS_RE = /[\\/]Microsoft[\\/]WindowsApps(?:[\\/]|$)/i;
const PYTHON3_PROBE_SCRIPT =
  "import sys; print(f'LINGER_PY3:{sys.version_info[0]}.{sys.version_info[1]}')";
const PYTHON3_PROBE_OUTPUT_RE = /^LINGER_PY3:3\.\d+\r?\n?$/;

export function isWindowsAppsAliasPath(targetPath: string): boolean {
  return WINDOWS_APPS_RE.test(targetPath);
}

export function isRunnablePython3(
  command: string,
  prefixArgs: readonly string[],
  options?: {
    readonly timeoutMs?: number;
    readonly spawn?: typeof spawnSync;
  },
): boolean {
  if (isWindowsAppsAliasPath(command)) {
    return false;
  }
  const run = options?.spawn ?? spawnSync;
  const timeout = options?.timeoutMs ?? DEFAULT_PYTHON_PROBE_TIMEOUT_MS;
  const result = run(command, [...prefixArgs, "-c", PYTHON3_PROBE_SCRIPT], {
    encoding: "utf8",
    stdio: "pipe",
    timeout,
    windowsHide: true,
  });
  if (result.error != null || result.status !== 0) {
    return false;
  }
  const stdout = typeof result.stdout === "string" ? result.stdout : "";
  return PYTHON3_PROBE_OUTPUT_RE.test(stdout);
}

function stripOuterQuotes(entry: string): string {
  if (entry.length >= 2 && entry.startsWith('"') && entry.endsWith('"')) {
    return entry.slice(1, -1).trim();
  }
  return entry;
}

function collectPythonCandidates(
  options?: ResolvePythonOptions,
): PythonCommand[] {
  const platform = options?.platform ?? process.platform;
  const isWin = platform === "win32";
  const pathImpl = isWin ? path.win32 : path.posix;
  const rawPath = options?.pathEnv ?? process.env.PATH ?? "";
  const extraDirs =
    options?.extraDirs ??
    (isWin ? [pathImpl.join(os.homedir(), ".local", "bin")] : []);
  const fileExists = options?.fileExists ?? existsSync;

  const dirs = [...rawPath.split(pathImpl.delimiter), ...extraDirs]
    .map((entry) => stripOuterQuotes(entry.trim()))
    .filter((entry) => entry.length > 0 && !isWindowsAppsAliasPath(entry));

  const candidates: PythonCommand[] = [];
  const seen = new Set<string>();
  const addCandidate = (
    command: string,
    prefixArgs: readonly string[],
  ): void => {
    const key = `${isWin ? command.toLowerCase() : command}\0${prefixArgs.join("\0")}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ command, prefixArgs });
  };

  if (isWin) {
    for (const dir of dirs) {
      for (const exe of ["python3.exe", "python.exe"]) {
        const full = pathImpl.join(dir, exe);
        if (fileExists(full)) {
          addCandidate(full, []);
        }
      }
    }
    for (const dir of dirs) {
      const pyLauncher = pathImpl.join(dir, "py.exe");
      if (fileExists(pyLauncher)) {
        addCandidate(pyLauncher, ["-3"]);
      }
    }
    return candidates;
  }

  for (const dir of dirs) {
    for (const exe of ["python3", "python"]) {
      const full = pathImpl.join(dir, exe);
      if (fileExists(full)) {
        addCandidate(full, []);
      }
    }
  }
  if (candidates.length === 0 && rawPath.trim().length === 0) {
    addCandidate("python3", []);
    addCandidate("python", []);
  }
  return candidates;
}

/**
 * Resolves a real runnable Python 3 interpreter across POSIX and Windows,
 * pre-filtering Windows Store execution-alias paths in `WindowsApps` and
 * verifying interpreter output with a bounded probe timeout.
 */
export function resolveRunnablePython3(
  options?: ResolvePythonOptions,
): PythonCommand {
  const candidates = collectPythonCandidates(options);
  for (const candidate of candidates) {
    if (
      isRunnablePython3(candidate.command, candidate.prefixArgs, {
        ...(options?.probeTimeoutMs !== undefined
          ? { timeoutMs: options.probeTimeoutMs }
          : {}),
        ...(options?.spawn ? { spawn: options.spawn } : {}),
      })
    ) {
      return candidate;
    }
  }
  throw new Error("No runnable Python 3 interpreter found in PATH");
}

export function runPython3(
  args: readonly string[],
  options?: RunPythonOptions,
): void {
  const py = resolveRunnablePython3();
  execFileSync(py.command, [...py.prefixArgs, ...args], {
    stdio: "pipe",
    timeout: options?.timeoutMs ?? DEFAULT_PYTHON_RUN_TIMEOUT_MS,
    windowsHide: true,
  });
}
