import {
  spawn,
  type SpawnSyncReturns,
  type spawnSync,
} from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, writeFileSync, type RmOptions } from "node:fs";
import type { Server } from "node:net";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { tempDirectory } from "./test-support.js";

import {
  isIpv6RestrictedError,
  listenIpv6OrMappedLoopback,
} from "./test-ipv6-socks-helper.js";
import {
  DEFAULT_PYTHON_PROBE_TIMEOUT_MS,
  DEFAULT_PYTHON_RUN_TIMEOUT_MS,
  isRunnablePython3,
  isWindowsAppsAliasPath,
  resolveRunnablePython3,
} from "./test-python-helper.js";
import {
  removeArchiveAfterExtract,
  renameSwapEntry,
} from "./updater-staged-bundle.js";

function errnoError(
  message: string,
  code?: string,
  errno?: number,
): NodeJS.ErrnoException {
  return Object.assign(new Error(message), {
    ...(code !== undefined ? { code } : {}),
    ...(errno !== undefined ? { errno } : {}),
  });
}

function makeSpawnResult(
  overrides: Partial<SpawnSyncReturns<string>>,
): SpawnSyncReturns<string> {
  return {
    pid: 1234,
    output: [null, overrides.stdout ?? "", overrides.stderr ?? ""],
    stdout: "",
    stderr: "",
    status: 0,
    signal: null,
    ...overrides,
  };
}

function createFakeLoopbackServer(opts?: {
  readonly ipv6ListenError?: NodeJS.ErrnoException;
}) {
  const hosts: string[] = [];
  let closeCalls = 0;
  let boundAddress = { address: "::1", family: "IPv6", port: 4321 };
  const fake = Object.assign(new EventEmitter(), {
    listening: false,
    listen(_port: number, host: string, cb?: () => void) {
      if (fake.listening) {
        throw errnoError(
          "Server is already listening",
          "ERR_SERVER_ALREADY_LISTEN",
        );
      }
      hosts.push(host);
      if (host === "::1" && opts?.ipv6ListenError) {
        const err = opts.ipv6ListenError;
        queueMicrotask(() => fake.emit("error", err));
        return fake;
      }
      fake.listening = true;
      boundAddress =
        host === "::1"
          ? { address: "::1", family: "IPv6", port: 4321 }
          : { address: "127.0.0.1", family: "IPv4", port: 5432 };
      if (cb) queueMicrotask(cb);
      return fake;
    },
    close(cb?: () => void) {
      closeCalls += 1;
      fake.listening = false;
      cb?.();
      return fake;
    },
    address: () => boundAddress,
  });
  return {
    server: fake as unknown as Server,
    hosts,
    isListening: () => fake.listening,
    closeCalls: () => closeCalls,
  };
}

