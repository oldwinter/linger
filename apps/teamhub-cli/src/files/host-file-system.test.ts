import * as fs from "node:fs/promises";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  WINDOWS_PRIVATE_SCRIPT,
  windowsPowerShellArguments,
} from "@linger/service-kit/windows-private";
import {
  createHostFileExclusive,
  isWindowsFileSharingError,
  protectWindowsDirectories,
  replaceHostFile,
  type WindowsHelperExecOptions,
  type WindowsHelperExecResult,
} from "./host-file-system.js";
import { TeamHubFileError } from "./teamhub-working-copies.js";
import {
  createWindowsFileLockRegistry,
  defaultForceKillChild,
  runWithAttachedLockRelease,
  type WindowsFileLockRegistry,
} from "./windows-file-lock.test-helper.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, rename: vi.fn(actual.rename), link: vi.fn(actual.link) };
});

const actual =
  await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
const rename = vi.mocked(fs.rename);
const link = vi.mocked(fs.link);
const platform = process.platform;
const roots: string[] = [];
const lockRegistry = createWindowsFileLockRegistry();
const trackedRegistries = new Set<WindowsFileLockRegistry>();

function trackLockRegistry(): WindowsFileLockRegistry {
  const registry = createWindowsFileLockRegistry();
  trackedRegistries.add(registry);
  return registry;
}

function stubPlatform(value: NodeJS.Platform) {
  Object.defineProperty(process, "platform", { value, configurable: true });
}
function errno(code: string) {
  return Object.assign(new Error(code), { code });
}
async function root() {
  const value = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "host-file-system-")),
  );
  roots.push(value);
  return value;
}

afterEach(async () => {
  stubPlatform(platform);
  vi.useRealTimers();
  rename.mockReset().mockImplementation(actual.rename);
  link.mockReset().mockImplementation(actual.link);
  const registries = [lockRegistry, ...trackedRegistries];
  trackedRegistries.clear();
  try {
    const settled = await Promise.allSettled(
      registries.map((registry) => registry.releaseAll({ force: true })),
    );
    const failures = settled.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) {
      throw new AggregateError(
        failures,
        `Failed to clean up ${String(failures.length)} lock registries`,
      );
    }
  } finally {
    await Promise.all(
      roots.splice(0).map((value) =>
        rm(value, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 50,
        }),
      ),
    );
  }
});

