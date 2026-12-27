import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import {
  windowsPowerShellArguments,
  windowsPowerShellEnv,
  windowsPowerShellPath,
} from "@linger/service-kit/windows-private";

const DEFAULT_GRACEFUL_EXIT_MS = 2_000;
const DEFAULT_FORCE_KILL_MS = 2_000;
const DEFAULT_KILL_RETRY_INTERVAL_MS = 50;
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
const realSetInterval = globalThis.setInterval;
const realClearInterval = globalThis.clearInterval;

export type PipedChildProcess = ChildProcessByStdio<
  Writable,
  Readable,
  Readable
>;

export interface WindowsFileLockTimingOptions {
  readonly gracefulExitMs?: number;
  readonly forceKillMs?: number;
  readonly killRetryIntervalMs?: number;
  readonly killChild?: (child: PipedChildProcess) => boolean;
  readonly isPidAlive?: (pid: number) => boolean;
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

export interface WindowsFileLockRegistry extends Iterable<WindowsFileLock> {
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

function isErrnoCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

export function defaultForceKillChild(child: PipedChildProcess): boolean {
  return process.platform === "win32" ? child.kill() : child.kill("SIGKILL");
}

type LockReleaseOutcome =
  | { readonly ok: true; readonly exitCode: number | null }
  | { readonly ok: false; readonly error: Error };

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function beginAttachedRelease(
  lock: WindowsFileLock,
): Promise<LockReleaseOutcome> {
  return lock.release().then(
    (exitCode): LockReleaseOutcome => ({ ok: true, exitCode }),
    (error: unknown): LockReleaseOutcome => ({
      ok: false,
      error: toError(error),
    }),
  );
}

/**
 * Runs an operation while a file lock is held, providing a `triggerRelease()`
 * callback whose rejection handler is attached immediately to prevent
 * `unhandledRejection`. If both the operation and lock cleanup fail, throws an
 * `AggregateError` preserving every error in order without masking the root
 * operation failure.
 */
export async function runWithAttachedLockRelease<T>(
  lock: WindowsFileLock,
  operation: (triggerRelease: () => void) => Promise<T>,
): Promise<{ readonly result: T; readonly exitCode: number | null }> {
  let releaseOutcome: Promise<LockReleaseOutcome> | undefined;
  const triggerRelease = () => {
    if (!releaseOutcome) {
      releaseOutcome = beginAttachedRelease(lock);
    }
  };

  let result!: T;
  let exitCode: number | null = null;
  const errors: Error[] = [];

  try {
    result = await operation(triggerRelease);
  } catch (error) {
    errors.push(toError(error));
  } finally {
    if (releaseOutcome) {
      const settled = await releaseOutcome;
      if (settled.ok) {
        exitCode = settled.exitCode;
      } else {
        errors.push(settled.error);
        try {
          exitCode = await lock.release({ force: true });
        } catch (cleanupError) {
          errors.push(toError(cleanupError));
        }
      }
    } else {
      try {
        exitCode = await lock.release();
      } catch (cleanupError) {
        errors.push(toError(cleanupError));
      }
    }
  }

  if (errors.length === 1) {
    throw errors[0]!;
  }
  if (errors.length > 1) {
    throw new AggregateError(
      errors,
      `Operation and lock cleanup failed with ${String(errors.length)} errors`,
    );
  }
  return { result, exitCode };
}

function defaultIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (isErrnoCode(error, "ESRCH")) {
      return false;
    }
    return true;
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
    const killRetryIntervalMs = clampPositiveMs(
      options?.killRetryIntervalMs,
      DEFAULT_KILL_RETRY_INTERVAL_MS,
    );
    const killChild = options?.killChild ?? defaultForceKillChild;
    const isPidAlive = options?.isPidAlive ?? defaultIsPidAlive;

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
    let inFlightRelease: Promise<number | null> | undefined;
    let resolveRelease: ((code: number | null) => void) | undefined;
    let rejectRelease: ((error: Error) => void) | undefined;
    let graceTimer: ReturnType<typeof realSetTimeout> | undefined;
    let killRetryTimer: ReturnType<typeof realSetInterval> | undefined;
    let forceTimer: ReturnType<typeof realSetTimeout> | undefined;
    let lastKillError: unknown;
    let stdioDestroyed = false;

