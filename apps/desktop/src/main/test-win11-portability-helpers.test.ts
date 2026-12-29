import type { SpawnSyncReturns, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { createServer, type Server } from "node:net";

import { afterEach, describe, expect, it, vi } from "vitest";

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

describe("test-ipv6-socks-helper", () => {
  const serversToClose: Server[] = [];

  afterEach(async () => {
    for (const server of serversToClose.splice(0)) {
      if (!server.listening) continue;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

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
    const server = createServer();
    serversToClose.push(server);

    const bound = await listenIpv6OrMappedLoopback(server, {
      probe: async () => {
        throw errnoError("connect EACCES ::1", "EACCES", -4092);
      },
    });

    expect(bound.hostLiteral).toBe("[::ffff:127.0.0.1]");
    expect(bound.port).toBeGreaterThan(0);
    expect(server.listening).toBe(true);
    expect(server.address()).toMatchObject({
      address: "127.0.0.1",
      port: bound.port,
    });
  });

  it("falls back to [::ffff:127.0.0.1] when ::1 listen fails with EAFNOSUPPORT", async () => {
    const hosts: string[] = [];
    const fake = Object.assign(new EventEmitter(), {
      listening: false,
      listen(_port: number, host: string, cb?: () => void) {
        hosts.push(host);
        if (host === "::1") {
          queueMicrotask(() =>
            fake.emit(
              "error",
              errnoError("listen EAFNOSUPPORT", "EAFNOSUPPORT"),
            ),
          );
        } else {
          fake.listening = true;
          if (cb) queueMicrotask(cb);
        }
        return fake;
      },
      close(cb?: () => void) {
        fake.listening = false;
        cb?.();
        return fake;
      },
      address: () => ({ address: "127.0.0.1", family: "IPv4", port: 4321 }),
    });

    const bound = await listenIpv6OrMappedLoopback(fake as unknown as Server);
    expect(hosts).toEqual(["::1", "127.0.0.1"]);
    expect(bound).toEqual({ hostLiteral: "[::ffff:127.0.0.1]", port: 4321 });
  });

  it("closes ::1 server and rethrows non-restricted errors without leaking a listener", async () => {
    const server = createServer();
    serversToClose.push(server);

    await expect(
      listenIpv6OrMappedLoopback(server, {
        probe: async () => {
          throw errnoError("read ECONNRESET", "ECONNRESET");
        },
      }),
    ).rejects.toMatchObject({ code: "ECONNRESET" });
    expect(server.listening).toBe(false);

    // Reusing the same server must not hit ERR_SERVER_ALREADY_LISTEN.
    await expect(
      listenIpv6OrMappedLoopback(server, {
        probe: async () => {
          throw errnoError("too many open files", "EMFILE");
        },
      }),
    ).rejects.toMatchObject({ code: "EMFILE" });
    expect(server.listening).toBe(false);

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    expect(server.listening).toBe(true);
  });

  it("rethrows non-restricted listen errors without falling back to 127.0.0.1", async () => {
    const hosts: string[] = [];
    const fake = Object.assign(new EventEmitter(), {
      listening: false,
      listen(_port: number, host: string) {
        hosts.push(host);
        queueMicrotask(() =>
          fake.emit("error", errnoError("listen EMFILE", "EMFILE")),
        );
        return fake;
      },
    });

    await expect(
      listenIpv6OrMappedLoopback(fake as unknown as Server),
    ).rejects.toMatchObject({ code: "EMFILE" });
    expect(hosts).toEqual(["::1"]);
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