describe("replaceHostFile", () => {
  it.each(["EPERM", "EACCES", "EBUSY"])(
    "retries transient Windows %s sharing violations until rename succeeds",
    async (code) => {
      let clock = 0;
      const delays: number[] = [];
      rename
        .mockRejectedValueOnce(errno(code))
        .mockRejectedValueOnce(errno(code))
        .mockRejectedValueOnce(errno(code))
        .mockResolvedValueOnce(undefined);
      await expect(
        replaceHostFile("a", "b", undefined, {
          platform: "win32",
          sleep: async (ms) => {
            delays.push(ms);
            clock += ms;
          },
          now: () => clock,
        }),
      ).resolves.toBeUndefined();
      expect(rename).toHaveBeenCalledTimes(4);
      expect(delays).toEqual([25, 50, 100]);
    },
  );

  it("caps exponential backoff and obeys the Windows retry budget", async () => {
    vi.useFakeTimers();
    stubPlatform("win32");
    const error = errno("EPERM");
    const observedDelays: number[] = [];
    const observedAttempts: number[] = [];
    rename.mockRejectedValue(error);
    const pending = replaceHostFile("a", "b", undefined, {
      onRetry: (retryError, attempt, delayMs) => {
        expect(retryError).toBe(error);
        observedAttempts.push(attempt);
        observedDelays.push(delayMs);
      },
    });
    const outcome = expect(pending).rejects.toBe(error);
    await vi.runAllTimersAsync();
    await outcome;

    expect(observedDelays.slice(0, 6)).toEqual([25, 50, 100, 200, 250, 250]);
    expect(Math.max(...observedDelays)).toBe(250);
    expect(observedDelays.reduce((total, delay) => total + delay, 0)).toBe(
      5_000,
    );
    expect(observedAttempts).toEqual(
      Array.from({ length: observedDelays.length }, (_, index) => index + 1),
    );
    expect(rename).toHaveBeenCalledTimes(observedDelays.length + 1);
  });

  it("bounds Windows retries by elapsed wall-clock time when attempts are slow", async () => {
    let clock = 0;
    const delays: number[] = [];
    const error = errno("EPERM");
    rename.mockImplementation(async () => {
      clock += 300;
      throw error;
    });
    await expect(
      replaceHostFile("a", "b", undefined, {
        platform: "win32",
        retryBudgetMs: 1_000,
        sleep: async (ms) => {
          delays.push(ms);
          clock += ms;
        },
        now: () => clock,
      }),
    ).rejects.toBe(error);
    expect(delays).toEqual([25, 50, 25]);
    expect(rename).toHaveBeenCalledTimes(4);
    expect(clock).toBe(1_300);
  });

  it("retries wrapped Windows sharing errors thrown by beforeReplace and reruns beforeReplace", async () => {
    let clock = 0;
    let checks = 0;
    const delays: number[] = [];
    const beforeReplace = vi.fn(async () => {
      checks += 1;
      if (checks <= 2) {
        throw new Error("file unavailable", { cause: errno("EPERM") });
      }
    });
    rename.mockResolvedValueOnce(undefined);
    await expect(
      replaceHostFile("a", "b", beforeReplace, {
        platform: "win32",
        sleep: async (ms) => {
          delays.push(ms);
          clock += ms;
        },
        now: () => clock,
      }),
    ).resolves.toBeUndefined();
    expect(beforeReplace).toHaveBeenCalledTimes(3);
    expect(rename).toHaveBeenCalledTimes(1);
    expect(delays).toEqual([25, 50]);
  });

  it("aborts immediately when beforeReplace throws a non-sharing error", async () => {
    const failure = new Error("target changed");
    const sleep = vi.fn(async () => {});
    const onRetry = vi.fn();
    const beforeReplace = vi.fn(async () => {
      throw failure;
    });
    await expect(
      replaceHostFile("a", "b", beforeReplace, {
        platform: "win32",
        sleep,
        onRetry,
      }),
    ).rejects.toBe(failure);
    expect(beforeReplace).toHaveBeenCalledTimes(1);
    expect(rename).not.toHaveBeenCalled();
    expect(sleep).not.toHaveBeenCalled();
    expect(onRetry).not.toHaveBeenCalled();
  });

  it.each(["ENOENT", "EINVAL", "EISDIR"])(
    "fails immediately on non-retryable Windows %s error without waiting",
    async (code) => {
      const error = errno(code);
      const sleep = vi.fn(async () => {});
      const onRetry = vi.fn();
      rename.mockRejectedValue(error);
      await expect(
        replaceHostFile("a", "b", undefined, {
          platform: "win32",
          sleep,
          onRetry,
        }),
      ).rejects.toBe(error);
      expect(rename).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
      expect(onRetry).not.toHaveBeenCalled();
    },
  );

  it.each(["linux", "darwin"] as const)(
    "does not retry sharing errors on %s",
    async (nonWindowsPlatform) => {
      for (const code of ["EPERM", "EACCES", "EBUSY"]) {
        rename.mockReset();
        const error = errno(code);
        const sleep = vi.fn(async () => {});
        const onRetry = vi.fn();
        rename.mockRejectedValue(error);
        await expect(
          replaceHostFile("a", "b", undefined, {
            platform: nonWindowsPlatform,
            sleep,
            onRetry,
          }),
        ).rejects.toBe(error);
        expect(rename).toHaveBeenCalledTimes(1);
        expect(sleep).not.toHaveBeenCalled();
        expect(onRetry).not.toHaveBeenCalled();
      }
    },
  );

  it("replaces real files without leaving stray temp files on success and preserves target on permanent failure", async () => {
    const directory = await root();
    const target = path.join(directory, "book.xlsx");
    const source = path.join(directory, "book.tmp");
    await writeFile(target, "old");
    await writeFile(source, "new");

    let clock = 0;
    rename
      .mockRejectedValueOnce(errno("EPERM"))
      .mockImplementationOnce(actual.rename);
    await replaceHostFile(source, target, undefined, {
      platform: "win32",
      sleep: async (ms) => {
        clock += ms;
      },
      now: () => clock,
    });
    expect(await readFile(target, "utf8")).toBe("new");
    expect(await readdir(directory)).toEqual(["book.xlsx"]);

    const secondSource = path.join(directory, "book-2.tmp");
    await writeFile(secondSource, "blocked");
    const permanent = errno("EPERM");
    rename.mockRejectedValue(permanent);
    await expect(
      replaceHostFile(secondSource, target, undefined, {
        platform: "win32",
        retryBudgetMs: 100,
        sleep: async (ms) => {
          clock += ms;
        },
        now: () => clock,
      }),
    ).rejects.toBe(permanent);
    expect(await readFile(target, "utf8")).toBe("new");
    expect(await readFile(secondSource, "utf8")).toBe("blocked");
  });

  it("classifies direct and wrapped Windows sharing errors accurately", () => {
    expect(isWindowsFileSharingError(errno("EPERM"), "win32")).toBe(true);
    expect(isWindowsFileSharingError(errno("EACCES"), "win32")).toBe(true);
    expect(isWindowsFileSharingError(errno("EBUSY"), "win32")).toBe(true);
    expect(
      isWindowsFileSharingError(
        new Error("wrapped", { cause: errno("EPERM") }),
        "win32",
      ),
    ).toBe(true);
    expect(
      isWindowsFileSharingError(
        Object.assign(new Error("direct", { cause: new Error("detail") }), {
          code: "EPERM",
        }),
        "win32",
      ),
    ).toBe(true);
    expect(isWindowsFileSharingError(errno("ENOENT"), "win32")).toBe(false);
    expect(isWindowsFileSharingError(errno("EPERM"), "linux")).toBe(false);
    expect(isWindowsFileSharingError("EPERM", "win32")).toBe(false);
  });
});