    const clearTimers = () => {
      if (graceTimer !== undefined) {
        realClearTimeout(graceTimer);
        graceTimer = undefined;
      }
      if (killRetryTimer !== undefined) {
        realClearInterval(killRetryTimer);
        killRetryTimer = undefined;
      }
      if (forceTimer !== undefined) {
        realClearTimeout(forceTimer);
        forceTimer = undefined;
      }
    };

    const destroyStdio = () => {
      if (stdioDestroyed) return;
      stdioDestroyed = true;
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
    };

    let resolveClosed!: (code: number | null) => void;
    const closed = new Promise<number | null>((resolve) => {
      resolveClosed = resolve;
    });

    const settleTermination = (code: number | null) => {
      if (closedSettled) return;
      closedSettled = true;
      clearTimers();
      activeLocks.delete(lock);
      const resolvePending = resolveRelease;
      resolveRelease = undefined;
      rejectRelease = undefined;
      resolvePending?.(code);
      resolveClosed(code);
    };

    const attemptForceKill = (): boolean => {
      if (closedSettled) return true;
      if (child.exitCode !== null || child.signalCode !== null) {
        destroyStdio();
        return true;
      }
      let killed = false;
      try {
        killed = killChild(child);
        if (killed) {
          lastKillError = undefined;
        }
      } catch (error) {
        lastKillError = error;
        if (isErrnoCode(error, "ESRCH")) {
          killed = true;
        }
      }
      if (killed) {
        destroyStdio();
      }
      return killed;
    };

    const clearKillRetryTimer = () => {
      if (killRetryTimer !== undefined) {
        realClearInterval(killRetryTimer);
        killRetryTimer = undefined;
      }
    };

    const escalateForceKill = () => {
      if (closedSettled) return;
      if (graceTimer !== undefined) {
        realClearTimeout(graceTimer);
        graceTimer = undefined;
      }
      const killed = attemptForceKill();
      if (closedSettled) return;
      if (killed) {
        clearKillRetryTimer();
      } else if (killRetryTimer === undefined) {
        killRetryTimer = realSetInterval(() => {
          if (closedSettled) {
            clearTimers();
            return;
          }
          if (attemptForceKill()) {
            clearKillRetryTimer();
          }
        }, killRetryIntervalMs);
        killRetryTimer.unref();
      }
      if (forceTimer === undefined) {
        forceTimer = realSetTimeout(() => {
          clearTimers();
          if (closedSettled) return;
          const pid = child.pid;
          const stillAlive =
            child.exitCode === null &&
            child.signalCode === null &&
            pid !== undefined &&
            isPidAlive(pid);
          if (!stillAlive) {
            destroyStdio();
            settleTermination(child.exitCode);
            return;
          }
          const rejectPending = rejectRelease;
          inFlightRelease = undefined;
          resolveRelease = undefined;
          rejectRelease = undefined;
          const detail =
            lastKillError instanceof Error ? `: ${lastKillError.message}` : "";
          rejectPending?.(
            new Error(
              `Lock helper process for ${spec.label} (pid=${String(pid)}) survived force-kill after ${String(forceKillMs)}ms${detail}`,
              lastKillError !== undefined
                ? { cause: lastKillError }
                : undefined,
            ),
          );
        }, forceKillMs);
        forceTimer.unref();
      }
    };

    const lock: WindowsFileLock = {
      get pid() {
        return child.pid;
      },
      release(releaseOptions?: { readonly force?: boolean }) {
        const force = releaseOptions?.force === true;
        if (closedSettled) {
          return closed;
        }
        if (inFlightRelease) {
          if (force) {
            escalateForceKill();
          }
          return inFlightRelease;
        }
        inFlightRelease = new Promise<number | null>((resolve, reject) => {
          resolveRelease = resolve;
          rejectRelease = reject;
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
        return inFlightRelease;
      },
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
      await lock.release({ force: true }).catch(() => undefined);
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
    const settled = await Promise.allSettled(
      [...activeLocks].map((lock) => lock.release({ force })),
    );
    const failures = settled.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (failures.length === 1) {
      throw failures[0];
    }
    if (failures.length > 1) {
      throw new AggregateError(
        failures,
        `Failed to terminate ${String(failures.length)} lock helper processes`,
      );
    }
  };

  return {
    get size() {
      return activeLocks.size;
    },
    has(lock) {
      return activeLocks.has(lock);
    },
    [Symbol.iterator]() {
      return activeLocks.values();
    },
    holdWindowsFile,
    acquireLockProcess,
    releaseAll,
  };
}
