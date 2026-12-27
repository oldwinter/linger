import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import {
  windowsPowerShellArguments,
  windowsPowerShellEnv,
  windowsPowerShellPath,
} from "@linger/service-kit/windows-private";

const DEFAULT_GRACEFUL_EXIT_MS = 2_000;
const DEFAULT_FORCE_KILL_MS = 2_000;
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;

type PipedChildProcess = ChildProcessByStdio<Writable, Readable, Readable>;

export interface WindowsFileLockTimingOptions {
  readonly gracefulExitMs?: number;
  readonly forceKillMs?: number;
}

export interface LockProcessSpec {
  readonly command: string;
  readonly args: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly label: string;
}

export interface WindowsFileLock {
  readonly pid: number | undefined;
  release(options?: { readonly force?: boolean }): Promise<number | null>;
}

export interface WindowsFileLockRegistry {
  readonly size: number;
  has(lock: WindowsFileLock): boolean;
  holdWindowsFile(
    file: string,
    options?: WindowsFileLockTimingOptions,
  ): Promise<WindowsFileLock>;
  acquireLockProcess(
    spec: LockProcessSpec,
    options?: WindowsFileLockTimingOptions,
  ): Promise<WindowsFileLock>;
  releaseAll(options?: { readonly force?: boolean }): Promise<void>;
}

function clampPositiveMs(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0
    ? value
    : fallback;
}

function forceKillChild(child: PipedChildProcess): void {
  try {
    if (process.platform === "win32") {
      child.kill();
    } else {
      child.kill("SIGKILL");
    }
  } catch {
    // Ignore errors if the child already terminated.
  }
}

export function createWindowsFileLockRegistry(): WindowsFileLockRegistry {
  const activeLocks = new Set<WindowsFileLock>();

  const acquireLockProcess = async (
    spec: LockProcessSpec,
    options?: WindowsFileLockTimingOptions,
  ): Promise<WindowsFileLock> => {
    const gracefulExitMs = clampPositiveMs(
      options?.gracefulExitMs,
      DEFAULT_GRACEFUL_EXIT_MS,
    );
    const forceKillMs = clampPositiveMs(
      options?.forceKillMs,
      DEFAULT_FORCE_KILL_MS,
    );

    const child = spawn(spec.command, [...spec.args], {
      ...(spec.env ? { env: spec.env } : {}),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    child.stdin.on("error", () => {
      // The close/error handlers settle the helper lifecycle.
    });

    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });

    let closedSettled = false;
    let releasePromise: Promise<number | null> | undefined;
    let resolveRelease: ((code: number | null) => void) | undefined;
    let graceTimer: ReturnType<typeof realSetTimeout> | undefined;
    let forceTimer: ReturnType<typeof realSetTimeout> | undefined;
    let forceKillIssued = false;

    const clearTimers = () => {
      if (graceTimer !== undefined) {
        realClearTimeout(graceTimer);
        graceTimer = undefined;
      }
      if (forceTimer !== undefined) {
        realClearTimeout(forceTimer);
        forceTimer = undefined;
      }
    };

    const escalateForceKill = () => {
      if (closedSettled) return;
      if (graceTimer !== undefined) {
        realClearTimeout(graceTimer);
        graceTimer = undefined;
      }
      if (!forceKillIssued) {
        forceKillIssued = true;
        forceKillChild(child);
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
      }
      if (forceTimer === undefined) {
        forceTimer = realSetTimeout(() => {
          forceTimer = undefined;
          resolveRelease?.(child.exitCode);
        }, forceKillMs);
        forceTimer.unref();
      }
    };

    let resolveClosed!: (code: number | null) => void;
    const closed = new Promise<number | null>((resolve) => {
      resolveClosed = resolve;
    });

    const lock: WindowsFileLock = {
      get pid() {
        return child.pid;
      },
      release(releaseOptions?: { readonly force?: boolean }) {
        const force = releaseOptions?.force === true;
        if (releasePromise) {
          if (force && !closedSettled) {
            escalateForceKill();
          }
          return releasePromise;
        }
        if (closedSettled) {
          releasePromise = closed;
          return releasePromise;
        }
        releasePromise = new Promise<number | null>((resolve) => {
          resolveRelease = resolve;
        });
        if (!child.stdin.destroyed && !child.stdin.writableEnded) {
          child.stdin.end("\n");
        }
        if (force) {
          escalateForceKill();
        } else {
          graceTimer = realSetTimeout(() => {
            graceTimer = undefined;
            escalateForceKill();
          }, gracefulExitMs);
          graceTimer.unref();
        }
        return releasePromise;
      },
    };

    const settleTermination = (code: number | null) => {
      if (closedSettled) return;
      closedSettled = true;
      clearTimers();
      activeLocks.delete(lock);
      resolveRelease?.(code);
      resolveClosed(code);
    };

    // Keep the lock registered from spawn until actual child termination.
    activeLocks.add(lock);

    child.once("close", (code) => {
      settleTermination(code);
    });
    child.once("error", () => {
      if (
        child.pid === undefined ||
        child.exitCode !== null ||
        child.signalCode !== null
      ) {
        settleTermination(child.exitCode);
      }
    });

    try {
      await new Promise<void>((resolve, reject) => {
        let stdout = "";
        const cleanup = () => {
          child.stdout.off("data", onData);
          child.off("error", onError);
          child.off("close", onClose);
        };
        const onData = (chunk: string) => {
          stdout += chunk;
          if (
            stdout.includes("\n") &&
            stdout.split(/\r?\n/u).some((line) => line.trim() === "held")
          ) {
            cleanup();
            child.stdout.resume();
            resolve();
          }
        };
        const onError = (error: Error) => {
          cleanup();
          reject(error);
        };
        const onClose = (code: number | null) => {
          cleanup();
          reject(
            new Error(
              `Lock helper exited with code ${String(code)} before locking ${spec.label}: ${stderr.trim()}`,
            ),
          );
        };
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", onData);
        child.once("error", onError);
        child.once("close", onClose);
      });
    } catch (error) {
      await lock.release({ force: true }).catch(() => null);
      throw error;
    }

    return lock;
  };

  // Holds the file open without delete sharing, as Office does, using pure
  // mscorlib calls (avoiding PowerShell cmdlet/module autoload) and an explicit
  // stdin handshake so handle release never races CI startup jitter.
  const holdWindowsFile = (
    file: string,
    options?: WindowsFileLockTimingOptions,
  ): Promise<WindowsFileLock> => {
    const script =
      "$ErrorActionPreference = 'Stop'; " +
      "$f = [IO.File]::Open($env:HOLD_PATH, 'Open', 'Read', 'None'); " +
      "try { [Console]::Out.WriteLine('held'); [Console]::Out.Flush(); [void][Console]::In.ReadLine() } " +
      "finally { $f.Close() }";
    return acquireLockProcess(
      {
        command: windowsPowerShellPath(process.env),
        args: windowsPowerShellArguments(script),
        env: {
          ...windowsPowerShellEnv(process.env),
          HOLD_PATH: file,
        },
        label: file,
      },
      options,
    );
  };

  const releaseAll = async (options?: {
    readonly force?: boolean;
  }): Promise<void> => {
    const force = options?.force ?? true;
    await Promise.all(
      [...activeLocks].map((lock) => lock.release({ force }).catch(() => null)),
    );
  };

  return {
    get size() {
      return activeLocks.size;
    },
    has(lock) {
      return activeLocks.has(lock);
    },
    holdWindowsFile,
    acquireLockProcess,
    releaseAll,
  };
}