describe("createHostFileExclusive", () => {
  async function fixture(directory?: string) {
    const base = directory ?? (await root());
    const source = path.join(base, "source.tmp");
    const target = path.join(base, "target.txt");
    await writeFile(source, "new bytes");
    return { source, target };
  }

  it("installs the source bytes at a new target", async () => {
    const { source, target } = await fixture();
    await createHostFileExclusive(source, target);
    expect(await readFile(target, "utf8")).toBe("new bytes");
  });

  it("refuses an existing target", async () => {
    const { source, target } = await fixture();
    await writeFile(target, "existing");
    await expect(createHostFileExclusive(source, target)).rejects.toMatchObject(
      { code: "EEXIST" },
    );
    expect(await readFile(target, "utf8")).toBe("existing");
  });

  it("copies exclusively when the filesystem has no hard links", async () => {
    const { source, target } = await fixture();
    link.mockRejectedValueOnce(errno("EPERM"));
    await createHostFileExclusive(source, target);
    expect(await readFile(target, "utf8")).toBe("new bytes");
  });

  it("refuses an existing target in the copy fallback", async () => {
    const { source, target } = await fixture();
    await writeFile(target, "existing");
    link.mockRejectedValueOnce(errno("ENOTSUP"));
    await expect(createHostFileExclusive(source, target)).rejects.toMatchObject(
      { code: "EEXIST" },
    );
    expect(await readFile(target, "utf8")).toBe("existing");
  });

  it.runIf(process.platform === "win32")(
    "installs files in a directory beyond MAX_PATH",
    async () => {
      const directory = path.join(
        await root(),
        ...Array.from({ length: 7 }, () => "d".repeat(40)),
      );
      expect(directory.length).toBeGreaterThan(260);
      await mkdir(directory, { recursive: true });
      const { source, target } = await fixture(directory);
      await createHostFileExclusive(source, target);
      expect(await readFile(target, "utf8")).toBe("new bytes");
    },
  );
});

