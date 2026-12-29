import { spawn as spawnChild, type SpawnOptions } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createConnection, createServer, type Server } from "node:net";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { setDesktopAirgapEnabledFlag } from "./airgap-guard.js";
import { CredentialStore } from "./computer-credential.js";
import {
  ComputerDaemonModule,
  DESKTOP_BRIDGE_PROTOCOL_VERSION,
  MIN_COMPATIBLE_BRIDGE_PROTOCOL_VERSION,
  attachDesktopBridgeSocket,
  desktopBridgeSocketPath,
  desktopBridgeTokenPath,
  isWindowsNamedPipePath,
  spawnDaemon,
  type ComputerDaemonOptions,
  type DaemonChild,
  type SpawnDaemonLaunchOptions,
} from "./computer-daemon.js";
import { ConfigStore } from "./config.js";
import { createCanSurviveShellRestart } from "./deferred-upgrade-wiring.js";
import { EventBus, type ModuleContext } from "./modules.js";

const TOKEN = "sr1.test-proxy-attach-0123456789abcdefghij";
const TEST_BRIDGE_PLATFORM: NodeJS.Platform =
  process.platform === "win32" ? "win32" : "darwin";

function canConnectTcp(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port });
    const done = (ok: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(ok);
    };
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    socket.setTimeout(500, () => done(false));
  });
}

function parseProxyHostPort(proxyUrl: string): { host: string; port: number } {
  const parsed = new URL(proxyUrl);
  return { host: parsed.hostname, port: Number(parsed.port) };
}

class SocketFakeChild implements DaemonChild {
  readonly exits: ((code: number | null, reason?: string) => void)[] = [];
  readonly processExits: ((code: number | null, reason?: string) => void)[] =
    [];
  readonly lines: ((line: string) => void)[] = [];
  readonly written: Record<string, unknown>[] = [];
  readonly mode = "socket" as const;
  detached = false;
  stopped = false;
  killed = false;
  constructor(
    readonly pid: number,
    readonly env: Record<string, string> = {},
    readonly launchOptions?: SpawnDaemonLaunchOptions,
  ) {}
  onExit(listener: (code: number | null, reason?: string) => void): void {
    this.exits.push(listener);
  }
  onProcessExit(
    listener: (code: number | null, reason?: string) => void,
  ): void {
    this.processExits.push(listener);
  }
  onLine(listener: (line: string) => void): void {
    this.lines.push(listener);
  }
  write(line: string): void {
    this.written.push(JSON.parse(line) as Record<string, unknown>);
  }
  stop(): void {
    this.stopped = true;
    this.emitProcessExit(0);
  }
  kill(): void {
    this.killed = true;
  }
  async detach(): Promise<void> {
    this.detached = true;
  }
  send(message: object): void {
    const raw = JSON.stringify(message);
    for (const listener of this.lines) listener(raw);
  }
  emitTimeout(): void {
    for (const listener of this.exits.splice(0)) {
      listener(null, "desktop bridge socket connect timeout");
    }
  }
  emitProcessExit(code: number | null, reason?: string): void {
    for (const listener of this.exits.splice(0)) listener(code, reason);
    for (const listener of this.processExits.splice(0)) listener(code, reason);
  }
}