describe("test-ipv6-socks-helper", () => {
  it("matches only allowlisted IPv6 restriction codes and Win32 -4092 errno", () => {
    for (const code of [
      "EACCES",
      "EADDRNOTAVAIL",
      "EAFNOSUPPORT",
      "EPROTONOSUPPORT",
      "ENETUNREACH",
      "EPERM",
    ]) {
      expect(isIpv6RestrictedError(errnoError(code, code))).toBe(true);
    }
    expect(isIpv6RestrictedError(errnoError("w", undefined, -4092))).toBe(true);
    for (const code of ["EMFILE", "ECONNRESET", "EADDRINUSE", "ETIMEDOUT"]) {
      expect(isIpv6RestrictedError(errnoError(code, code))).toBe(false);
    }
    expect(isIpv6RestrictedError(new Error("unexpected"))).toBe(false);
    expect(isIpv6RestrictedError(null)).toBe(false);
  });

  it("closes ::1 server and falls back to [::ffff:127.0.0.1] on restricted probe error", async () => {
    const fake = createFakeLoopbackServer();
    const bound = await listenIpv6OrMappedLoopback(fake.server, {
      probe: async () => {
        throw errnoError("connect EACCES ::1", "EACCES", -4092);
      },
    });
    expect(fake.hosts).toEqual(["::1", "127.0.0.1"]);
    expect(fake.closeCalls()).toBe(1);
    expect(fake.isListening()).toBe(true);
    expect(bound).toEqual({ hostLiteral: "[::ffff:127.0.0.1]", port: 5432 });
  });

  it("falls back to [::ffff:127.0.0.1] when ::1 listen fails with EAFNOSUPPORT", async () => {
    const fake = createFakeLoopbackServer({
      ipv6ListenError: errnoError("listen EAFNOSUPPORT", "EAFNOSUPPORT"),
    });
    const probe = vi.fn(async () => {
      throw errnoError("should not probe", "ECONNRESET");
    });
    const bound = await listenIpv6OrMappedLoopback(fake.server, { probe });
    expect(fake.hosts).toEqual(["::1", "127.0.0.1"]);
    expect(probe).not.toHaveBeenCalled();
    expect(bound).toEqual({ hostLiteral: "[::ffff:127.0.0.1]", port: 5432 });
  });

  it("closes ::1 server and rethrows non-restricted probe errors without leaking a listener", async () => {
    const fake = createFakeLoopbackServer();
    await expect(
      listenIpv6OrMappedLoopback(fake.server, {
        probe: async () => {
          throw errnoError("read ECONNRESET", "ECONNRESET");
        },
      }),
    ).rejects.toMatchObject({ code: "ECONNRESET" });
    expect(fake.hosts).toEqual(["::1"]);
    expect(fake.closeCalls()).toBe(1);
    expect(fake.isListening()).toBe(false);

    // Reusing the same server must never hit ERR_SERVER_ALREADY_LISTEN.
    await expect(
      listenIpv6OrMappedLoopback(fake.server, {
        probe: async () => {
          throw errnoError("too many open files", "EMFILE");
        },
      }),
    ).rejects.toMatchObject({ code: "EMFILE" });
    expect(fake.hosts).toEqual(["::1", "::1"]);
    expect(fake.closeCalls()).toBe(2);
    expect(fake.isListening()).toBe(false);

    // Subsequent bind succeeds cleanly after probe throws.
    const ok = await listenIpv6OrMappedLoopback(fake.server, {
      probe: async () => {},
    });
    expect(ok).toEqual({ hostLiteral: "[::1]", port: 4321 });
  });

  it("rethrows non-restricted listen errors without falling back to 127.0.0.1", async () => {
    const fake = createFakeLoopbackServer({
      ipv6ListenError: errnoError("listen EMFILE", "EMFILE"),
    });
    await expect(listenIpv6OrMappedLoopback(fake.server)).rejects.toMatchObject(
      { code: "EMFILE" },
    );
    expect(fake.hosts).toEqual(["::1"]);
    expect(fake.isListening()).toBe(false);
  });
});