describe("Windows file lock test helper lifecycle", () => {
  it("tracks a lock until exit and shares one idempotent release promise on graceful exit", async () => {
    const registry = trackLockRegistry();
    const lock = await registry.acquireLockProcess({
      command: process.execPath,
      args: [
        "-e",
        "process.stdin.once('data', () => process.exit(0)); process.stdin.once('end', () => process.exit(0)); process.stdout.write('held\\n');",
      ],
      label: "graceful-exit-fixture",
    });

    const pid = lock.pid!;
    expect(pid).toBeTypeOf("number");
    expect(registry.size).toBe(1);
    expect(registry.has(lock)).toBe(true);

    const first = lock.release();
    const second = lock.release();
    expect(second).toBe(first);
    expect(await first).toBe(0);
    expect(registry.size).toBe(0);
    expect(registry.has(lock)).toBe(false);
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it("keeps a stuck child registered until exit and escalates release to force-kill after grace timeout", async () => {
    const registry = trackLockRegistry();
    const lock = await registry.acquireLockProcess(
      {
        command: process.execPath,
        args: [
          "-e",
          "process.stdin.resume(); process.stdout.write('held\\n'); setInterval(() => {}, 60000);",
        ],
        label: "stuck-eof-fixture",
      },
      { gracefulExitMs: 120, forceKillMs: 2_000 },
    );

    const pid = lock.pid!;
    expect(pid).toBeTypeOf("number");
    expect(registry.size).toBe(1);
    expect(registry.has(lock)).toBe(true);

    const releasing = lock.release();
    const concurrent = lock.release();
    expect(concurrent).toBe(releasing);
    // Must stay tracked after stdin EOF until the child actually terminates.
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(registry.size).toBe(1);
    expect(registry.has(lock)).toBe(true);

    await releasing;

    expect(registry.size).toBe(0);
    expect(registry.has(lock)).toBe(false);
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it("force-kills a lock still in graceful release when teardown runs after an interruption", async () => {
    const registry = trackLockRegistry();
    const lock = await registry.acquireLockProcess(
      {
        command: process.execPath,
        args: [
          "-e",
          "process.stdin.resume(); process.stdout.write('held\\n'); setInterval(() => {}, 60000);",
        ],
        label: "interrupted-release-fixture",
      },
      { gracefulExitMs: 30_000, forceKillMs: 2_000 },
    );

    const pid = lock.pid!;
    const graceful = lock.release();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(registry.size).toBe(1);
    expect(registry.has(lock)).toBe(true);

    await registry.releaseAll({ force: true });
    await graceful;

    expect(registry.size).toBe(0);
    expect(registry.has(lock)).toBe(false);
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it("retries failed force-kill attempts after transient EPERM or false returns", async () => {
    const registry = trackLockRegistry();
    let simulateTransientFailure = false;
    let killAttempts = 0;
    const lock = await registry.acquireLockProcess(
      {
        command: process.execPath,
        args: [
          "-e",
          "process.stdin.resume(); process.stdout.write('held\\n'); setInterval(() => {}, 60000);",
        ],
        label: "transient-kill-error-fixture",
      },
      {
        gracefulExitMs: 50,
        killRetryIntervalMs: 30,
        forceKillMs: 2_000,
        killChild: (child) => {
          if (simulateTransientFailure) {
            killAttempts += 1;
            if (killAttempts === 1) throw errno("EPERM");
            if (killAttempts === 2) return false;
          }
          return defaultForceKillChild(child);
        },
      },
    );

    const pid = lock.pid!;
    try {
      simulateTransientFailure = true;
      await lock.release();
    } finally {
      simulateTransientFailure = false;
    }

    expect(killAttempts).toBe(3);
    expect(registry.size).toBe(0);
    expect(registry.has(lock)).toBe(false);
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it("rejects with the surviving PID when force-kill keeps failing and still retries on a later sweep", async () => {
    const registry = trackLockRegistry();
    let simulateKillFailure = false;
    let killAttempts = 0;
    const lock = await registry.acquireLockProcess(
      {
        command: process.execPath,
        args: [
          "-e",
          "process.stdin.resume(); process.stdout.write('held\\n'); setInterval(() => {}, 60000);",
        ],
        label: "surviving-pid-fixture",
      },
      {
        gracefulExitMs: 20,
        killRetryIntervalMs: 30,
        forceKillMs: 120,
        killChild: (child) => {
          if (simulateKillFailure) {
            killAttempts += 1;
            throw errno("EPERM");
          }
          return defaultForceKillChild(child);
        },
      },
    );

    const pid = lock.pid!;
    try {
      simulateKillFailure = true;
      await expect(lock.release({ force: true })).rejects.toThrow(
        new RegExp(`pid=${String(pid)}.*survived force-kill.*EPERM`, "u"),
      );
      expect(killAttempts).toBeGreaterThanOrEqual(2);
      expect(registry.size).toBe(1);
      expect(registry.has(lock)).toBe(true);
      expect(() => process.kill(pid, 0)).not.toThrow();

      await expect(registry.releaseAll({ force: true })).rejects.toThrow(
        new RegExp(`pid=${String(pid)}.*survived force-kill`, "u"),
      );
      expect(registry.size).toBe(1);
    } finally {
      simulateKillFailure = false;
      await registry.releaseAll({ force: true });
    }

    expect(registry.size).toBe(0);
    expect(registry.has(lock)).toBe(false);
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it("attaches release initiated from onRetry so mid-retry release rejection avoids unhandledRejection and cleans up in finally", async () => {
    const registry = trackLockRegistry();
    const unhandled: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandledRejection);

    let simulateKillFailure = false;
    let forceDeadlinesHit = 0;
    let pid: number;
    let caught: unknown;
    try {
      const lock = await registry.acquireLockProcess(
        {
          command: process.execPath,
          args: [
            "-e",
            "process.stdin.resume(); process.stdout.write('held\\n'); setInterval(() => {}, 60000);",
          ],
          label: "on-retry-release-rejection-fixture",
        },
        {
          gracefulExitMs: 20,
          killRetryIntervalMs: 20,
          forceKillMs: 60,
          killChild: (child) => {
            if (simulateKillFailure && forceDeadlinesHit === 0) {
              throw errno("EPERM");
            }
            return defaultForceKillChild(child);
          },
          isPidAlive: (targetPid) => {
            forceDeadlinesHit += 1;
            try {
              process.kill(targetPid, 0);
              return true;
            } catch {
              return false;
            }
          },
        },
      );

      pid = lock.pid!;
      rename
        .mockRejectedValueOnce(errno("EPERM"))
        .mockRejectedValueOnce(errno("EPERM"))
        .mockResolvedValueOnce(undefined);

      try {
        simulateKillFailure = true;
        await runWithAttachedLockRelease(lock, (triggerRelease) =>
          replaceHostFile("a", "b", undefined, {
            platform: "win32",
            initialDelayMs: 120,
            maxDelayMs: 120,
            retryBudgetMs: 1_000,
            onRetry: (_error, attempt) => {
              if (attempt === 1) triggerRelease();
            },
          }),
        );
      } catch (error) {
        caught = error;
      } finally {
        simulateKillFailure = false;
      }
    } finally {
      process.off("unhandledRejection", onUnhandledRejection);
    }

    expect(unhandled).toEqual([]);
    expect(caught).toBeInstanceOf(Error);
    expect(caught).not.toBeInstanceOf(AggregateError);
    expect(String(caught)).toMatch(
      new RegExp(`pid=${String(pid)}.*survived force-kill.*EPERM`, "u"),
    );
    expect(registry.size).toBe(0);
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it("preserves operation error, first release error, and forced cleanup error in AggregateError on triple failure", async () => {
    const registry = trackLockRegistry();
    const unhandled: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandledRejection);

    let simulateKillFailure = false;
    let pid: number;
    const eio = errno("EIO");
    let caught: unknown;
    try {
      const lock = await registry.acquireLockProcess(
        {
          command: process.execPath,
          args: [
            "-e",
            "process.stdin.resume(); process.stdout.write('held\\n'); setInterval(() => {}, 60000);",
          ],
          label: "triple-failure-fixture",
        },
        {
          gracefulExitMs: 20,
          killRetryIntervalMs: 20,
          forceKillMs: 60,
          killChild: (child) => {
            if (simulateKillFailure) throw errno("EPERM");
            return defaultForceKillChild(child);
          },
        },
      );

      pid = lock.pid!;
      rename.mockRejectedValueOnce(errno("EPERM")).mockRejectedValueOnce(eio);

      try {
        simulateKillFailure = true;
        await runWithAttachedLockRelease(lock, (triggerRelease) =>
          replaceHostFile("a", "b", undefined, {
            platform: "win32",
            initialDelayMs: 120,
            maxDelayMs: 120,
            retryBudgetMs: 1_000,
            onRetry: (_error, attempt) => {
              if (attempt === 1) triggerRelease();
            },
          }),
        );
      } catch (error) {
        caught = error;
      } finally {
        simulateKillFailure = false;
        await registry.releaseAll({ force: true });
      }
    } finally {
      process.off("unhandledRejection", onUnhandledRejection);
    }

    expect(unhandled).toEqual([]);
    expect(caught).toBeInstanceOf(AggregateError);
    if (!(caught instanceof AggregateError)) {
      throw new Error("Expected AggregateError");
    }
    expect(caught.errors).toHaveLength(3);
    expect(caught.errors[0]).toBe(eio);
    expect(String(caught.errors[1])).toMatch(
      new RegExp(`pid=${String(pid)}.*survived force-kill.*EPERM`, "u"),
    );
    expect(String(caught.errors[2])).toMatch(
      new RegExp(`pid=${String(pid)}.*survived force-kill.*EPERM`, "u"),
    );
    expect(registry.size).toBe(0);
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it("preserves both operation error and cleanup rejection in AggregateError when onRetry was never triggered", async () => {
    const registry = trackLockRegistry();
    let simulateKillFailure = false;
    const lock = await registry.acquireLockProcess(
      {
        command: process.execPath,
        args: [
          "-e",
          "process.stdin.resume(); process.stdout.write('held\\n'); setInterval(() => {}, 60000);",
        ],
        label: "double-failure-no-retry-fixture",
      },
      {
        gracefulExitMs: 20,
        killRetryIntervalMs: 20,
        forceKillMs: 60,
        killChild: (child) => {
          if (simulateKillFailure) throw errno("EPERM");
          return defaultForceKillChild(child);
        },
      },
    );

    const pid = lock.pid!;
    const eio = errno("EIO");
    let caught: unknown;
    try {
      simulateKillFailure = true;
      await runWithAttachedLockRelease(lock, async () => {
        throw eio;
      });
    } catch (error) {
      caught = error;
    } finally {
      simulateKillFailure = false;
      await registry.releaseAll({ force: true });
    }

    expect(caught).toBeInstanceOf(AggregateError);
    if (!(caught instanceof AggregateError)) {
      throw new Error("Expected AggregateError");
    }
    expect(caught.errors).toHaveLength(2);
    expect(caught.errors[0]).toBe(eio);
    expect(String(caught.errors[1])).toMatch(
      new RegExp(`pid=${String(pid)}.*survived force-kill.*EPERM`, "u"),
    );
    expect(registry.size).toBe(0);
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it("tracks a child stalled before emitting held and reaps it via releaseAll", async () => {
    const registry = trackLockRegistry();
    const acquiring = registry.acquireLockProcess({
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 60000);"],
      label: "stalled-before-held-fixture",
    });
    const acquisitionOutcome = expect(acquiring).rejects.toThrow(
      /before locking stalled-before-held-fixture/u,
    );

    expect(registry.size).toBe(1);
    const [stalled] = [...registry];
    expect(stalled).toBeDefined();
    const pid = stalled!.pid!;
    expect(pid).toBeTypeOf("number");

    await registry.releaseAll({ force: true });
    await acquisitionOutcome;
    expect(registry.size).toBe(0);
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it("unregisters and rejects with stderr when the child exits before emitting held", async () => {
    const registry = trackLockRegistry();
    await expect(
      registry.acquireLockProcess({
        command: process.execPath,
        args: ["-e", "process.stderr.write('boom'); process.exit(7);"],
        label: "early-exit-fixture",
      }),
    ).rejects.toThrow(/code 7.*boom/u);
    expect(registry.size).toBe(0);
  });
});

describe("replaceHostFile on Windows", () => {
  it.runIf(process.platform === "win32")(
    "waits for a short-lived open handle to close",
    async () => {
      const directory = await root();
      const target = path.join(directory, "book.xlsx");
      const source = path.join(directory, "book.tmp");
      await writeFile(target, "old");
      await writeFile(source, "new");
      let retries = 0;
      const lock = await lockRegistry.holdWindowsFile(target);
      const { exitCode } = await runWithAttachedLockRelease(
        lock,
        (triggerRelease) =>
          replaceHostFile(source, target, undefined, {
            onRetry: () => {
              retries += 1;
              if (retries === 1) triggerRelease();
            },
          }),
      );
      expect(retries).toBeGreaterThanOrEqual(1);
      expect(exitCode).toBe(0);
      expect(await readFile(target, "utf8")).toBe("new");
      expect(await readdir(directory)).toEqual(["book.xlsx"]);
    },
    15_000,
  );

  it.runIf(process.platform === "win32")(
    "gives up while the file stays open",
    async () => {
      const directory = await root();
      const target = path.join(directory, "book.xlsx");
      const source = path.join(directory, "book.tmp");
      await writeFile(target, "old");
      await writeFile(source, "new");
      let retries = 0;
      const lock = await lockRegistry.holdWindowsFile(target);
      const { exitCode } = await runWithAttachedLockRelease(lock, async () => {
        const error = await replaceHostFile(source, target, undefined, {
          onRetry: () => {
            retries += 1;
          },
        }).then(
          () => null,
          (reason: NodeJS.ErrnoException) => reason,
        );
        expect(["EPERM", "EACCES", "EBUSY"]).toContain(error?.code);
        expect(retries).toBeGreaterThan(2);
      });
      expect(exitCode).toBe(0);
      expect(await readFile(target, "utf8")).toBe("old");
      expect(await readFile(source, "utf8")).toBe("new");
    },
    20_000,
  );
});

describe("protectWindowsDirectories", () => {
  it("uses co-located teamhub.exe native helper without invoking PowerShell", async () => {
    const base = await root();
    const stateDir = path.join(base, ".teamhub", "files");
    await mkdir(stateDir, { recursive: true });
    const teamhubExe = "C:\\Users\\person\\bin\\teamhub.exe";
    const execHelper = vi.fn<
      (
        file: string,
        args: readonly string[],
        options: WindowsHelperExecOptions,
      ) => Promise<WindowsHelperExecResult>
    >(async () => ({
      code: 0,
      stdout: JSON.stringify({
        protocol: "linger-win-private-v1",
        ok: true,
      }),
    }));

    await protectWindowsDirectories([stateDir], {
      platform: "win32",
      entryPath: "C:\\Users\\person\\bin\\teamhub.js",
      env: { SystemRoot: "C:\\Windows" },
      existsSync: (candidate) => candidate === teamhubExe,
      execFile: execHelper,
    });

    expect(execHelper).toHaveBeenCalledTimes(1);
    expect(execHelper.mock.calls[0]![0]).toBe(teamhubExe);
    expect(execHelper.mock.calls[0]![1]).toEqual([
      "--linger-internal-protect-windows-dirs",
    ]);
    expect(JSON.parse(execHelper.mock.calls[0]![2].input)).toEqual({
      paths: [path.win32.resolve(stateDir)],
    });
  });

  it("throws TeamHubFileError with structured reason and does not fall back to PowerShell when native helper rejects", async () => {
    const base = await root();
    const stateDir = path.join(base, ".teamhub");
    await mkdir(stateDir, { recursive: true });
    const teamhubExe = "C:\\Users\\person\\bin\\teamhub.exe";
    const execHelper = vi.fn<
      (
        file: string,
        args: readonly string[],
        options: WindowsHelperExecOptions,
      ) => Promise<WindowsHelperExecResult>
    >(async () => ({
      code: 1,
      stdout: JSON.stringify({
        protocol: "linger-win-private-v1",
        ok: false,
        failure: { code: "UNSAFE_OWNER", sid: "S-1-5-21-1-2-3-1001" },
      }),
    }));

    const error = await protectWindowsDirectories([stateDir], {
      platform: "win32",
      entryPath: "C:\\Users\\person\\bin\\teamhub.js",
      env: { SystemRoot: "C:\\Windows" },
      existsSync: (candidate) => candidate === teamhubExe,
      execFile: execHelper,
    }).catch((failure: unknown) => failure);

    expect(execHelper).toHaveBeenCalledTimes(1);
    expect(error).toBeInstanceOf(TeamHubFileError);
    expect(error).toMatchObject({
      name: "TeamHubFileError",
      code: "state_unavailable",
      details: { reason: "UNSAFE_OWNER" },
    });
    expect((error as Error).message).toContain("(UNSAFE_OWNER)");
  });

  it("falls back when older teamhub.exe exits 126 without protocol marker", async () => {
    const base = await root();
    const stateDir = path.join(base, ".teamhub");
    await mkdir(stateDir, { recursive: true });
    const teamhubExe = "C:\\Users\\person\\bin\\teamhub.exe";
    const execHelper = vi
      .fn<
        (
          file: string,
          args: readonly string[],
          options: WindowsHelperExecOptions,
        ) => Promise<WindowsHelperExecResult>
      >()
      .mockResolvedValueOnce({ code: 126, stdout: "" })
      .mockResolvedValueOnce({ code: 0, stdout: "" });

    await protectWindowsDirectories([stateDir], {
      platform: "win32",
      entryPath: "C:\\Users\\person\\bin\\teamhub.js",
      env: {
        SystemRoot: "C:\\Windows",
        PSModulePath: "C:\\Program Files\\PowerShell\\7\\Modules",
      },
      existsSync: (candidate) => candidate === teamhubExe,
      execFile: execHelper,
    });

    expect(execHelper).toHaveBeenCalledTimes(2);
    expect(execHelper.mock.calls[0]![0]).toBe(teamhubExe);
    expect(execHelper.mock.calls[1]![0]).toBe(
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
    expect(execHelper.mock.calls[1]![1]).toEqual(
      windowsPowerShellArguments(WINDOWS_PRIVATE_SCRIPT),
    );
    expect(execHelper.mock.calls[1]![2].env?.PSModulePath).toBe(
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules",
    );
  });

  it("falls back to LINGER_COMPUTER_DAEMON when teamhub.exe is absent", async () => {
    const base = await root();
    const stateDir = path.join(base, ".teamhub");
    await mkdir(stateDir, { recursive: true });
    const daemonExe = "C:\\Users\\person\\Linger\\linger-computer-daemon.exe";
    const execHelper = vi.fn<
      (
        file: string,
        args: readonly string[],
        options: WindowsHelperExecOptions,
      ) => Promise<WindowsHelperExecResult>
    >(async () => ({
      code: 0,
      stdout: JSON.stringify({ ok: true }),
    }));

    await protectWindowsDirectories([stateDir], {
      platform: "win32",
      entryPath: "C:\\Users\\person\\bin\\teamhub.js",
      env: {
        SystemRoot: "C:\\Windows",
        LINGER_COMPUTER_DAEMON: daemonExe,
      },
      existsSync: (candidate) => candidate === daemonExe,
      execFile: execHelper,
    });

    expect(execHelper).toHaveBeenCalledTimes(1);
    expect(execHelper.mock.calls[0]![0]).toBe(daemonExe);
    expect(execHelper.mock.calls[0]![1]).toEqual(["platform"]);
    expect(JSON.parse(execHelper.mock.calls[0]![2].input)).toEqual({
      action: "validate-private-path",
      path: path.win32.resolve(stateDir),
      kind: "directory",
      repair: true,
    });
  });

  it("uses shared PowerShell script with isolated PSModulePath and plain path, throwing TeamHubFileError with parsed reason on failure", async () => {
    const base = await root();
    const stateDir = path.join(base, ".teamhub");
    await mkdir(stateDir, { recursive: true });
    const execHelper = vi.fn<
      (
        file: string,
        args: readonly string[],
        options: WindowsHelperExecOptions,
      ) => Promise<WindowsHelperExecResult>
    >(async () => ({
      code: 1,
      stdout: JSON.stringify({
        code: "UNCHECKED",
        stage: "owner",
        errorType: "UnauthorizedAccessException",
        hresult: "0x80070005",
      }),
    }));

    const error = await protectWindowsDirectories([stateDir], {
      platform: "win32",
      entryPath: "C:\\Users\\person\\bin\\teamhub.js",
      env: {
        SystemRoot: "D:\\Windows",
        psmodulepath: "C:\\Program Files\\PowerShell\\7\\Modules",
      },
      existsSync: () => false,
      execFile: execHelper,
    }).catch((failure: unknown) => failure);

    expect(execHelper).toHaveBeenCalledTimes(1);
    expect(execHelper.mock.calls[0]![0]).toBe(
      "D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
    expect(execHelper.mock.calls[0]![1]).toEqual(
      windowsPowerShellArguments(WINDOWS_PRIVATE_SCRIPT),
    );
    expect(execHelper.mock.calls[0]![2].env?.PSModulePath).toBe(
      "D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules",
    );
    const payload = JSON.parse(execHelper.mock.calls[0]![2].input) as {
      path: string;
      kind: string;
      repair: boolean;
    };
    expect(payload).toEqual({
      path: path.win32.resolve(stateDir),
      kind: "directory",
      repair: true,
    });
    expect(payload.path.startsWith("\\\\?\\")).toBe(false);
    expect(error).toBeInstanceOf(TeamHubFileError);
    expect(error).toMatchObject({
      name: "TeamHubFileError",
      code: "state_unavailable",
      details: { reason: "UNCHECKED" },
    });
    expect((error as Error).message).toContain(
      "UNCHECKED: stage=owner, type=UnauthorizedAccessException, hresult=0x80070005",
    );
  });

  it("ignores relative entryPath and root-relative or UNC LINGER_COMPUTER_DAEMON paths", async () => {
    const base = await root();
    const stateDir = path.join(base, ".teamhub");
    await mkdir(stateDir, { recursive: true });
    for (const daemonPath of [
      "\\daemon.exe",
      "\\\\attacker\\share\\daemon.exe",
    ]) {
      const execHelper = vi.fn<
        (
          file: string,
          args: readonly string[],
          options: WindowsHelperExecOptions,
        ) => Promise<WindowsHelperExecResult>
      >(async () => ({ code: 0, stdout: "" }));
      await protectWindowsDirectories([stateDir], {
        platform: "win32",
        entryPath: "teamhub.js",
        env: {
          SystemRoot: "C:\\Windows",
          LINGER_COMPUTER_DAEMON: daemonPath,
        },
        existsSync: (candidate) =>
          candidate === "teamhub.exe" || candidate === daemonPath,
        execFile: execHelper,
      });
      expect(execHelper).toHaveBeenCalledTimes(1);
      expect(execHelper.mock.calls[0]![0]).toBe(
        "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      );
    }
  });
});