const tempDirs: string[] = [];
const openServers: Server[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function prepareTestBridgeSocket(baseDir: string): string {
  const socketPath = desktopBridgeSocketPath(baseDir, {
    platform: TEST_BRIDGE_PLATFORM,
  })!;
  if (!isWindowsNamedPipePath(socketPath)) {
    const socketDir = path.dirname(socketPath);
    mkdirSync(socketDir, { recursive: true, mode: 0o700 });
    chmodSync(socketDir, 0o700);
    if (socketDir !== baseDir) tempDirs.push(socketDir);
  }
  return socketPath;
}

afterEach(async () => {
  setDesktopAirgapEnabledFlag(false);
  vi.useRealTimers();
  for (const server of openServers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function scheduleConnectedStatus(child: SocketFakeChild, pid: number): void {
  setTimeout(() => {
    child.send({
      type: "status",
      computer_id: "computer-proxy-1",
      gateway_state: "connected",
      pid,
      bridge_protocol_version: MIN_COMPATIBLE_BRIDGE_PROTOCOL_VERSION,
    });
  }, 5);
}

function createContextAndStores(directory: string) {
  const config = new ConfigStore(path.join(directory, "config.json"));
  config.update({
    computerId: "computer-proxy-1",
    tenantId: "tenant-1",
    displayName: "Proxy Mac",
    workspaceGrants: [
      {
        grantId: "grant-1",
        path: "/Users/me/Linger",
        label: "Linger",
        access: "read_write",
        createdAt: "2026-12-27T00:00:00Z",
      },
    ],
  });
  const credentials = new CredentialStore(
    path.join(directory, "credential.json"),
  );
  credentials.write({
    computerId: "computer-proxy-1",
    gatewayUrl: "wss://linger.example/v1/runner-gateway",
    token: TOKEN,
  });
  const bus = new EventBus();
  const ctx: ModuleContext = {
    config,
    bus,
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    get: () => {
      throw new Error("unused");
    },
  };
  return { config, credentials, bus, ctx };
}

describe("ComputerDaemonModule proxy relay timeout protection & attach sync", () => {
  it("Scenario A: keeps live child proxy open across bridge socket connect timeout and preserves it on live-PID attach", async () => {
    const directory = createTempDir("linger-proxy-a-");
    const computerDir = path.join(directory, "computer");
    const { credentials, ctx } = createContextAndStores(directory);

    const liveDaemonPid = 44221;
    let spawnedChild: SocketFakeChild | undefined;
    let attachAttempt = 0;
    let attachedChild: SocketFakeChild | undefined;

    const spawn: ComputerDaemonOptions["spawn"] = (
      _configFile,
      env,
      launchOptions,
    ) => {
      spawnedChild = new SocketFakeChild(liveDaemonPid, env, launchOptions);
      return spawnedChild;
    };

    const attachSocket: NonNullable<
      ComputerDaemonOptions["attachSocket"]
    > = async () => {
      attachAttempt += 1;
      if (attachAttempt === 1) {
        // Cold start: no socket yet, forces spawn.
        return undefined;
      }
      // Retry after connect timeout: daemon finished starting and accepts attach.
      const handle = new SocketFakeChild(liveDaemonPid);
      attachedChild = handle;
      scheduleConnectedStatus(handle, liveDaemonPid);
      return handle;
    };

    const daemon = new ComputerDaemonModule({
      spawn,
      attachSocket,
      detachedSocket: true,
      credentials,
      directory: computerDir,
      platform: TEST_BRIDGE_PLATFORM,
      env: { HOME: "/Users/me" },
      resolveProxy: async () => "PROXY 127.0.0.1:7890",
    });

    await daemon.start(ctx);
    await vi.waitFor(() => expect(spawnedChild).toBeDefined());

    const initialProxyUrl = spawnedChild!.env.LINGER_RUNTIME_HTTPS_PROXY;
    expect(initialProxyUrl).toMatch(/^http:\/\/linger:[^@]+@127\.0\.0\.1:\d+$/);
    const { host, port } = parseProxyHostPort(initialProxyUrl!);
    expect(await canConnectTcp(host, port)).toBe(true);

    // Fire desktop bridge socket connect timeout WITHOUT real child process exit.
    spawnedChild!.emitTimeout();

    // Critical invariant: proxy listener MUST remain open while child PID is still alive!
    expect(await canConnectTcp(host, port)).toBe(true);

    // Trigger retry attach to the now-ready live daemon PID.
    await vi.waitFor(() => expect(attachedChild).toBeDefined(), {
      timeout: 5_000,
    });
    await vi.waitFor(() =>
      expect(
        attachedChild!.written.some(
          (msg) => msg.type === "update_runtime_proxy",
        ),
      ).toBe(true),
    );

    const proxyMsg = attachedChild!.written.find(
      (msg) => msg.type === "update_runtime_proxy",
    );
    expect(proxyMsg?.https_proxy).toBe(initialProxyUrl);
    expect(await canConnectTcp(host, port)).toBe(true);

    // Real cleanup closes the proxy listener cleanly.
    await daemon.stop("quit");
    expect(await canConnectTcp(host, port)).toBe(false);
  });

  it("Scenario B: pushes fresh update_runtime_proxy over Desktop Bridge when a new Desktop attaches after old Desktop exits", async () => {
    const directory = createTempDir("linger-proxy-b-");
    const computerDir = path.join(directory, "computer");
    const stateDir = path.join(computerDir, "state");
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    chmodSync(stateDir, 0o700);
    const socketPath = prepareTestBridgeSocket(stateDir);
    const tokenPath = desktopBridgeTokenPath(socketPath, stateDir);
    const tokenDir = path.dirname(tokenPath);
    mkdirSync(tokenDir, { recursive: true, mode: 0o700 });
    chmodSync(tokenDir, 0o700);
    const bridgeToken =
      "deadbeef0123456789abcdef01234567deadbeef0123456789abcdef01234567";
    writeFileSync(tokenPath, `${bridgeToken}\n`, { mode: 0o600 });
    chmodSync(tokenPath, 0o600);

    const receivedFrames: Record<string, unknown>[] = [];
    const daemonPid = 55332;
    const bridgeServer = createServer((conn) => {
      conn.on("error", () => {});
      let buffer = "";
      conn.setEncoding("utf8");
      conn.on("data", (chunk: string) => {
        buffer += chunk;
        let idx: number;
        while ((idx = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line) as Record<string, unknown>;
          receivedFrames.push(msg);
          if (msg.type === "hello") {
            conn.write(
              `${JSON.stringify({ type: "hello_ack", ok: true })}\n${JSON.stringify(
                {
                  type: "status",
                  computer_id: "computer-proxy-1",
                  gateway_state: "connected",
                  pid: daemonPid,
                  bridge_protocol_version:
                    MIN_COMPATIBLE_BRIDGE_PROTOCOL_VERSION,
                },
              )}\n`,
            );
          } else if (msg.type === "detach") {
            conn.end();
          }
        }
      });
    });
    openServers.push(bridgeServer);
    await new Promise<void>((resolve, reject) => {
      bridgeServer.once("error", reject);
      bridgeServer.listen(socketPath, () => {
        if (!isWindowsNamedPipePath(socketPath)) chmodSync(socketPath, 0o600);
        resolve();
      });
    });

    // 1. Old Desktop attaches, gets proxy #1, then detaches for update (closing proxy #1).
    const first = createContextAndStores(directory);
    const oldDesktop = new ComputerDaemonModule({
      spawn: vi.fn(),
      attachSocket: attachDesktopBridgeSocket,
      detachedSocket: true,
      credentials: first.credentials,
      directory: computerDir,
      platform: TEST_BRIDGE_PLATFORM,
      env: { HOME: "/Users/me" },
      resolveProxy: async () => "PROXY 127.0.0.1:7890",
    });
    await oldDesktop.start(first.ctx);
    await vi.waitFor(() =>
      expect(
        receivedFrames.some((msg) => msg.type === "update_runtime_proxy"),
      ).toBe(true),
    );
    const firstProxyMsg = receivedFrames.find(
      (msg) => msg.type === "update_runtime_proxy",
    )!;
    const firstProxyUrl =
      typeof firstProxyMsg.https_proxy === "string"
        ? firstProxyMsg.https_proxy
        : "";
    const firstEndpoint = parseProxyHostPort(firstProxyUrl);
    expect(await canConnectTcp(firstEndpoint.host, firstEndpoint.port)).toBe(
      true,
    );

    await oldDesktop.detachForUpdate();
    expect(await canConnectTcp(firstEndpoint.host, firstEndpoint.port)).toBe(
      false,
    );

    // 2. New Desktop starts and attaches to the still-running detached daemon.
    const framesBeforeSecond = receivedFrames.length;
    const second = createContextAndStores(directory);
    const newDesktop = new ComputerDaemonModule({
      spawn: vi.fn(),
      attachSocket: attachDesktopBridgeSocket,
      detachedSocket: true,
      credentials: second.credentials,
      directory: computerDir,
      platform: TEST_BRIDGE_PLATFORM,
      env: { HOME: "/Users/me" },
      resolveProxy: async () => "PROXY 127.0.0.1:7890",
    });
    await newDesktop.start(second.ctx);

    await vi.waitFor(() => {
      const freshUpdates = receivedFrames
        .slice(framesBeforeSecond)
        .filter((msg) => msg.type === "update_runtime_proxy");
      expect(freshUpdates.length).toBeGreaterThanOrEqual(1);
    });

    const secondProxyMsg = receivedFrames
      .slice(framesBeforeSecond)
      .find((msg) => msg.type === "update_runtime_proxy")!;
    const secondProxyUrl =
      typeof secondProxyMsg.https_proxy === "string"
        ? secondProxyMsg.https_proxy
        : "";
    expect(secondProxyUrl).toMatch(/^http:\/\/linger:[^@]+@127\.0\.0\.1:\d+$/);
    expect(secondProxyUrl).not.toBe(firstProxyUrl);
    expect(secondProxyMsg.http_proxy).toBe(secondProxyUrl);
    expect(
      typeof secondProxyMsg.no_proxy === "string"
        ? secondProxyMsg.no_proxy
        : "",
    ).toContain("127.0.0.1");

    const secondEndpoint = parseProxyHostPort(secondProxyUrl);
    expect(await canConnectTcp(secondEndpoint.host, secondEndpoint.port)).toBe(
      true,
    );

    await newDesktop.detachForUpdate();
    expect(await canConnectTcp(secondEndpoint.host, secondEndpoint.port)).toBe(
      false,
    );
  });

  it("closes replacement runtime proxy listener on real child exit after airgap toggle", async () => {
    const directory = createTempDir("linger-proxy-airgap-");
    const computerDir = path.join(directory, "computer");
    const { credentials, ctx } = createContextAndStores(directory);

    const liveDaemonPid = 66118;
    let spawnedChild: SocketFakeChild | undefined;

    const spawn: ComputerDaemonOptions["spawn"] = (
      _configFile,
      env,
      launchOptions,
    ) => {
      const child = new SocketFakeChild(liveDaemonPid, env, launchOptions);
      const originalWrite = child.write.bind(child);
      child.write = (line: string) => {
        originalWrite(line);
        const msg = JSON.parse(line) as Record<string, unknown>;
        if (msg.type === "airgap.set" && typeof msg.id === "string") {
          child.send({
            type: "airgap.ack",
            id: msg.id,
            enabled: Boolean(msg.enabled),
            blocked_count: 0,
          });
        }
      };
      spawnedChild = child;
      return child;
    };

    const daemon = new ComputerDaemonModule({
      spawn,
      attachSocket: async () => undefined,
      detachedSocket: true,
      credentials,
      directory: computerDir,
      platform: "darwin",
      env: { HOME: "/Users/me" },
      resolveProxy: async () => "PROXY 127.0.0.1:7890",
    });

    await daemon.start(ctx);
    await vi.waitFor(() => expect(spawnedChild).toBeDefined());

    const initialProxyUrl = spawnedChild!.env.LINGER_RUNTIME_HTTPS_PROXY!;
    const initialEndpoint = parseProxyHostPort(initialProxyUrl);
    expect(
      await canConnectTcp(initialEndpoint.host, initialEndpoint.port),
    ).toBe(true);

    // Enable airgap: initial proxy closes.
    setDesktopAirgapEnabledFlag(true);
    const onAck = await daemon.setAirgap(true, "test");
    expect(onAck.acked).toBe(true);
    expect(
      await canConnectTcp(initialEndpoint.host, initialEndpoint.port),
    ).toBe(false);

    // Disable airgap: replacement proxy opens and is pushed over Desktop Bridge.
    setDesktopAirgapEnabledFlag(false);
    const offAck = await daemon.setAirgap(false, "test");
    expect(offAck.acked).toBe(true);
    await vi.waitFor(() =>
      expect(
        spawnedChild!.written.some(
          (msg) => msg.type === "update_runtime_proxy",
        ),
      ).toBe(true),
    );
    const replacementMsg = spawnedChild!.written.find(
      (msg) => msg.type === "update_runtime_proxy",
    )!;
    const replacementProxyUrl =
      typeof replacementMsg.https_proxy === "string"
        ? replacementMsg.https_proxy
        : "";
    expect(replacementProxyUrl).toMatch(
      /^http:\/\/linger:[^@]+@127\.0\.0\.1:\d+$/,
    );
    expect(replacementProxyUrl).not.toBe(initialProxyUrl);
    const replacementEndpoint = parseProxyHostPort(replacementProxyUrl);
    expect(
      await canConnectTcp(replacementEndpoint.host, replacementEndpoint.port),
    ).toBe(true);

    // Real child process exit MUST close the replacement proxy listener (zero leak).
    spawnedChild!.emitProcessExit(0);
    expect(
      await canConnectTcp(replacementEndpoint.host, replacementEndpoint.port),
    ).toBe(false);

    await daemon.stop("quit");
  });

  it("spawnDaemon separates socket connect timeout from real child process exit", async () => {
    const dir = createTempDir("linger-spawn-timeout-");
    const socketPath = prepareTestBridgeSocket(dir);
    const logPath = path.join(dir, "daemon.log");
    const scriptPath = path.join(dir, "slow-daemon");
    if (process.platform !== "win32") {
      writeFileSync(scriptPath, "#!/bin/sh\nsleep 1.5\nexit 0\n");
      chmodSync(scriptPath, 0o755);
    }

    const child = spawnDaemon(scriptPath, logPath, {
      connectTimeoutMs: 120,
      platform: TEST_BRIDGE_PLATFORM,
      ...(process.platform === "win32"
        ? {
            spawnProcess: ((
              _cmd: string,
              _args: readonly string[],
              options: SpawnOptions,
            ) =>
              spawnChild(
                process.execPath,
                ["-e", "setTimeout(() => {}, 1500)"],
                options,
              )) as unknown as typeof spawnChild,
          }
        : {}),
    })("config.json", {}, { desktopSocket: socketPath });

    let processExitFired = false;
    const processExited = new Promise<void>((resolve) => {
      child.onProcessExit?.(() => {
        processExitFired = true;
        resolve();
      });
    });

    try {
      const [code, reason] = await new Promise<[number | null, string?]>(
        (resolve) => child.onExit((...args) => resolve(args)),
      );
      expect(code).toBeNull();
      expect(reason).toBe("desktop bridge socket connect timeout");
      // Child is still alive sleeping; onProcessExit must NOT have fired!
      expect(processExitFired).toBe(false);
    } finally {
      if (child.pid) {
        try {
          process.kill(child.pid, "SIGTERM");
        } catch {
          // Ignore if already exited.
        }
        await Promise.race([
          processExited,
          new Promise<void>((resolve) => setTimeout(resolve, 1_000)),
        ]);
      }
    }
  });

  it("reports hasDesktopOwnedRuntimeProxy accurately for global-DIRECT, active system proxy, and explicit env proxy", async () => {
    // 1. Global DIRECT (no system proxy / no PAC) -> no loopback relay bound, shell survival eligible.
    {
      const directory = createTempDir("linger-proxy-global-direct-");
      const computerDir = path.join(directory, "computer");
      const { credentials, ctx } = createContextAndStores(directory);
      let spawned: SocketFakeChild | undefined;
      const daemon = new ComputerDaemonModule({
        spawn: (_configFile, env, launchOptions) => {
          spawned = new SocketFakeChild(71001, env, launchOptions);
          return spawned;
        },
        attachSocket: async () => undefined,
        detachedSocket: true,
        credentials,
        directory: computerDir,
        platform: "darwin",
        env: { HOME: "/Users/me" },
        resolveProxy: async () => "DIRECT",
        runtimeProxyWatchIntervalMs: 0,
      });
      await daemon.start(ctx);
      await vi.waitFor(() => expect(spawned).toBeDefined());
      spawned!.send({
        type: "status",
        computer_id: "computer-proxy-1",
        gateway_state: "connected",
        active_operations: 1,
        pid: 71001,
        bridge_protocol_version: DESKTOP_BRIDGE_PROTOCOL_VERSION,
      });
      expect(spawned!.env.LINGER_RUNTIME_HTTPS_PROXY).toBeUndefined();
      expect(daemon.hasDesktopOwnedRuntimeProxy()).toBe(false);

      const assess = createCanSurviveShellRestart({
        platform: "darwin",
        shellVersion: "0.16.20",
        installBundleRoots: [],
        getDaemon: () => daemon,
        getBundleStore: () => undefined,
      });
      expect(
        await assess({
          targetVersion: "0.16.21",
          minCompatibleBridgeProtocol: 1,
        }),
      ).toEqual({ eligible: true });

      await daemon.detachForUpdate();
    }

    // 2. Active system proxy -> Desktop owns loopback relay (even across connect timeout) until detach.
    {
      const directory = createTempDir("linger-proxy-owned-active-");
      const computerDir = path.join(directory, "computer");
      const { credentials, ctx } = createContextAndStores(directory);
      let spawned: SocketFakeChild | undefined;
      const daemon = new ComputerDaemonModule({
        spawn: (_configFile, env, launchOptions) => {
          spawned = new SocketFakeChild(71011, env, launchOptions);
          return spawned;
        },
        attachSocket: async () => undefined,
        detachedSocket: true,
        credentials,
        directory: computerDir,
        platform: "darwin",
        env: { HOME: "/Users/me" },
        resolveProxy: async () => "PROXY 127.0.0.1:7890",
      });
      await daemon.start(ctx);
      await vi.waitFor(() => expect(spawned).toBeDefined());
      expect(daemon.hasDesktopOwnedRuntimeProxy()).toBe(true);
      spawned!.emitTimeout();
      expect(daemon.hasDesktopOwnedRuntimeProxy()).toBe(true);
      await daemon.detachForUpdate();
      expect(daemon.hasDesktopOwnedRuntimeProxy()).toBe(false);
    }

    // 3. Explicit HTTPS_PROXY or ALL_PROXY in env -> external proxy wins, no loopback relay owned.
    for (const [envKey, envValue] of [
      ["HTTPS_PROXY", "http://127.0.0.1:7890"],
      ["ALL_PROXY", "socks5h://127.0.0.1:7891"],
    ] as const) {
      const directory = createTempDir(`linger-proxy-env-${envKey}-`);
      const computerDir = path.join(directory, "computer");
      const { credentials, ctx } = createContextAndStores(directory);
      let spawned: SocketFakeChild | undefined;
      const daemon = new ComputerDaemonModule({
        spawn: (_configFile, env, launchOptions) => {
          spawned = new SocketFakeChild(71002, env, launchOptions);
          return spawned;
        },
        attachSocket: async () => undefined,
        detachedSocket: true,
        credentials,
        directory: computerDir,
        platform: "darwin",
        env: { HOME: "/Users/me", [envKey]: envValue },
        resolveProxy: async () => "PROXY 127.0.0.1:7890",
      });
      await daemon.start(ctx);
      await vi.waitFor(() => expect(spawned).toBeDefined());
      expect(spawned!.env.LINGER_RUNTIME_HTTPS_PROXY).toBeUndefined();
      expect(daemon.hasDesktopOwnedRuntimeProxy()).toBe(false);
      await daemon.stop("quit");
    }

    // 3. Stdio-style child without onProcessExit still tracks active loopback proxy until exit.
    {
      const directory = createTempDir("linger-proxy-stdio-");
      const computerDir = path.join(directory, "computer");
      const { credentials, ctx } = createContextAndStores(directory);
      const exitListeners: Array<
        (code: number | null, reason?: string) => void
      > = [];
      let spawned = false;
      const daemon = new ComputerDaemonModule({
        spawn: () => {
          spawned = true;
          return {
            pid: 71003,
            onExit: (listener) => exitListeners.push(listener),
            onLine: () => {},
            write: () => {},
            stop: () => {
              for (const fn of exitListeners.splice(0)) fn(0);
            },
            kill: () => {},
          };
        },
        detachedSocket: false,
        credentials,
        directory: computerDir,
        platform: "darwin",
        env: { HOME: "/Users/me" },
        resolveProxy: async () => "PROXY 127.0.0.1:7890",
      });
      await daemon.start(ctx);
      await vi.waitFor(() => expect(spawned).toBe(true));
      expect(daemon.hasDesktopOwnedRuntimeProxy()).toBe(true);
      await daemon.stop("quit");
      expect(daemon.hasDesktopOwnedRuntimeProxy()).toBe(false);
    }
  });

  it("fails closed on hasDesktopOwnedRuntimeProxy during early-attach pending env, in-flight proxy sync, and airgap-off restore", async () => {
    // 1. Early attach while env Promise is still pending -> fail closed until settled.
    {
      const directory = createTempDir("linger-proxy-early-attach-");
      const computerDir = path.join(directory, "computer");
      const { credentials, ctx } = createContextAndStores(directory);
      let resolveEnv!: (env: Record<string, string>) => void;
      const pendingEnv = new Promise<Record<string, string>>((resolve) => {
        resolveEnv = resolve;
      });
      const pendingProxyResolvers: Array<(value: string) => void> = [];
      const attachedChild = new SocketFakeChild(72001);
      const daemon = new ComputerDaemonModule({
        spawn: vi.fn(),
        attachSocket: async () => {
          scheduleConnectedStatus(attachedChild, 72001);
          return attachedChild;
        },
        detachedSocket: true,
        credentials,
        directory: computerDir,
        platform: TEST_BRIDGE_PLATFORM,
        env: pendingEnv,
        resolveProxy: () =>
          new Promise<string>((resolve) => {
            pendingProxyResolvers.push(resolve);
          }),
      });
      await daemon.start(ctx);
      await vi.waitFor(() => expect(daemon.canDetachForUpdate()).toBe(true));

      // Env has not settled yet -> must fail closed before proxy sync even starts.
      expect(pendingProxyResolvers).toHaveLength(0);
      expect(daemon.hasDesktopOwnedRuntimeProxy()).toBe(true);

      // Resolve env without explicit proxy -> openDaemonProxy starts and stays fail-closed in flight.
      resolveEnv({ HOME: "/Users/me" });
      await vi.waitFor(() =>
        expect(pendingProxyResolvers.length).toBeGreaterThanOrEqual(2),
      );
      expect(daemon.hasDesktopOwnedRuntimeProxy()).toBe(true);

      // Complete all proxy lookups -> active loopback proxy keeps hasDesktopOwnedRuntimeProxy true.
      for (const resolve of pendingProxyResolvers.splice(0)) {
        resolve("PROXY 127.0.0.1:7890");
      }
      await vi.waitFor(() =>
        expect(
          attachedChild.written.some(
            (msg) => msg.type === "update_runtime_proxy",
          ),
        ).toBe(true),
      );
      expect(daemon.hasDesktopOwnedRuntimeProxy()).toBe(true);
      await daemon.detachForUpdate();
      expect(daemon.hasDesktopOwnedRuntimeProxy()).toBe(false);
    }

    // 2. Early attach whose env later resolves with explicit HTTPS_PROXY settles cleanly to false.
    {
      const directory = createTempDir("linger-proxy-early-explicit-");
      const computerDir = path.join(directory, "computer");
      const { credentials, ctx } = createContextAndStores(directory);
      let resolveEnv!: (env: Record<string, string>) => void;
      const pendingEnv = new Promise<Record<string, string>>((resolve) => {
        resolveEnv = resolve;
      });
      const attachedChild = new SocketFakeChild(72002);
      const daemon = new ComputerDaemonModule({
        spawn: vi.fn(),
        attachSocket: async () => {
          scheduleConnectedStatus(attachedChild, 72002);
          return attachedChild;
        },
        detachedSocket: true,
        credentials,
        directory: computerDir,
        platform: TEST_BRIDGE_PLATFORM,
        env: pendingEnv,
        resolveProxy: async () => "PROXY 127.0.0.1:7890",
      });
      await daemon.start(ctx);
      await vi.waitFor(() => expect(daemon.canDetachForUpdate()).toBe(true));
      expect(daemon.hasDesktopOwnedRuntimeProxy()).toBe(true);

      resolveEnv({ HOME: "/Users/me", HTTPS_PROXY: "http://127.0.0.1:8080" });
      await vi.waitFor(() =>
        expect(daemon.hasDesktopOwnedRuntimeProxy()).toBe(false),
      );
      await daemon.detachForUpdate();
    }

    // 3. Airgap disable fails closed while awaiting airgap.ack and replacement proxy open.
    {
      const directory = createTempDir("linger-proxy-airgap-inflight-");
      const computerDir = path.join(directory, "computer");
      const { credentials, ctx } = createContextAndStores(directory);
      let spawned: SocketFakeChild | undefined;
      let pendingOffAckId: string | undefined;
      const daemon = new ComputerDaemonModule({
        spawn: (_configFile, env, launchOptions) => {
          const child = new SocketFakeChild(72003, env, launchOptions);
          const originalWrite = child.write.bind(child);
          child.write = (line: string) => {
            originalWrite(line);
            const msg = JSON.parse(line) as Record<string, unknown>;
            if (msg.type === "airgap.set" && typeof msg.id === "string") {
              if (msg.enabled) {
                child.send({
                  type: "airgap.ack",
                  id: msg.id,
                  enabled: true,
                  blocked_count: 0,
                });
              } else {
                pendingOffAckId = msg.id;
              }
            }
          };
          spawned = child;
          return child;
        },
        attachSocket: async () => undefined,
        detachedSocket: true,
        credentials,
        directory: computerDir,
        platform: "darwin",
        env: { HOME: "/Users/me" },
        resolveProxy: async () => "PROXY 127.0.0.1:7890",
      });
      await daemon.start(ctx);
      await vi.waitFor(() => expect(spawned).toBeDefined());
      expect(daemon.hasDesktopOwnedRuntimeProxy()).toBe(true);

      setDesktopAirgapEnabledFlag(true);
      expect((await daemon.setAirgap(true, "test")).acked).toBe(true);
      expect(daemon.hasDesktopOwnedRuntimeProxy()).toBe(false);

      // Start turning airgap off: before airgap.ack arrives, must fail closed.
      setDesktopAirgapEnabledFlag(false);
      const offPromise = daemon.setAirgap(false, "test");
      await vi.waitFor(() => expect(pendingOffAckId).toBeDefined());
      expect(daemon.hasDesktopOwnedRuntimeProxy()).toBe(true);

      spawned!.send({
        type: "airgap.ack",
        id: pendingOffAckId,
        enabled: false,
        blocked_count: 0,
      });
      expect((await offPromise).acked).toBe(true);
      await vi.waitFor(() =>
        expect(
          spawned!.written.some((msg) => msg.type === "update_runtime_proxy"),
        ).toBe(true),
      );
      expect(daemon.hasDesktopOwnedRuntimeProxy()).toBe(true);
      await daemon.stop("quit");
    }
  });

  it("propagates live system-proxy activation from global-DIRECT via watch/refresh and preserves opened relay when proxy later toggles off", async () => {
    // 1. Watch timer detects live proxy activation, pushes update_runtime_proxy, and flips survival fail-closed.
    {
      const directory = createTempDir("linger-proxy-live-watch-");
      const computerDir = path.join(directory, "computer");
      const { credentials, ctx } = createContextAndStores(directory);
      let proxyResult = "DIRECT";
      let spawned: SocketFakeChild | undefined;
      const daemon = new ComputerDaemonModule({
        spawn: (_configFile, env, launchOptions) => {
          spawned = new SocketFakeChild(73001, env, launchOptions);
          return spawned;
        },
        attachSocket: async () => undefined,
        detachedSocket: true,
        credentials,
        directory: computerDir,
        platform: "darwin",
        env: { HOME: "/Users/me" },
        resolveProxy: async () => proxyResult,
        runtimeProxyWatchIntervalMs: 25,
      });
      await daemon.start(ctx);
      await vi.waitFor(() => expect(spawned).toBeDefined());
      spawned!.send({
        type: "status",
        computer_id: "computer-proxy-1",
        gateway_state: "connected",
        active_operations: 1,
        pid: 73001,
        bridge_protocol_version: DESKTOP_BRIDGE_PROTOCOL_VERSION,
      });
      expect(daemon.hasDesktopOwnedRuntimeProxy()).toBe(false);

      // User activates system proxy while Daemon is running.
      proxyResult = "PROXY 127.0.0.1:7890";
      await vi.waitFor(() =>
        expect(
          spawned!.written.some((msg) => msg.type === "update_runtime_proxy"),
        ).toBe(true),
      );
      expect(daemon.hasDesktopOwnedRuntimeProxy()).toBe(true);
      const pushMsg = spawned!.written.find(
        (msg) => msg.type === "update_runtime_proxy",
      )!;
      const endpoint = parseProxyHostPort(String(pushMsg.https_proxy));
      expect(await canConnectTcp(endpoint.host, endpoint.port)).toBe(true);

      // Turning system proxy back off must NOT close the live relay out from under active runs.
      proxyResult = "DIRECT";
      await daemon.syncRuntimeProxy();
      expect(daemon.hasDesktopOwnedRuntimeProxy()).toBe(true);
      expect(await canConnectTcp(endpoint.host, endpoint.port)).toBe(true);

      await daemon.stop("quit");
      expect(await canConnectTcp(endpoint.host, endpoint.port)).toBe(false);
    }

    // 2. Immediate pre-survival refresh catches newly enabled proxy even before the periodic watch ticks.
    {
      const directory = createTempDir("linger-proxy-live-refresh-");
      const computerDir = path.join(directory, "computer");
      const { credentials, ctx } = createContextAndStores(directory);
      let proxyResult = "DIRECT";
      let spawned: SocketFakeChild | undefined;
      const daemon = new ComputerDaemonModule({
        spawn: (_configFile, env, launchOptions) => {
          spawned = new SocketFakeChild(73002, env, launchOptions);
          return spawned;
        },
        attachSocket: async () => undefined,
        detachedSocket: true,
        credentials,
        directory: computerDir,
        platform: "darwin",
        env: { HOME: "/Users/me" },
        resolveProxy: async () => proxyResult,
        runtimeProxyWatchIntervalMs: 0,
      });
      await daemon.start(ctx);
      await vi.waitFor(() => expect(spawned).toBeDefined());
      spawned!.send({
        type: "status",
        computer_id: "computer-proxy-1",
        gateway_state: "connected",
        active_operations: 1,
        pid: 73002,
        bridge_protocol_version: DESKTOP_BRIDGE_PROTOCOL_VERSION,
      });
      const assess = createCanSurviveShellRestart({
        platform: "darwin",
        shellVersion: "0.16.20",
        installBundleRoots: [],
        getDaemon: () => daemon,
        getBundleStore: () => undefined,
      });
      expect(
        await assess({
          targetVersion: "0.16.21",
          minCompatibleBridgeProtocol: 1,
        }),
      ).toEqual({ eligible: true });

      // System proxy turns ON just before shell update assessment.
      proxyResult = "PROXY 127.0.0.1:7890";
      expect(
        await assess({
          targetVersion: "0.16.21",
          minCompatibleBridgeProtocol: 1,
        }),
      ).toEqual({ eligible: false, reason: "desktop_owned_runtime_proxy" });
      expect(daemon.hasDesktopOwnedRuntimeProxy()).toBe(true);
      expect(
        spawned!.written.some((msg) => msg.type === "update_runtime_proxy"),
      ).toBe(true);

      await daemon.stop("quit");
    }
  });
});