describe("test-python-helper", () => {
  it("detects WindowsApps alias paths on Windows and WSL2", () => {
    const winApps = "C:\\Users\\Alice\\AppData\\Local\\Microsoft\\WindowsApps";
    expect(isWindowsAppsAliasPath(winApps)).toBe(true);
    expect(isWindowsAppsAliasPath(`${winApps}\\python3.exe`)).toBe(true);
    expect(
      isWindowsAppsAliasPath(
        "/mnt/c/Users/Alice/AppData/Local/Microsoft/WindowsApps/python.exe",
      ),
    ).toBe(true);
    expect(isWindowsAppsAliasPath("C:\\Python312\\python.exe")).toBe(false);
    expect(isWindowsAppsAliasPath("/usr/bin/python3")).toBe(false);
  });

  it("skips WindowsApps PATH entries before spawning and resolves real Python 3", () => {
    const spawned: string[] = [];
    const mockSpawn = vi.fn((command: string) => {
      spawned.push(command);
      return makeSpawnResult({ status: 0, stdout: "LINGER_PY3:3.12\r\n" });
    }) as unknown as typeof spawnSync;
    const winApps = "C:\\Users\\Dev\\AppData\\Local\\Microsoft\\WindowsApps";
    const py312 = "C:\\Python312\\python.exe";
    const existing = new Set([
      `${winApps}\\python3.exe`,
      `${winApps}\\python.exe`,
      py312,
    ]);

    const resolved = resolveRunnablePython3({
      platform: "win32",
      pathEnv: `${winApps};C:\\Python312`,
      extraDirs: [],
      fileExists: (p) => existing.has(p),
      spawn: mockSpawn,
    });
    expect(resolved).toEqual({ command: py312, prefixArgs: [] });
    expect(spawned).toEqual([py312]);
  });

  it("rejects zero-exit non-Python stubs and Python 2 while accepting verified Python 3", () => {
    const outputs = new Map<string, SpawnSyncReturns<string>>([
      ["/stub-empty/python3", makeSpawnResult({ status: 0, stdout: "" })],
      [
        "/stub-banner/python3",
        makeSpawnResult({ status: 0, stdout: "Python 3.12.1\n" }),
      ],
      ["/py2/python", makeSpawnResult({ status: 0, stdout: "LINGER_PY3:2.7" })],
      [
        "/real/python3",
        makeSpawnResult({ status: 0, stdout: "LINGER_PY3:3.11\n" }),
      ],
    ]);
    const mockSpawn = vi.fn(
      (command: string) =>
        outputs.get(command) ??
        makeSpawnResult({ status: 1, error: errnoError("ENOENT", "ENOENT") }),
    ) as unknown as typeof spawnSync;

    const resolved = resolveRunnablePython3({
      platform: "linux",
      pathEnv:
        "/mnt/c/Users/Dev/AppData/Local/Microsoft/WindowsApps:/stub-empty:/stub-banner:/py2:/real",
      extraDirs: [],
      fileExists: (p) => outputs.has(p),
      spawn: mockSpawn,
    });
    expect(resolved).toEqual({ command: "/real/python3", prefixArgs: [] });
    expect(
      (mockSpawn as unknown as ReturnType<typeof vi.fn>).mock.calls.map(
        (c) => c[0],
      ),
    ).toEqual([
      "/stub-empty/python3",
      "/stub-banner/python3",
      "/py2/python",
      "/real/python3",
    ]);
  });

  it("enforces bounded probe timeout and rejects timed-out candidates", () => {
    const mockSpawn = vi.fn(() =>
      makeSpawnResult({
        status: null,
        signal: "SIGTERM",
        error: errnoError("spawnSync ETIMEDOUT", "ETIMEDOUT"),
        stdout: "LINGER_PY3:3.12\n",
      }),
    ) as unknown as typeof spawnSync;

    expect(
      isRunnablePython3("/hung/python3", [], {
        timeoutMs: 1_234,
        spawn: mockSpawn,
      }),
    ).toBe(false);
    expect(mockSpawn).toHaveBeenCalledWith(
      "/hung/python3",
      ["-c", expect.stringContaining("LINGER_PY3:")],
      expect.objectContaining({
        encoding: "utf8",
        stdio: "pipe",
        timeout: 1_234,
        windowsHide: true,
      }),
    );
    expect(DEFAULT_PYTHON_PROBE_TIMEOUT_MS).toBe(5_000);
    expect(DEFAULT_PYTHON_RUN_TIMEOUT_MS).toBe(30_000);
  });
});

describe("updater-staged-bundle Windows retry helpers", () => {
  it("disables inner rm retries, fails closed on EIO, ignores ENOENT, and uses one bounded retry loop", async () => {
    const eioRemove = vi.fn(async () => {
      throw errnoError("EIO: i/o error", "EIO");
    });
    await expect(
      removeArchiveAfterExtract(
        "/tmp/pkg.tar.gz",
        { force: true, maxRetries: 10, retryDelay: 200 },
        { platform: "win32", remove: eioRemove, sleep: async () => {} },
      ),
    ).rejects.toMatchObject({ code: "EIO" });
    expect(eioRemove).toHaveBeenCalledTimes(1);
    expect(eioRemove).toHaveBeenCalledWith(
      "/tmp/pkg.tar.gz",
      expect.objectContaining({ force: true, maxRetries: 0, retryDelay: 0 }),
    );

    const enoentRemove = vi.fn(async () => {
      throw errnoError("ENOENT", "ENOENT");
    });
    await expect(
      removeArchiveAfterExtract(
        "/tmp/missing.tar.gz",
        { force: true, maxRetries: 10, retryDelay: 200 },
        { platform: "win32", remove: enoentRemove, sleep: async () => {} },
      ),
    ).resolves.toBeUndefined();

    let calls = 0;
    const transientRemove = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw errnoError("EBUSY", "EBUSY");
      if (calls === 2) throw errnoError("EPERM", "EPERM");
    });
    await expect(
      removeArchiveAfterExtract(
        "/tmp/pkg.tar.gz",
        { force: true, maxRetries: 10, retryDelay: 200 },
        { platform: "win32", remove: transientRemove, sleep: async () => {} },
      ),
    ).resolves.toBeUndefined();
    expect(transientRemove).toHaveBeenCalledTimes(3);

    const persistentRemove = vi.fn(
      async (_target: string, _opts: RmOptions) => {
        throw errnoError("EBUSY: resource busy", "EBUSY");
      },
    );
    await expect(
      removeArchiveAfterExtract(
        "/tmp/locked.tar.gz",
        { force: true, maxRetries: 10, retryDelay: 200 },
        { platform: "win32", remove: persistentRemove, sleep: async () => {} },
      ),
    ).rejects.toMatchObject({ code: "EBUSY" });
    expect(persistentRemove).toHaveBeenCalledTimes(10);
    for (const [, opts] of persistentRemove.mock.calls) {
      expect(opts).toMatchObject({ force: true, maxRetries: 0, retryDelay: 0 });
    }
  });

  it.runIf(process.platform === "win32")(
    "fails promptly on persistent Windows lock under concurrent reader, succeeds on 350ms transient lock, and rejects immediately on early locker exit",
    async () => {
      const py = resolveRunnablePython3();
      const dir = tempDirectory();

      const stopLocker = async (child: ReturnType<typeof spawn>) => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const exited = new Promise<void>((resolve) => {
          child.once("exit", () => resolve());
          child.once("close", () => resolve());
        });
        child.kill();
        await exited;
      };

      const holdLock = async (
        filePath: string,
        holdSeconds: number,
        readyTimeoutMs = 5_000,
      ) => {
        const child = spawn(
          py.command,
          [
            ...py.prefixArgs,
            "-u",
            "-c",
            'import sys, time; fp = open(sys.argv[1], "rb"); print("LOCKED", flush=True); time.sleep(float(sys.argv[2])); fp.close()',
            filePath,
            String(holdSeconds),
          ],
          { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
        );
        let stdoutBuf = "";
        let stderrBuf = "";
        try {
          await new Promise<void>((resolve, reject) => {
            let settled = false;
            let exitGraceTimer: NodeJS.Timeout | undefined;
            const finish = (error?: Error) => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              clearTimeout(exitGraceTimer);
              child.off("error", onError);
              child.off("exit", onExit);
              child.off("close", onClose);
              child.stdout.off("data", onStdout);
              child.stderr.off("data", onStderr);
              if (error) reject(error);
              else resolve();
            };
            const onStdout = (chunk: Buffer | string) => {
              stdoutBuf += String(chunk);
              if (stdoutBuf.includes("LOCKED")) finish();
            };
            const onStderr = (chunk: Buffer | string) => {
              stderrBuf += String(chunk);
            };
            const onError = (error: Error) => {
              finish(
                new Error(
                  `Windows lock helper spawn failed: ${error.message}; stderr=${stderrBuf.trim()}`,
                ),
              );
            };
            const failWithExit = (
              code: number | null,
              signal: NodeJS.Signals | null,
            ) => {
              finish(
                new Error(
                  `Windows lock helper exited before LOCKED (code=${String(code)}, signal=${String(signal)}): ${stderrBuf.trim()}`,
                ),
              );
            };
            const onExit = (
              code: number | null,
              signal: NodeJS.Signals | null,
            ) => {
              exitGraceTimer = setTimeout(
                () => failWithExit(code, signal),
                250,
              );
              exitGraceTimer.unref?.();
            };
            const onClose = (
              code: number | null,
              signal: NodeJS.Signals | null,
            ) => {
              failWithExit(code, signal);
            };
            const timer = setTimeout(() => {
              finish(
                new Error(
                  `Windows lock helper timed out waiting for LOCKED after ${readyTimeoutMs}ms: ${stderrBuf.trim()}`,
                ),
              );
            }, readyTimeoutMs);
            timer.unref?.();
            child.stdout.on("data", onStdout);
            child.stderr.on("data", onStderr);
            child.once("error", onError);
            child.once("exit", onExit);
            child.once("close", onClose);
          });
          return child;
        } catch (error) {
          await stopLocker(child);
          throw error;
        }
      };

      // 1. Competing concurrent read handle (e.g. Defender/scanner) on newly created
      //    persistent.tar.gz must not prevent read-only locker readiness, and
      //    persistent lock must still fail closed with EBUSY within ~1s (never 112s).
      const lockedFile = path.join(dir, "persistent.tar.gz");
      writeFileSync(lockedFile, "locked");
      const competingReader = await holdLock(lockedFile, 0.35);
      let persistentLocker: ReturnType<typeof spawn> | undefined;
      try {
        persistentLocker = await holdLock(lockedFile, 10);
        const startedAt = Date.now();
        await expect(
          removeArchiveAfterExtract(lockedFile, {
            force: true,
            maxRetries: 10,
            retryDelay: 200,
          }),
        ).rejects.toMatchObject({ code: "EBUSY" });
        const elapsedMs = Date.now() - startedAt;
        expect(elapsedMs).toBeLessThan(3_500);
        expect(existsSync(lockedFile)).toBe(true);
      } finally {
        await stopLocker(competingReader);
        if (persistentLocker) await stopLocker(persistentLocker);
      }

      // 2. Short transient lock (350ms) retries cleanly and removes the archive.
      const transientFile = path.join(dir, "transient.tar.gz");
      writeFileSync(transientFile, "transient");
      const transientLocker = await holdLock(transientFile, 0.35);
      try {
        await expect(
          removeArchiveAfterExtract(transientFile, {
            force: true,
            maxRetries: 10,
            retryDelay: 200,
          }),
        ).resolves.toBeUndefined();
        expect(existsSync(transientFile)).toBe(false);
      } finally {
        await stopLocker(transientLocker);
      }

      // 3. Early locker exit rejects immediately with exit code and stderr (never hangs 15s).
      const missingFile = path.join(dir, "missing-locker-target.tar.gz");
      const earlyStart = Date.now();
      await expect(holdLock(missingFile, 10)).rejects.toThrow(
        /exited before LOCKED \(code=1, signal=null\):.*FileNotFoundError/s,
      );
      expect(Date.now() - earlyStart).toBeLessThan(3_000);
    },
  );

  it("retries transient EBUSY/EPERM on Windows swap rename while failing immediately on EACCES", async () => {
    let calls = 0;
    const flakyRename = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw errnoError("EBUSY", "EBUSY");
      if (calls === 2) throw errnoError("EPERM", "EPERM");
    });
    await renameSwapEntry("a", "b", {
      platform: "win32",
      rename: flakyRename,
      sleep: async () => {},
    });
    expect(flakyRename).toHaveBeenCalledTimes(3);

    const deniedRename = vi.fn(async () => {
      throw errnoError("EACCES", "EACCES");
    });
    await expect(
      renameSwapEntry("a", "b", {
        platform: "win32",
        rename: deniedRename,
        sleep: async () => {},
      }),
    ).rejects.toMatchObject({ code: "EACCES" });
    expect(deniedRename).toHaveBeenCalledTimes(1);
  });
});
