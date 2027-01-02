import {
  createHash,
  generateKeyPairSync,
  sign as cryptoSign,
} from "node:crypto";
import { getDefaultResultOrder, setDefaultResultOrder } from "node:dns";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import type { Socket } from "node:net";
import * as childProcess from "node:child_process";
import { createServer, request, type Server } from "node:http";
import { createRequire } from "node:module";
import { createServer as createTCPServer, type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { buildSync } from "esbuild";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ACTIVE_KIT_RECORD_SCHEMA,
  activeKitFilePath,
  currentKitTarget,
  localmodelsToolsRoot,
  writeActiveKitRecord,
} from "@linger/local-installation/localmodels-active";
import { localmodelsToolEnvironment } from "@linger/local-installation/localmodels-computer";
import * as localmodelsTool from "@linger/local-installation/localmodels-tool";

import { computeAssistantWorkspacesInstanceId } from "./assistant-workspaces.js";
import * as daemonLog from "./log.js";
import { CredentialStore } from "./computer-credential.js";
import { listenIpv6OrMappedLoopback } from "./test-ipv6-socks-helper.js";
import {
  ComputerDaemonModule,
  DAEMON_BINARY_ROTATION_SHUTDOWN_REASON,
  DAEMON_HOST_RESTART_SHUTDOWN_REASON,
  DAEMON_STOP_GRACE_MS,
  DAEMON_STOP_TASKS_SHUTDOWN_REASON,
  DAEMON_STOP_TIMEOUT_MS,
  DAEMON_UPDATE_INSTALL_SHUTDOWN_REASON,
  EXIT_DRAIN_MS,
  KILL_FALLBACK_MS,
  STANDALONE_GATEWAY_RUNNER_ID,
  TOKEN_ENV,
  attachDesktopBridgeSocket,
  connectionState,
  daemonConfig,
  daemonEnvironment,
  desktopBridgeSocketPath,
  desktopBridgeTokenPath,
  readDesktopBridgeToken,
  restartDelay,
  spawnDaemon,
  standaloneDaemonConfig,
  terminateDaemonChild,
  validatePrivateSocketPath,
  type ComputerDaemonOptions,
  type DaemonChild,
  type SpawnDaemonLaunchOptions,
} from "./computer-daemon.js";
import { ConfigStore } from "./config.js";
import { DeferredBackgroundUpgradeCoordinator } from "./deferred-background-upgrade.js";
import { LocalServerModule } from "./local-server.js";
import { EventBus, type ModuleContext } from "./modules.js";
import { openDaemonProxy } from "./system-proxy.js";
import type {
  SystemPermission,
  SystemPermissionId,
} from "./system-permissions.js";

vi.mock("node:fs", { spy: true });
vi.mock("node:fs/promises", { spy: true });
vi.mock("node:child_process", { spy: true });
vi.mock("@linger/local-installation/localmodels-tool", { spy: true });

const TOKEN = "sr1.test-credential-0123456789abcdefghij";

async function flushEventLoopTurns(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

class FakeChild implements DaemonChild {
  readonly exits: ((code: number | null, reason?: string) => void)[] = [];
  readonly lines: ((line: string) => void)[] = [];
  // Lines written to the daemon's stdin.
  readonly written: unknown[] = [];
  failWrites = false;
  stopped = false;
  killed = false;
  detached = false;
  mode: "stdio" | "socket" = "stdio";
  onProcessExit?: (listener: (code: number | null) => void) => void;
  readonly launchOptions?: SpawnDaemonLaunchOptions;
  constructor(
    readonly configFile: string,
    readonly env: Record<string, string>,
    launchOptions?: SpawnDaemonLaunchOptions,
  ) {
    this.launchOptions = launchOptions;
    if (launchOptions?.desktopSocket) this.mode = "socket";
  }
  onExit(listener: (code: number | null, reason?: string) => void): void {
    this.exits.push(listener);
  }
  onLine(listener: (line: string) => void): void {
    this.lines.push(listener);
  }
  write(line: string): void {
    if (this.failWrites) throw new Error("EPIPE");
    this.written.push(JSON.parse(line));
  }
  send(message: object): void {
    for (const listener of this.lines) listener(JSON.stringify(message));
  }
  stop(): void {
    this.stopped = true;
    this.exit(0);
  }
  kill(): void {
    this.killed = true;
  }
  status(
    gateway: string,
    active = 0,
    modelInvokes?: number,
    extra?: Record<string, unknown>,
  ): void {
    const line = JSON.stringify({
      type: "status",
      gateway_state: gateway,
      active_operations: active,
      ...(modelInvokes !== undefined
        ? { active_model_invokes: modelInvokes }
        : {}),
      ...(extra ?? {}),
    });
    for (const listener of this.lines) listener(line);
  }
  exit(code: number | null, reason?: string): void {
    for (const listener of this.exits.splice(0)) listener(code, reason);
  }
}

const setup = (
  options: {
    createEmbeddedDriver?: ComputerDaemonOptions["createEmbeddedDriver"];
    enrolled?: boolean;
    credential?: boolean;
    env?: Record<string, string> | Promise<Record<string, string>>;
    permissions?: ComputerDaemonOptions["permissions"];
    relaunch?: () => void;
    protect?: ComputerDaemonOptions["protect"];
    devLocalmodels?: ComputerDaemonOptions["devLocalmodels"];
    resolveProxy?: ComputerDaemonOptions["resolveProxy"];
    localmodelsKit?: ComputerDaemonOptions["localmodelsKit"];
    reconcileLocalmodelsRuntime?: ComputerDaemonOptions["reconcileLocalmodelsRuntime"];
    resolveLingerHome?: ComputerDaemonOptions["resolveLingerHome"];
    directory?: string;
  } = {},
) => {
  const directory =
    options.directory ??
    mkdtempSync(path.join(os.tmpdir(), "computer-daemon-"));
  const config = new ConfigStore(path.join(directory, "config.json"));
  if (options.enrolled !== false && !options.directory)
    config.update({
      computerId: "computer-1",
      tenantId: "tenant-1",
      displayName: "Studio Mac",
      workspaceGrants: [
        {
          grantId: "grant-1",
          path: "/Users/me/Linger",
          label: "Linger",
          access: "read_write",
          createdAt: "2026-11-01T00:00:00Z",
        },
      ],
    });
  const credentials = new CredentialStore(
    path.join(directory, "credential.json"),
  );
  if (options.credential !== false)
    credentials.write({
      computerId: "computer-1",
      gatewayUrl: "wss://linger.example/v1/runner-gateway",
      token: TOKEN,
    });
  const children: FakeChild[] = [];
  const bus = new EventBus();
  const ctx: ModuleContext = {
    config,
    bus,
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    get: () => {
      throw new Error("unused");
    },
  };
  const spawn = vi.fn<ComputerDaemonOptions["spawn"]>((configFile, env) => {
    const child = new FakeChild(configFile, env);
    children.push(child);
    return child;
  });
  const daemon = new ComputerDaemonModule({
    spawn,
    createEmbeddedDriver: options.createEmbeddedDriver,
    credentials,
    directory: path.join(directory, "computer"),
    teamhubCliDirectory: "/Applications/Linger.app/teamhub-cli",
    env: options.env ?? { HOME: "/Users/me", LINGER_CODEX_PATH: "/opt/codex" },
    ...(options.permissions ? { permissions: options.permissions } : {}),
    ...(options.relaunch ? { relaunch: options.relaunch } : {}),
    ...(options.protect ? { protect: options.protect } : {}),
    ...(options.devLocalmodels
      ? { devLocalmodels: options.devLocalmodels }
      : {}),
    ...(options.resolveProxy ? { resolveProxy: options.resolveProxy } : {}),
    ...(options.localmodelsKit
      ? { localmodelsKit: options.localmodelsKit }
      : {}),
    ...(options.reconcileLocalmodelsRuntime
      ? { reconcileLocalmodelsRuntime: options.reconcileLocalmodelsRuntime }
      : {}),
    ...(options.resolveLingerHome
      ? { resolveLingerHome: options.resolveLingerHome }
      : {}),
  });
  return { daemon, ctx, bus, config, children, credentials, directory, spawn };
};

afterEach(() => {
  vi.useRealTimers();
});

describe("ComputerDaemonModule", () => {
  const hostDriver = (socket = "/tmp/host/driver.sock") => ({
    socket,
    start: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
  });

  it.each([
    { enrolled: false, credential: true },
    { enrolled: true, credential: false },
  ])("does not create an idle driver for %o", async (options) => {
    const create = vi.fn(() => hostDriver());
    const { daemon, ctx, children } = setup({
      ...options,
      createEmbeddedDriver: create,
    });
    await daemon.start(ctx);
    expect(create).not.toHaveBeenCalled();
    expect(children).toHaveLength(0);
    await daemon.stop();
  });

  it("selects embedded from the first daemon and retires its driver on exit and unenrollment", async () => {
    const first = hostDriver(),
      second = hostDriver("/tmp/new/driver.sock");
    const create = vi
      .fn()
      .mockReturnValueOnce(first)
      .mockReturnValueOnce(second);
    const { daemon, ctx, bus, config, children } = setup({
      createEmbeddedDriver: create,
    });
    await daemon.start(ctx);
    await vi.waitFor(() => expect(children).toHaveLength(1));
    const desktop = () =>
      JSON.parse(readFileSync(children.at(-1)!.configFile, "utf8")).desktop;
    expect(desktop()).toMatchObject({ cua_socket: first.socket });
    children[0]!.exit(1);
    expect(first.stop).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(children).toHaveLength(2), { timeout: 3000 });
    expect(desktop()).toMatchObject({ cua_socket: second.socket });
    children[1]!.status("connected", 1);
    bus.emit("grants.changed");
    config.update({ computerId: undefined });
    bus.emit("computer.changed", undefined);
    await vi.waitFor(() => expect(second.stop).toHaveBeenCalledOnce());
    expect(create).toHaveBeenCalledTimes(2);
    await daemon.stop();
  });

  it("drops an in-flight driver startup when enrollment is cleared", async () => {
    let ready!: () => void;
    const driver = hostDriver();
    driver.start.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          ready = resolve;
        }),
    );
    const { daemon, ctx, children, bus, config } = setup({
      createEmbeddedDriver: () => driver,
    });
    await daemon.start(ctx);
    expect(driver.start).toHaveBeenCalledOnce();
    config.update({ computerId: undefined });
    bus.emit("computer.changed", undefined);
    await vi.waitFor(() => expect(driver.stop).toHaveBeenCalledOnce());
    ready();
    await new Promise((resolve) => setImmediate(resolve));
    expect(children).toHaveLength(0);
    await daemon.stop();
  });

  it("starts the daemon with its config and the credential in the environment", async () => {
    const { daemon, ctx, children } = setup();
    await daemon.start(ctx);
    expect(children).toHaveLength(1);
    const [child] = children;
    expect(child!.env).toEqual({
      HOME: "/Users/me",
      LINGER_CODEX_PATH: "/opt/codex",
      LINGER_LOCALMODELS_UPDATE_CHANNEL: "stable",
      [TOKEN_ENV]: TOKEN,
    });
    if (process.platform !== "win32")
      expect(statSync(child!.configFile).mode & 0o777).toBe(0o600);
    const written = readFileSync(child!.configFile, "utf8");
    // The credential stays out of the config file.
    expect(written).not.toContain(TOKEN);
    expect(JSON.parse(written)).toEqual({
      runner_id: "computer-1",
      display_name: "Studio Mac",
      gateway: {
        url: "wss://linger.example/v1/runner-gateway",
        token_env: TOKEN_ENV,
      },
      state_directory: path.join(path.dirname(child!.configFile), "state"),
      runtime_paths: { codex: "/opt/codex" },
      workspace_grants: [
        {
          grant_id: "grant-1",
          label: "Linger",
          tenant_id: "tenant-1",
          root_path: "/Users/me/Linger",
          mode: "workspace-write",
          scope: "owner",
        },
      ],
      desktop: {
        teamhub_cli_directory: "/Applications/Linger.app/teamhub-cli",
      },
    });
    expect(daemon.state()).toBe("starting");
    expect(daemon.connection()).toBe("connecting");
  });

  it("names no localmodels base directory before it starts or without a localmodels tool", async () => {
    const { daemon, ctx, config } = setup();
    expect(daemon.localmodelsBaseDirectory()).toBeUndefined();
    // A base directory alone does not make a localmodels tool for the daemon.
    config.update({
      runtimeEnvironment: { LINGER_LOCALMODELS_BASE_DIR: "/opt/models" },
    });
    await daemon.start(ctx);
    expect(daemon.localmodelsBaseDirectory()).toBeUndefined();
    await daemon.stop();
  });

  it("writes local_models from devLocalmodels even without Quick Install runtimeEnvironment", async () => {
    const devHome = mkdtempSync(path.join(os.tmpdir(), "desktop-dev-home-"));
    const devPython = path.join(devHome, "lab", ".venv", "bin", "python");
    const devModule = path.join(devHome, "lab");
    const stateDirectory = path.join(
      devHome,
      "runtime",
      "localmodels",
      "state",
    );
    const baseDirectory = path.join(
      devHome,
      "runtime",
      "localmodels",
      "models",
    );
    const { daemon, ctx, children } = setup({
      devLocalmodels: {
        python: devPython,
        moduleDirectory: devModule,
        stateDirectory,
        baseDirectory,
      },
    });
    try {
      await daemon.start(ctx);
      await vi.waitFor(() => expect(children).toHaveLength(1), {
        timeout: 10_000,
      });
      const written = JSON.parse(readFileSync(children[0]!.configFile, "utf8"));
      expect(written.local_models).toEqual({
        python: devPython,
        module_directory: devModule,
        state_directory: stateDirectory,
        base_directory: baseDirectory,
      });
    } finally {
      await daemon.stop();
      rmSync(devHome, { recursive: true, force: true });
    }
  });

  it("overrides python and module_directory when devLocalmodels is active over an installed runtimeEnvironment", async () => {
    const devHome = mkdtempSync(path.join(os.tmpdir(), "desktop-dev-home-"));
    const customState = path.join(devHome, "custom-state");
    const customModels = path.join(devHome, "custom-models");
    const devPython = path.join(devHome, "lab", ".venv", "bin", "python");
    const devModule = path.join(devHome, "lab");
    const { daemon, ctx, config, children } = setup({
      devLocalmodels: {
        python: devPython,
        moduleDirectory: devModule,
        stateDirectory: path.join(devHome, "runtime", "localmodels", "state"),
        baseDirectory: path.join(devHome, "runtime", "localmodels", "models"),
      },
    });
    config.update({
      runtimeEnvironment: {
        LINGER_LOCALMODELS_PYTHON: path.join(devHome, "kit", "python"),
        LINGER_LOCALMODELS_MODULE_DIR: path.join(devHome, "kit", "mod"),
        LINGER_LOCALMODELS_STATE: customState,
        LINGER_LOCALMODELS_BASE_DIR: customModels,
      },
    });
    try {
      await daemon.start(ctx);
      await vi.waitFor(() => expect(children).toHaveLength(1), {
        timeout: 10_000,
      });
      const written = JSON.parse(readFileSync(children[0]!.configFile, "utf8"));
      expect(written.local_models).toEqual({
        python: devPython,
        module_directory: devModule,
        state_directory: customState,
        base_directory: customModels,
      });
      // The Models page opens the folder the daemon actually runs with.
      expect(daemon.localmodelsBaseDirectory()).toBe(customModels);
    } finally {
      await daemon.stop();
      rmSync(devHome, { recursive: true, force: true });
    }
  });

  it("runs the runtime the local server's installer set up", async () => {
    const { daemon, ctx, bus, config, children } = setup();
    await daemon.start(ctx);
    // Saved before enrolling, whose computer change restarts the daemon.
    config.update({
      runtimeEnvironment: {
        LINGER_PI_PATH: "/home/me/.linger/runtime/pi/pi",
        PI_CODING_AGENT_DIR: "/home/me/.linger/runtime/pi-agent",
        CODEX_HOME: "relative/is/ignored",
      },
      preferredRuntime: "pi",
    });
    bus.emit("computer.changed", "computer-1");
    await vi.waitFor(() => expect(children).toHaveLength(2));
    const child = children[1]!;
    expect(child.env).toEqual({
      HOME: "/Users/me",
      LINGER_CODEX_PATH: "/opt/codex",
      LINGER_PI_PATH: "/home/me/.linger/runtime/pi/pi",
      PI_CODING_AGENT_DIR: "/home/me/.linger/runtime/pi-agent",
      LINGER_LOCALMODELS_UPDATE_CHANNEL: "stable",
      [TOKEN_ENV]: TOKEN,
    });
    const written = JSON.parse(readFileSync(child.configFile, "utf8"));
    expect(written.runtime_paths).toEqual({
      codex: "/opt/codex",
      pi: "/home/me/.linger/runtime/pi/pi",
    });
    expect(written.preferred_runtime).toBe("pi");
  });

  it("names the localmodels tool and restarts when the installer reports it", async () => {
    const { daemon, ctx, bus, config, children } = setup();
    await daemon.start(ctx);
    bus.emit("computer.changed", "computer-1");
    await vi.waitFor(() => expect(children).toHaveLength(2));
    expect(
      JSON.parse(readFileSync(children[1]!.configFile, "utf8")).local_models,
    ).toBeUndefined();
    config.update({
      runtimeEnvironment: {
        LINGER_LOCALMODELS_PYTHON:
          "/home/me/.linger/tools/localmodels/kit/python3",
        LINGER_LOCALMODELS_MODULE_DIR: "/home/me/.linger/tools/localmodels/kit",
        LINGER_LOCALMODELS_STATE: "/home/me/.linger/runtime/localmodels/state",
        LINGER_LOCALMODELS_BASE_DIR:
          "/home/me/.linger/runtime/localmodels/models",
      },
    });
    bus.emit("computer.runtime");
    await vi.waitFor(() => expect(children).toHaveLength(3));
    expect(
      JSON.parse(readFileSync(children[2]!.configFile, "utf8")).local_models,
    ).toEqual({
      python: "/home/me/.linger/tools/localmodels/kit/python3",
      module_directory: "/home/me/.linger/tools/localmodels/kit",
      state_directory: "/home/me/.linger/runtime/localmodels/state",
      base_directory: "/home/me/.linger/runtime/localmodels/models",
    });
  });

  it("takes Windows runtime paths and replaces inherited names in any case", () => {
    const env = daemonEnvironment(
      {
        Path: "C:\\Windows",
        Codex_Home: "C:\\Users\\me\\.codex",
        LINGER_CODEX_PATH: "C:\\old\\codex.exe",
      },
      {
        LINGER_CODEX_PATH: "C:\\Users\\me\\.linger\\runtime\\codex\\codex.exe",
        CODEX_HOME: "C:\\Users\\me\\.linger\\codex-home",
        LINGER_PI_PATH: "\\\\server\\share\\pi.exe",
        CLAUDE_CONFIG_DIR: "relative\\claude",
      },
      path.win32,
    );
    expect(env).toEqual({
      Path: "C:\\Windows",
      LINGER_CODEX_PATH: "C:\\Users\\me\\.linger\\runtime\\codex\\codex.exe",
      CODEX_HOME: "C:\\Users\\me\\.linger\\codex-home",
      LINGER_PI_PATH: "\\\\server\\share\\pi.exe",
    });
    const config = daemonConfig(
      new ConfigStore(
        path.join(mkdtempSync(path.join(os.tmpdir(), "cfg-")), "c.json"),
      ).get(),
      { computerId: "c", gatewayUrl: "wss://x", token: TOKEN },
      {
        directory: "C:\\Users\\me\\AppData\\Linger\\computer",
        env: {
          ...env,
          LINGER_CLAUDE_PATH: "claude.exe",
          LINGER_ANTIGRAVITY_PATH: "C:\\tools\\agy.exe",
        },
        platformPath: path.win32,
      },
    );
    expect(config.runtime_paths).toEqual({
      antigravity: "C:\\tools\\agy.exe",
      codex: "C:\\Users\\me\\.linger\\runtime\\codex\\codex.exe",
      pi: "\\\\server\\share\\pi.exe",
    });
    expect(config.state_directory).toBe(
      "C:\\Users\\me\\AppData\\Linger\\computer\\state",
    );
  });

  it("launches once the login shell environment is resolved", async () => {
    let resolve: (env: Record<string, string>) => void = () => {};
    const env = new Promise<Record<string, string>>((done) => (resolve = done));
    const { daemon, ctx, children } = setup({ env });
    await daemon.start(ctx);
    expect(children).toHaveLength(0);
    resolve({ HOME: "/Users/me", PATH: "/opt/homebrew/bin:/usr/bin" });
    await env;
    expect(children).toHaveLength(1);
    expect(children[0]!.env).toEqual({
      HOME: "/Users/me",
      PATH: "/opt/homebrew/bin:/usr/bin",
      LINGER_LOCALMODELS_UPDATE_CHANNEL: "stable",
      [TOKEN_ENV]: TOKEN,
    });
  });

  it("follows the status the daemon reports", async () => {
    const { daemon, ctx, bus, children } = setup();
    const activity: number[] = [];
    const modelActivity: number[] = [];
    bus.on("runtime.activity", (running) => activity.push(running));
    bus.on("runtime.model_activity", (running) => modelActivity.push(running));
    await daemon.start(ctx);
    children[0]!.status("connected", 2);
    expect(daemon.state()).toBe("ready");
    expect(daemon.connection()).toBe("online");
    expect(daemon.running()).toBe(2);
    // An older daemon that omits active_model_invokes defaults to 0.
    expect(daemon.modelInvokes()).toBe(0);
    children[0]!.status("connected", 2, 3);
    expect(daemon.running()).toBe(2);
    expect(daemon.modelInvokes()).toBe(3);
    children[0]!.status("upgrade-required", 0, 0);
    expect(daemon.connection()).toBe("upgrade_required");
    children[0]!.status("identity-conflict");
    expect(daemon.connection()).toBe("identity_conflict");
    expect(activity).toEqual([2, 0]);
    expect(modelActivity).toEqual([3, 0]);
  });

  it("keeps herdr state across sparse status updates and clears it before disconnect", async () => {
    const { daemon, ctx, bus, children } = setup();
    await daemon.start(ctx);
    const child = children[0]!;
    child.send({
      type: "status",
      herdr_core_working_ids: ["local/worker"],
      herdr_core_watch_online: true,
    });
    const frames = vi.fn();
    const onDisconnect = vi.fn(() => daemon.herdrCoreWorkingIds());
    bus.on("runtime.activity_frame", frames);
    bus.on("computer.connection", onDisconnect);
    child.send({ type: "status", active_operations: 1 });
    expect(frames).toHaveBeenLastCalledWith(
      expect.objectContaining({
        herdrCoreWorkingIds: ["local/worker"],
        herdrCoreWatchOnline: true,
      }),
    );
    child.exit(1);
    child.send({
      type: "status",
      herdr_core_working_ids: ["local/late"],
      herdr_core_watch_online: true,
    });
    expect(daemon.herdrCoreWorkingIds()).toBeUndefined();
    expect(onDisconnect).toHaveBeenCalledExactlyOnceWith("disconnected");
    expect(onDisconnect).toHaveReturnedWith(undefined);
    expect(frames).toHaveBeenCalledTimes(2);
    expect(frames).toHaveBeenLastCalledWith(
      expect.objectContaining({
        herdrCoreWorkingIds: undefined,
        herdrCoreWatchOnline: undefined,
      }),
    );
    await daemon.stop();
  });

  it("resets background model activity when the daemon exits or stops", async () => {
    const { daemon, ctx, bus, children } = setup();
    const modelActivity: number[] = [];
    bus.on("runtime.model_activity", (running) => modelActivity.push(running));
    await daemon.start(ctx);
    children[0]!.status("connected", 0, 2);
    expect(daemon.modelInvokes()).toBe(2);
    children[0]!.exit(1);
    expect(daemon.modelInvokes()).toBe(0);
    expect(modelActivity).toEqual([2, 0]);
    await daemon.stop();
  });

  it("restarts on grant changes without waiting on background model invokes", async () => {
    const { daemon, ctx, bus, children } = setup();
    await daemon.start(ctx);
    children[0]!.status("connected", 0, 2);
    bus.emit("grants.changed");
    await vi.waitFor(() => expect(children).toHaveLength(2));
    expect(children[0]!.stopped).toBe(true);
    expect(daemon.modelInvokes()).toBe(0);
  });

  it("stays stopped until this computer is connected", async () => {
    const { daemon, ctx, children } = setup({ enrolled: false });
    await daemon.start(ctx);
    expect(children).toHaveLength(0);
    expect(daemon.connection()).toBe("disconnected");
  });

  it("asks to reconnect without a credential for this computer", async () => {
    const { daemon, ctx, children } = setup({ credential: false });
    await daemon.start(ctx);
    expect(children).toHaveLength(0);
    expect(daemon.connection()).toBe("auth_failed");
    expect(daemon.state()).toBe("stopped");
  });

  it("protects its directory before the first launch writes the config", async () => {
    let finish: () => void = () => {};
    const protect = vi.fn(
      () => new Promise<void>((resolve) => (finish = resolve)),
    );
    const { daemon, ctx, children, directory } = setup({ protect });
    await daemon.start(ctx);
    const computer = path.join(directory, "computer");
    expect(protect).toHaveBeenCalledWith([
      computer,
      path.join(computer, "state"),
    ]);
    expect(children).toHaveLength(0);
    expect(() => statSync(path.join(computer, "config.json"))).toThrow();
    finish();
    await vi.waitFor(() => expect(children).toHaveLength(1));
    expect(ctx.log.info).toHaveBeenCalledWith(
      "computer_daemon.protected",
      expect.anything(),
    );
  });

  it("still launches when protecting fails, so the daemon names the path", async () => {
    const protect = vi.fn(() => Promise.reject(new Error("access denied")));
    const { daemon, ctx, children } = setup({ protect });
    await daemon.start(ctx);
    await vi.waitFor(() => expect(children).toHaveLength(1));
    expect(ctx.log.warn).toHaveBeenCalledWith(
      "computer_daemon.protect_failed",
      {
        error: "Error: access denied",
      },
    );
  });

  it("reports why a daemon that cannot start keeps exiting", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { daemon, ctx, bus, children } = setup();
    const failures: (string | undefined)[] = [];
    bus.on("computer.failed", (reason) => failures.push(reason));
    await daemon.start(ctx);
    const reason =
      "read Computer config: private path grants access to another user (S-1-5-11)";
    for (let attempt = 1; attempt < 3; attempt++) {
      children.at(-1)!.exit(1, reason);
      expect(daemon.failure()).toBeUndefined();
      vi.advanceTimersByTime(restartDelay(attempt));
    }
    children.at(-1)!.exit(1, reason);
    expect(daemon.failure()).toBe(reason);
    expect(ctx.log.warn).toHaveBeenCalledWith("computer_daemon.exited", {
      code: 1,
      restart_in_ms: restartDelay(3),
      reason,
    });
    vi.advanceTimersByTime(restartDelay(3));
    children.at(-1)!.status("connected");
    expect(daemon.failure()).toBeUndefined();
    expect(failures).toEqual([reason, undefined]);
  });

  it("does not count exits of a daemon that ran", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { daemon, ctx, children } = setup();
    await daemon.start(ctx);
    for (let attempt = 1; attempt <= 3; attempt++) {
      children.at(-1)!.status("connected");
      children.at(-1)!.exit(1, "panic");
      vi.advanceTimersByTime(restartDelay(attempt));
    }
    expect(daemon.failure()).toBeUndefined();
  });

  it("retries after a restart whose launch could not read its credential", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { daemon, ctx, bus, children, credentials } = setup();
    await daemon.start(ctx);
    expect(children).toHaveLength(1);
    const read = vi.spyOn(credentials, "read").mockImplementation(() => {
      throw new Error("EACCES reading credential");
    });
    bus.emit("grants.changed");
    await new Promise((resolve) => setImmediate(resolve));
    expect(children).toHaveLength(1);
    expect(daemon.state()).toBe("crashed");
    expect(ctx.log.warn).toHaveBeenCalledWith(
      "computer_daemon.launch_failed",
      expect.objectContaining({ restart_in_ms: restartDelay(1) }),
    );
    read.mockRestore();
    vi.advanceTimersByTime(restartDelay(1));
    expect(children).toHaveLength(2);
    children[1]!.status("connected");
    expect(daemon.state()).toBe("ready");
  });

  it("reports why launches keep failing without a child", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { daemon, ctx, bus, children, credentials } = setup();
    await daemon.start(ctx);
    expect(children).toHaveLength(1);
    vi.spyOn(credentials, "read").mockImplementation(() => {
      throw new Error("EACCES reading credential");
    });
    bus.emit("computer.changed", "computer-1");
    await new Promise((resolve) => setImmediate(resolve));
    for (let attempt = 1; attempt <= 2; attempt++) {
      expect(daemon.failure()).toBeUndefined();
      vi.advanceTimersByTime(restartDelay(attempt));
      expect(children).toHaveLength(1);
    }
    expect(daemon.failure()).toContain("EACCES");
  });

  it("shares backoff and the startup failure threshold across spawn errors and exits", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { daemon, ctx, children, credentials, directory, spawn } = setup();
    const logs = path.join(directory, "logs");
    writeFileSync(logs, "");
    spawn.mockImplementationOnce(
      spawnDaemon(process.execPath, path.join(logs, "computer-daemon.log")),
    );
    try {
      await daemon.start(ctx);
      expect(children).toHaveLength(0);
      expect(daemon.state()).toBe("crashed");
      expect(daemon.connection()).toBe("disconnected");
      expect(daemon.failure()).toBeUndefined();
      expect(ctx.log.warn).toHaveBeenCalledWith(
        "computer_daemon.launch_failed",
        {
          error: expect.stringContaining(logs),
          restart_in_ms: restartDelay(1),
        },
      );
      vi.advanceTimersByTime(restartDelay(1));
      expect(children).toHaveLength(1);
      children[0]!.exit(1);
      expect(daemon.failure()).toBeUndefined();
      expect(ctx.log.warn).toHaveBeenCalledWith("computer_daemon.exited", {
        code: 1,
        restart_in_ms: restartDelay(2),
      });

      const credential = credentials.read()!;
      credentials.write({ ...credential, token: `${TOKEN}\0` });
      spawn.mockImplementationOnce(
        spawnDaemon(
          process.execPath,
          path.join(directory, "computer-daemon.log"),
        ),
      );
      vi.advanceTimersByTime(restartDelay(2));
      expect(children).toHaveLength(1);
      expect(daemon.state()).toBe("crashed");
      expect(daemon.failure()).toBe(
        "Invalid daemon launch argument (ERR_INVALID_ARG_VALUE)",
      );
      expect(ctx.log.warn).toHaveBeenCalledWith(
        "computer_daemon.launch_failed",
        {
          error: daemon.failure(),
          restart_in_ms: restartDelay(3),
        },
      );
      expect(JSON.stringify(vi.mocked(ctx.log.warn).mock.calls)).not.toContain(
        TOKEN,
      );

      credentials.write(credential);
      vi.advanceTimersByTime(restartDelay(3));
      expect(children).toHaveLength(2);
      children[1]!.status("connected");
      expect(daemon.connection()).toBe("online");
      expect(daemon.failure()).toBeUndefined();
    } finally {
      await daemon.stop();
      rmSync(logs);
    }
  });

  it("keeps only the latest backoff across queued restarts", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { daemon, ctx, bus, children, credentials } = setup();
    await daemon.start(ctx);
    const child = children[0]!;
    const stop = vi.spyOn(child, "stop").mockImplementation(() => {});
    bus.emit("grants.changed");
    await new Promise((resolve) => setImmediate(resolve));
    expect(stop).toHaveBeenCalledOnce();

    bus.emit("computer.changed", "computer-1");
    await new Promise((resolve) => setImmediate(resolve));
    const read = vi.spyOn(credentials, "read").mockImplementation(() => {
      throw new Error("EACCES reading credential");
    });
    child.exit(0);
    await new Promise((resolve) => setImmediate(resolve));
    expect(read).toHaveBeenCalledTimes(2);
    expect(daemon.state()).toBe("crashed");
    expect(vi.getTimerCount()).toBe(1);

    read.mockRestore();
    vi.advanceTimersByTime(restartDelay(1));
    expect(children).toHaveLength(1);
    vi.advanceTimersByTime(restartDelay(2) - restartDelay(1));
    expect(children).toHaveLength(2);
    children[1]!.status("connected");
    expect(daemon.connection()).toBe("online");
  });

  it("restarts a crashed daemon with backoff", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { daemon, ctx, children } = setup();
    await daemon.start(ctx);
    children[0]!.exit(1);
    expect(daemon.state()).toBe("crashed");
    vi.advanceTimersByTime(restartDelay(1));
    expect(children).toHaveLength(2);
    children[1]!.exit(1);
    vi.advanceTimersByTime(restartDelay(2) - 1);
    expect(children).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(children).toHaveLength(3);
  });

  it("applies new folders once running tasks finish", async () => {
    const { daemon, ctx, bus, children } = setup();
    await daemon.start(ctx);
    children[0]!.status("connected", 1);
    bus.emit("grants.changed");
    await new Promise((resolve) => setImmediate(resolve));
    expect(children[0]!.stopped).toBe(false);
    children[0]!.status("connected", 0);
    await vi.waitFor(() => expect(children).toHaveLength(2));
    expect(children[0]!.stopped).toBe(true);
  });

  it("stops the daemon by closing its stdin", async () => {
    const { daemon, ctx, children } = setup();
    await daemon.start(ctx);
    await daemon.stop();
    expect(children[0]!.stopped).toBe(true);
    expect(children[0]!.killed).toBe(false);
    expect(daemon.state()).toBe("stopped");
    expect(daemon.connection()).toBe("disconnected");
  });

  it("sends the structured stop-tasks shutdown reason before closing stdin", async () => {
    const { daemon, ctx, children } = setup();
    await daemon.start(ctx);
    await daemon.stopTasksAndTerminate();
    expect(children[0]!.written).toContainEqual({
      type: "shutdown",
      reason: "desktop_quit_stop_tasks",
    });
    expect(children[0]!.stopped).toBe(true);
    expect(daemon.state()).toBe("stopped");
    // Host teardown calls stop() afterwards; it stays a no-op.
    await daemon.stop();
    expect(daemon.state()).toBe("stopped");
  });

  it("arms stop-tasks shutdown reason without closing stdin so local models can stop via live daemon before stop()", async () => {
    const { daemon, ctx, children } = setup();
    await daemon.start(ctx);
    const child = children[0]!;
    child.status("connected", 1);

    daemon.prepareStopTasksOnQuit();
    expect(child.written).toContainEqual({
      type: "shutdown",
      reason: DAEMON_STOP_TASKS_SHUTDOWN_REASON,
    });
    expect(child.written).toContainEqual({ type: "computer_use.stop_all" });
    // Daemon remains alive until host.stop() terminates it.
    expect(child.stopped).toBe(false);
    expect(child.killed).toBe(false);
    expect(daemon.state()).toBe("ready");

    await daemon.stop();
    expect(child.stopped).toBe(true);
    expect(daemon.state()).toBe("stopped");
  });

  it("propagates update_install on stopTasksAndTerminate and host_restart on stop('update')", async () => {
    const first = setup();
    await first.daemon.start(first.ctx);
    await first.daemon.stopTasksAndTerminate(
      DAEMON_UPDATE_INSTALL_SHUTDOWN_REASON,
    );
    expect(first.children[0]!.written).toContainEqual({
      type: "shutdown",
      reason: DAEMON_UPDATE_INSTALL_SHUTDOWN_REASON,
    });
    expect(first.children[0]!.stopped).toBe(true);

    const second = setup();
    await second.daemon.start(second.ctx);
    await second.daemon.stop("update");
    expect(second.children[0]!.written).toContainEqual({
      type: "shutdown",
      reason: DAEMON_HOST_RESTART_SHUTDOWN_REASON,
    });
    expect(second.children[0]!.stopped).toBe(true);
  });

  it("sends drain_enter, drain_exit, interrupt_for_update, and propagates shutdownReason on reloadBinary", async () => {
    const { daemon, ctx, children } = setup();
    await daemon.start(ctx);
    const child = children[0]!;
    child.status("connected", 1);

    daemon.enterUpdateDrain(DAEMON_UPDATE_INSTALL_SHUTDOWN_REASON);
    expect(child.written).toContainEqual({
      type: "drain_enter",
      reason: DAEMON_UPDATE_INSTALL_SHUTDOWN_REASON,
    });

    daemon.exitUpdateDrain();
    expect(child.written).toContainEqual({ type: "drain_exit" });

    // interruptActiveForUpdate waits for active work to reach 0.
    let interruptResolved = false;
    const interruptPromise = daemon
      .interruptActiveForUpdate(DAEMON_UPDATE_INSTALL_SHUTDOWN_REASON, 2_000)
      .then(() => {
        interruptResolved = true;
      });
    expect(child.written).toContainEqual({
      type: "interrupt_for_update",
      reason: DAEMON_UPDATE_INSTALL_SHUTDOWN_REASON,
    });
    expect(interruptResolved).toBe(false);
    child.status("connected", 0);
    await interruptPromise;
    expect(interruptResolved).toBe(true);

    // reloadBinary forwards explicit shutdownReason to the terminating daemon.
    const nextSpawn = vi.fn(() => child);
    daemon.reloadBinary({
      spawn: nextSpawn,
      whenIdle: false,
      shutdownReason: DAEMON_UPDATE_INSTALL_SHUTDOWN_REASON,
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(child.written).toContainEqual({
      type: "shutdown",
      reason: DAEMON_UPDATE_INSTALL_SHUTDOWN_REASON,
    });
    await daemon.stop();
  });

  it("recovers from a hung daemon whose onExit never fires after SIGKILL via the hard kill fallback timeout and keeps #restart() unblocked", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const { daemon, ctx, bus, children } = setup();
      await daemon.start(ctx);
      const hungChild = children[0]!;
      hungChild.status("connected", 0);
      // Simulate a wedged child whose stdin EOF and SIGKILL never emit onExit.
      hungChild.stop = () => {
        hungChild.stopped = true;
      };
      hungChild.kill = () => {
        hungChild.killed = true;
      };

      // Trigger #restart() via grants.changed (idle -> immediate restart).
      bus.emit("grants.changed");
      await new Promise((resolve) => setImmediate(resolve));
      expect(hungChild.stopped).toBe(true);
      expect(hungChild.killed).toBe(false);

      // After DAEMON_STOP_GRACE_MS (8 s), SIGKILL is sent.
      await vi.advanceTimersByTimeAsync(DAEMON_STOP_GRACE_MS);
      expect(hungChild.killed).toBe(true);
      expect(children).toHaveLength(1);

      // After KILL_FALLBACK_MS (2 s), #terminate() unblocks even without onExit,
      // logs computer_daemon.kill_timeout, and #restart() launches a new daemon.
      await vi.advanceTimersByTimeAsync(KILL_FALLBACK_MS);
      expect(ctx.log.warn).toHaveBeenCalledWith(
        "computer_daemon.kill_timeout",
        {
          grace_ms: DAEMON_STOP_GRACE_MS,
          kill_fallback_ms: KILL_FALLBACK_MS,
        },
      );
      expect(children).toHaveLength(2);
      children[1]!.status("connected", 0);
      expect(daemon.state()).toBe("ready");
      expect(daemon.connection()).toBe("online");

      // A subsequent restart still runs cleanly (#restarting is not deadlocked).
      bus.emit("computer.renamed");
      await new Promise((resolve) => setImmediate(resolve));
      expect(children).toHaveLength(3);

      await daemon.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

const PERMISSIONS: SystemPermission[] = [
  { id: "screen_recording", state: "denied", relaunch_required: false },
  { id: "accessibility", state: "granted", relaunch_required: false },
];

const fakePermissions = () => {
  const calls: string[] = [];
  return {
    calls,
    permissions: {
      status: () => PERMISSIONS,
      prompt: async (id: SystemPermissionId) => {
        calls.push(`prompt ${id}`);
        return PERMISSIONS;
      },
      openSettings: async (id: SystemPermissionId) => {
        calls.push(`settings ${id}`);
        if (id === "accessibility") throw new Error("no handler");
        return PERMISSIONS;
      },
    },
  };
};

describe("ComputerDaemonModule permission requests", () => {
  const started = async (
    options: { relaunch?: () => void; permissions?: boolean } = {},
  ) => {
    const fake = fakePermissions();
    const context = setup({
      ...(options.permissions === false
        ? {}
        : { permissions: fake.permissions }),
      ...(options.relaunch ? { relaunch: options.relaunch } : {}),
    });
    await context.daemon.start(context.ctx);
    return { ...context, child: context.children[0]!, calls: fake.calls };
  };
  const answered = async (child: FakeChild, count: number) => {
    await vi.waitFor(() => expect(child.written).toHaveLength(count));
    return child.written;
  };

  it("prepares the desktop Kit only on explicit daemon request", async () => {
    const tool = { python: "/kit/python", module_dir: "/kit/module" };
    const prepareLocalmodelsKit = vi.fn(async () => tool);
    const home = path.resolve("quick-install");
    const { daemon, ctx, children } = setup({
      localmodelsKit: { home, prepareLocalmodelsKit },
      env: {
        LINGER_LOCALMODELS_STATE:
          localmodelsTool.localmodelsStateDirectory(home),
      },
    });
    await daemon.start(ctx);
    const child = children[0]!;
    expect(child.written).toEqual([
      { type: "hello", features: ["localmodels.prepare.v1"] },
    ]);
    expect(prepareLocalmodelsKit).not.toHaveBeenCalled();
    child.send({ type: "localmodels.prepare", id: "kit" });
    expect((await answered(child, 2))[1]).toEqual({
      type: "localmodels.prepared",
      id: "kit",
      ok: true,
      ...tool,
    });
  });

  it.each([
    undefined,
    path.resolve("other", "runtime", "localmodels", "state"),
  ])(
    "keeps the daemon's own Kit installer for a separate model state (%s)",
    async (state) => {
      const prepareLocalmodelsKit = vi.fn(async () => undefined);
      const { daemon, ctx, children } = setup({
        localmodelsKit: {
          home: path.resolve("quick-install"),
          prepareLocalmodelsKit,
        },
        env: state ? { LINGER_LOCALMODELS_STATE: state } : {},
      });
      await daemon.start(ctx);
      const child = children[0]!;
      expect(child.written).toEqual([]);
      child.send({ type: "localmodels.prepare", id: "kit" });
      expect(prepareLocalmodelsKit).not.toHaveBeenCalled();
    },
  );

  it("offers the permissions feature once after spawn", async () => {
    const { child } = await started();
    expect(child.written).toEqual([
      { type: "hello", features: ["permissions.v1"] },
    ]);
  });

  it("sends no hello without the app's permissions", async () => {
    const { child } = await started({ permissions: false });
    expect(child.written).toEqual([]);
    child.send({ type: "permission.request", id: "r1", op: "status" });
    expect((await answered(child, 1))[0]).toEqual({
      type: "permission.response",
      id: "r1",
      ok: false,
      error: "unsupported",
    });
  });

  it("answers each request with the current permissions", async () => {
    const { child, calls } = await started();
    child.send({ type: "permission.request", id: "r1", op: "status" });
    child.send({
      type: "permission.request",
      id: "r2",
      op: "prompt",
      permission: "screen_recording",
    });
    const written = await answered(child, 3);
    expect(written.slice(1)).toEqual([
      {
        type: "permission.response",
        id: "r1",
        ok: true,
        permissions: PERMISSIONS,
      },
      {
        type: "permission.response",
        id: "r2",
        ok: true,
        permissions: PERMISSIONS,
      },
    ]);
    expect(calls).toEqual(["prompt screen_recording"]);
  });

  it("reports failures and unknown requests with a short code", async () => {
    const { child } = await started();
    child.send({
      type: "permission.request",
      id: "r1",
      op: "open_settings",
      permission: "accessibility",
    });
    child.send({ type: "permission.request", id: "r2", op: "erase" });
    child.send({
      type: "permission.request",
      id: "r3",
      op: "prompt",
      permission: "camera",
    });
    child.send({ type: "permission.request", id: "r4", op: "relaunch" });
    const written = await answered(child, 5);
    expect(
      Object.fromEntries(
        written
          .slice(1)
          .map((m) => [
            (m as { id: string }).id,
            (m as { error: string }).error,
          ]),
      ),
    ).toEqual({
      r1: "failed",
      r2: "unsupported",
      r3: "invalid_permission",
      r4: "unsupported",
    });
  });

  it("relaunches only after answering", async () => {
    const order: string[] = [];
    const { child } = await started({
      relaunch: () => order.push(`relaunch after ${child.written.length}`),
    });
    child.send({ type: "permission.request", id: "r1", op: "relaunch" });
    await vi.waitFor(() => expect(order).toHaveLength(1));
    expect(child.written[1]).toEqual({
      type: "permission.response",
      id: "r1",
      ok: true,
      permissions: PERMISSIONS,
    });
    expect(order).toEqual(["relaunch after 2"]);
  });

  it("survives a daemon that no longer reads its stdin", async () => {
    const { child, daemon } = await started();
    child.failWrites = true;
    child.send({ type: "permission.request", id: "r1", op: "status" });
    await new Promise((resolve) => setImmediate(resolve));
    child.status("connected", 1);
    expect(daemon.connection()).toBe("online");
    expect(daemon.running()).toBe(1);
  });
});

describe("connectionState", () => {
  it("maps Gateway states to the status the web app reads", () => {
    expect(connectionState("connected")).toBe("online");
    expect(connectionState("connecting")).toBe("connecting");
    expect(connectionState("authentication-failed")).toBe("auth_failed");
    expect(connectionState("upgrade-required")).toBe("upgrade_required");
    expect(connectionState("identity-conflict")).toBe("identity_conflict");
  });
});

describe("restartDelay", () => {
  it("doubles up to a minute", () => {
    expect([1, 2, 3, 8].map(restartDelay)).toEqual([
      1_000, 2_000, 4_000, 60_000,
    ]);
  });
});

it("keeps handling daemon status after the log disk fills up", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "spawn-daemon-"));
  const log = path.join(directory, "computer-daemon.log");
  const { createWriteStream } = fs;
  const { spawn } = childProcess;
  const openLog = vi.spyOn(fs, "createWriteStream").mockImplementationOnce(() =>
    createWriteStream(log, {
      fs: {
        open: fs.open,
        close: fs.close,
        write: (_fd, _buffer, _offset, _length, _position, callback) => {
          callback(
            Object.assign(new Error("no space left"), { code: "ENOSPC" }),
            0,
          );
        },
      },
    }),
  );
  const launch = vi.spyOn(childProcess, "spawn").mockImplementationOnce(() =>
    spawn(process.execPath, [
      "-e",
      `process.stderr.write("daemon started\\n");
       process.stdin.once("data", () => console.log('{"type":"status"}'));`,
    ]),
  );
  try {
    const child = spawnDaemon(process.execPath, log)("config.json", {});
    const stream = openLog.mock.results[0]!.value;
    await new Promise<void>((resolve) => stream.once("close", resolve));
    const status = new Promise<string>((resolve) => child.onLine(resolve));
    const exit = new Promise<number | null>((resolve) => child.onExit(resolve));
    child.write("status");
    await expect(status).resolves.toBe('{"type":"status"}');
    child.stop();
    await expect(exit).resolves.toBe(0);
  } finally {
    launch.mockRestore();
    openLog.mockRestore();
    rmSync(directory, { recursive: true, force: true });
  }
});

const closeWriteStream = async (
  stream: fs.WriteStream | undefined,
): Promise<void> => {
  if (!stream || stream.closed) return;
  const closed = new Promise<void>((resolve) => stream.once("close", resolve));
  if (!stream.destroyed) stream.destroy();
  await closed;
};

it("drains more than 64 KiB of stderr after ENOSPC without deadlocking and still captures exit reason", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "spawn-daemon-"));
  const log = path.join(directory, "computer-daemon.log");
  const { createWriteStream } = fs;
  const { spawn } = childProcess;
  const openLog = vi.spyOn(fs, "createWriteStream").mockImplementationOnce(() =>
    createWriteStream(log, {
      fs: {
        open: fs.open,
        close: fs.close,
        write: (_fd, _buffer, _offset, _length, _position, callback) => {
          callback(
            Object.assign(new Error("no space left"), { code: "ENOSPC" }),
            0,
          );
        },
      },
    }),
  );
  const launch = vi.spyOn(childProcess, "spawn").mockImplementationOnce(() =>
    spawn(
      process.execPath,
      [
        "-e",
        `const readline = require("node:readline");
         process.stderr.write("daemon started\\n");
         const chunk = "2026/11/17 20:26:26 INFO " + "x".repeat(4070) + "\\n";
         readline.createInterface({ input: process.stdin }).on("line", async (line) => {
           if (line === "burst") {
             for (let i = 0; i < 64; i++) {
               await new Promise((resolve, reject) =>
                 process.stderr.write(chunk, (err) => (err ? reject(err) : resolve())),
               );
             }
             console.log('{"type":"status"}');
           } else if (line === "crash") {
             process.stderr.write("fatal: disk full exit\\n", () => process.exit(1));
           }
         });`,
      ],
      { detached: process.platform !== "win32", windowsHide: true },
    ),
  );
  let child: DaemonChild | undefined;
  let stream: fs.WriteStream | undefined;
  let exited = false;
  try {
    child = spawnDaemon(process.execPath, log)("config.json", {});
    const logStream: fs.WriteStream = openLog.mock.results[0]!.value;
    stream = logStream;
    if (!logStream.closed) {
      await new Promise<void>((resolve) => logStream.once("close", resolve));
    }
    const status = new Promise<string>((resolve) => child!.onLine(resolve));
    const exit = new Promise<[number | null, string?]>((resolve) =>
      child!.onExit((...result) => {
        exited = true;
        resolve(result);
      }),
    );
    child.write("burst");
    await expect(status).resolves.toBe('{"type":"status"}');
    child.write("crash");
    await expect(exit).resolves.toEqual([1, "fatal: disk full exit"]);
  } finally {
    if (!exited) child?.kill();
    await closeWriteStream(stream);
    launch.mockRestore();
    openLog.mockRestore();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("does not pause stderr or buffer unboundedly when the log stream stalls under backpressure", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "spawn-daemon-"));
  const log = path.join(directory, "computer-daemon.log");
  const { createWriteStream, write: realWrite } = fs;
  const { spawn } = childProcess;
  let released = false;
  const pendingWrites: (() => void)[] = [];
  const releaseWrites = (): void => {
    released = true;
    for (const resume of pendingWrites.splice(0)) resume();
  };
  const openLog = vi.spyOn(fs, "createWriteStream").mockImplementationOnce(() =>
    createWriteStream(log, {
      fs: {
        open: fs.open,
        close: fs.close,
        write: (fd, buffer, offset, length, position, callback) => {
          if (released) {
            realWrite(fd, buffer, offset, length, position, callback);
            return;
          }
          pendingWrites.push(() =>
            realWrite(fd, buffer, offset, length, position, callback),
          );
        },
      },
    }),
  );
  // The rotating writer queues chunks above the stalled file sink.
  const openWriter = vi.spyOn(daemonLog, "createRotatingLogStream");
  const launch = vi.spyOn(childProcess, "spawn").mockImplementationOnce(() =>
    spawn(
      process.execPath,
      [
        "-e",
        `const readline = require("node:readline");
         const chunk = "2026/11/17 20:26:26 INFO " + "y".repeat(4070) + "\\n";
         readline.createInterface({ input: process.stdin }).on("line", (line) => {
           if (line === "recover") {
             process.stderr.write(
               "2026/11/17 20:26:27 INFO post-stall-recovered\\n",
               () => process.exit(0),
             );
           }
         });
         (async () => {
           for (let i = 0; i < 384; i++) {
             await new Promise((resolve, reject) =>
               process.stderr.write(chunk, (err) => (err ? reject(err) : resolve())),
             );
           }
           console.log('{"type":"status"}');
         })();`,
      ],
      { detached: process.platform !== "win32", windowsHide: true },
    ),
  );
  let child: DaemonChild | undefined;
  let stream: fs.WriteStream | undefined;
  let exited = false;
  try {
    child = spawnDaemon(process.execPath, log)("config.json", {});
    const logStream = openWriter.mock.results[0]!.value;
    stream = openLog.mock.results[0]!.value;
    const status = new Promise<string>((resolve) => child!.onLine(resolve));
    const exit = new Promise<number | null>((resolve) =>
      child!.onExit((code) => {
        exited = true;
        resolve(code);
      }),
    );
    await expect(status).resolves.toBe('{"type":"status"}');
    expect(logStream.writableLength).toBeGreaterThanOrEqual(1024 * 1024);
    expect(logStream.writableLength).toBeLessThanOrEqual(
      1024 * 1024 + 64 * 1024,
    );
    const drained =
      logStream.writableLength === 0
        ? Promise.resolve()
        : new Promise<void>((resolve) => logStream.once("drain", resolve));
    releaseWrites();
    await drained;
    expect(logStream.writableLength).toBe(0);
    child.write("recover");
    await expect(exit).resolves.toBe(0);
    expect(readFileSync(log, "utf8")).toContain("post-stall-recovered\n");
  } finally {
    releaseWrites();
    if (!exited) child?.kill();
    await closeWriteStream(stream);
    launch.mockRestore();
    openWriter.mockRestore();
    openLog.mockRestore();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("fires onExit after flush timeout when the log stream stays stalled on exit", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "spawn-daemon-"));
  const log = path.join(directory, "computer-daemon.log");
  const { createWriteStream } = fs;
  const { spawn } = childProcess;
  let released = false;
  const pendingWrites: (() => void)[] = [];
  const releaseWrites = (): void => {
    released = true;
    for (const resume of pendingWrites.splice(0)) resume();
  };
  const openLog = vi.spyOn(fs, "createWriteStream").mockImplementationOnce(() =>
    createWriteStream(log, {
      fs: {
        open: fs.open,
        close: fs.close,
        write: (_fd, _buffer, _offset, length, _position, callback) => {
          if (released) {
            process.nextTick(() => callback(null, length));
            return;
          }
          pendingWrites.push(() => callback(null, length));
        },
      },
    }),
  );
  const launch = vi.spyOn(childProcess, "spawn").mockImplementationOnce(() =>
    spawn(
      process.execPath,
      [
        "-e",
        `process.stderr.write("2026/11/17 20:26:26 INFO stalled\\n");
         process.stderr.write("fatal: stalled log exit\\n", () => process.exit(1));`,
      ],
      { detached: process.platform !== "win32", windowsHide: true },
    ),
  );
  let child: DaemonChild | undefined;
  let stream: fs.WriteStream | undefined;
  let exited = false;
  let exitCalls = 0;
  try {
    child = spawnDaemon(process.execPath, log, { exitDrainMs: 50 })(
      "config.json",
      {},
    );
    const logStream: fs.WriteStream = openLog.mock.results[0]!.value;
    stream = logStream;
    const exit = new Promise<[number | null, string?]>((resolve) =>
      child!.onExit((...result) => {
        exited = true;
        exitCalls += 1;
        resolve(result);
      }),
    );
    await expect(exit).resolves.toEqual([1, "fatal: stalled log exit"]);
    expect(logStream.destroyed).toBe(true);
    releaseWrites();
    await closeWriteStream(logStream);
    expect(exitCalls).toBe(1);
  } finally {
    releaseWrites();
    if (!exited) child?.kill();
    await closeWriteStream(stream);
    launch.mockRestore();
    openLog.mockRestore();
    rmSync(directory, { recursive: true, force: true });
  }
});

describe.skipIf(process.platform === "win32")("spawnDaemon", () => {
  it("reports the last stderr line as the exit reason", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "spawn-daemon-"));
    const executable = path.join(directory, "daemon");
    writeFileSync(
      executable,
      '#!/bin/sh\necho "starting" >&2\necho "read Computer config: denied" >&2\necho >&2\nexit 1\n',
    );
    chmodSync(executable, 0o755);
    const log = path.join(directory, "logs", "computer-daemon.log");
    const child = spawnDaemon(executable, log)("config.json", {});
    const [code, reason] = await new Promise<[number | null, string?]>(
      (resolve) => child.onExit((...exit) => resolve(exit)),
    );
    expect(code).toBe(1);
    expect(reason).toBe("read Computer config: denied");
    expect(readFileSync(log, "utf8")).toContain("starting\n");
  });

  const exitOf = async (script: string) => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "spawn-daemon-"));
    const executable = path.join(directory, "daemon");
    writeFileSync(executable, `#!/bin/sh\n${script}`);
    chmodSync(executable, 0o755);
    const log = path.join(directory, "logs", "computer-daemon.log");
    const child = spawnDaemon(executable, log)("config.json", {});
    return new Promise<[number | null, string?]>((resolve) =>
      child.onExit((...exit) => resolve(exit)),
    );
  };

  it("never takes a log record for the exit reason", async () => {
    const [code, reason] = await exitOf(
      [
        'echo "2026/11/17 20:26:26 INFO local_models.job_finished action=download exit_code=0" >&2',
        'echo "2026/11/17 20:29:38 WARN runtime.diagnostic type=pi status=ready" >&2',
        "kill -9 $$",
      ].join("\n"),
    );
    expect(code).toBeNull();
    expect(reason).toBeUndefined();
  });

  it("keeps the error the daemon printed when log records follow it", async () => {
    const [, reason] = await exitOf(
      [
        'echo "2026/11/17 20:26:26 INFO daemon.started" >&2',
        'echo "read Computer config: private path is not owned by the current user" >&2',
        'echo "2026/11/17 20:26:27 INFO runner.shutdown phase=completed" >&2',
        "exit 1",
      ].join("\n"),
    );
    expect(reason).toBe(
      "read Computer config: private path is not owned by the current user",
    );
  });

  it("reports a Go panic by its panic line, not its stack trace", async () => {
    const [code, reason] = await exitOf(
      [
        'echo "panic: assignment to entry in nil map" >&2',
        "echo >&2",
        'echo "goroutine 1 [running]:" >&2',
        'echo "main.main()" >&2',
        'echo "\t/src/main.go:10 +0x1d" >&2',
        "exit 2",
      ].join("\n"),
    );
    expect(code).toBe(2);
    expect(reason).toBe("panic: assignment to entry in nil map");
  });

  it("rotates computer-daemon.log with bounded size, capped rotations, and 0600 permissions", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "spawn-daemon-rot-"));
    try {
      const executable = path.join(directory, "daemon");
      writeFileSync(
        executable,
        [
          "#!/bin/sh",
          "i=0",
          "while [ $i -lt 40 ]; do",
          '  echo "2026/12/01 12:00:00 INFO daemon.tick seq=$i payload=0123456789abcdef0123456789abcdef" >&2',
          "  i=$((i + 1))",
          "done",
          "exit 0",
          "",
        ].join("\n"),
      );
      chmodSync(executable, 0o755);
      const logsDir = path.join(directory, "logs");
      const log = path.join(logsDir, "computer-daemon.log");
      const child = spawnDaemon(executable, log, {
        maxFileBytes: 300,
        maxRotations: 2,
      })("config.json", {});
      const [code] = await new Promise<[number | null, string?]>((resolve) =>
        child.onExit((...exit) => resolve(exit)),
      );
      expect(code).toBe(0);

      const entries = fs.readdirSync(logsDir).sort();
      expect(entries).toEqual([
        "computer-daemon.1.log",
        "computer-daemon.2.log",
        "computer-daemon.log",
      ]);
      for (const name of entries) {
        const filePath = path.join(logsDir, name);
        const info = statSync(filePath);
        expect(info.size).toBeGreaterThan(0);
        expect(info.size).toBeLessThanOrEqual(450);
        expect(info.mode & 0o777).toBe(0o600);
      }
      expect(readFileSync(log, "utf8")).toContain("seq=39");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("completes #terminate() within STOP_GRACE_MS + KILL_FALLBACK_MS and recovers #restart() even when a detached grandchild holds stdout open", async () => {
    const directory = mkdtempSync(
      path.join(os.tmpdir(), "spawn-daemon-grandchild-"),
    );
    const grandchildPidFile = path.join(directory, "grandchild.pid");
    const launchCountFile = path.join(directory, "launches.log");
    const cleanupPids: number[] = [];
    let daemon: ComputerDaemonModule | undefined;
    try {
      // First launch forks a detached grandchild (separate session/process
      // group) that inherits stdout/stderr and keeps them open, and ignores
      // stdin EOF so #terminate() must SIGKILL the daemon while stdout stays
      // open in the grandchild. Second launch behaves normally and reports
      // connected so we verify #restart() recovers completely.
      const executable = path.join(directory, "daemon.mjs");
      writeFileSync(
        executable,
        [
          `#!${process.execPath}`,
          'import { spawn } from "node:child_process";',
          'import { appendFileSync, readFileSync, writeFileSync } from "node:fs";',
          `const countFile = ${JSON.stringify(launchCountFile)};`,
          `const pidFile = ${JSON.stringify(grandchildPidFile)};`,
          'appendFileSync(countFile, "launch\\n");',
          'const launchNum = readFileSync(countFile, "utf8").trim().split("\\n").length;',
          "if (launchNum === 1) {",
          "  const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {",
          "    detached: true,",
          '    stdio: ["ignore", 1, 2],',
          "  });",
          "  grandchild.unref();",
          '  writeFileSync(pidFile, String(grandchild.pid ?? ""));',
          '  console.log(JSON.stringify({ type: "status", gateway_state: "connected", active_operations: 0 }));',
          "  // Ignore stdin EOF so #terminate() escalates to kill() after grace.",
          "  process.stdin.resume();",
          "  setInterval(() => {}, 1000);",
          "} else {",
          '  console.log(JSON.stringify({ type: "status", gateway_state: "connected", active_operations: 0 }));',
          '  process.stdin.on("end", () => process.exit(0));',
          "  process.stdin.resume();",
          "}",
          "",
        ].join("\n"),
      );
      chmodSync(executable, 0o755);

      const config = new ConfigStore(path.join(directory, "config.json"));
      config.update({
        computerId: "computer-1",
        tenantId: "tenant-1",
        displayName: "Grandchild Test",
        workspaceGrants: [],
      });
      const credentials = new CredentialStore(
        path.join(directory, "credential.json"),
      );
      credentials.write({
        computerId: "computer-1",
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
      const logFile = path.join(directory, "logs", "computer-daemon.log");
      // Use a short stopGraceMs so the real-process test runs quickly while
      // still exercising the full grace -> SIGKILL -> exit + EXIT_DRAIN_MS
      // pipe teardown -> #restart() recovery pipeline.
      const testStopGraceMs = 300;
      const testExitDrainMs = 250;
      const testKillFallbackMs = KILL_FALLBACK_MS;
      daemon = new ComputerDaemonModule({
        spawn: spawnDaemon(executable, logFile, {
          exitDrainMs: testExitDrainMs,
        }),
        credentials,
        directory: path.join(directory, "computer"),
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
        stopGraceMs: testStopGraceMs,
        killFallbackMs: testKillFallbackMs,
      });

      await daemon.start(ctx);
      await vi.waitFor(
        () => {
          expect(daemon!.connection()).toBe("online");
          expect(existsSync(grandchildPidFile)).toBe(true);
        },
        { timeout: 5_000 },
      );
      const grandchildPid = Number(
        readFileSync(grandchildPidFile, "utf8").trim(),
      );
      expect(grandchildPid).toBeGreaterThan(0);
      cleanupPids.push(grandchildPid);

      // Trigger #restart(); without the "exit" + drain timer fallback,
      // "close" never fires because the detached grandchild still holds
      // stdout/stderr open, permanently deadlocking #terminate()/#restart().
      bus.emit("grants.changed");
      await vi.waitFor(
        () => {
          const count = readFileSync(launchCountFile, "utf8")
            .trim()
            .split("\n").length;
          expect(count).toBe(2);
          expect(daemon!.connection()).toBe("online");
        },
        { timeout: testStopGraceMs + testKillFallbackMs + 2_000 },
      );
      // Deterministic contract: SIGKILL escalated after stopGraceMs and the
      // "exit" + exitDrainMs pipe teardown completed before killFallbackMs fired.
      expect(ctx.log.warn).toHaveBeenCalledWith("computer_daemon.kill");
      expect(ctx.log.warn).not.toHaveBeenCalledWith(
        "computer_daemon.kill_timeout",
        expect.anything(),
      );
      expect(EXIT_DRAIN_MS).toBe(1_000);
    } finally {
      await daemon?.stop();
      for (const pid of cleanupPids) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already exited.
        }
      }
      rmSync(directory, { recursive: true, force: true });
    }
  }, 10_000);
});

describe("spawnDaemon Windows tree termination", () => {
  class MockNodeChild extends EventEmitter {
    readonly stdin = new PassThrough();
    readonly stdout = new PassThrough();
    readonly stderr = new PassThrough();
    exitCode: number | null = null;
    signalCode: NodeJS.Signals | null = null;
    readonly kill = vi.fn(() => true);
    readonly unref = vi.fn();
    constructor(readonly pid: number | undefined) {
      super();
    }
  }

  it("spawns non-detached on win32, kills the process tree via taskkill /T /F, and falls back to child.kill on error or non-zero exit", () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "spawn-daemon-win-"));
    try {
      const log = path.join(directory, "computer-daemon.log");

      // Case 1: taskkill succeeds (exit 0) -> no fallback child.kill().
      {
        const daemonChild = new MockNodeChild(4242);
        const killerChild = new MockNodeChild(9001);
        const spawnMock = vi
          .fn()
          .mockReturnValueOnce(daemonChild)
          .mockReturnValueOnce(killerChild);

        const handle = spawnDaemon("C:\\Linger\\daemon.exe", log, {
          platform: "win32",
          spawnProcess: spawnMock as unknown as typeof childProcess.spawn,
        })("C:\\Linger\\config.json", { SystemRoot: "D:\\Win" });

        expect(spawnMock).toHaveBeenNthCalledWith(
          1,
          "C:\\Linger\\daemon.exe",
          ["--config", "C:\\Linger\\config.json"],
          expect.objectContaining({ detached: false, windowsHide: true }),
        );

        handle.kill();
        expect(spawnMock).toHaveBeenNthCalledWith(
          2,
          "D:\\Win\\System32\\taskkill.exe",
          ["/PID", "4242", "/T", "/F"],
          { stdio: "ignore", windowsHide: true, shell: false },
        );
        expect(killerChild.unref).toHaveBeenCalledOnce();
        killerChild.emit("close", 0, null);
        expect(daemonChild.kill).not.toHaveBeenCalled();

        daemonChild.exitCode = 0;
        daemonChild.emit("close", 0, null);
      }

      // Case 2: taskkill emits spawn error -> falls back to direct child.kill("SIGKILL").
      {
        const daemonChild = new MockNodeChild(4243);
        const killerChild = new MockNodeChild(9002);
        const spawnMock = vi
          .fn()
          .mockReturnValueOnce(daemonChild)
          .mockReturnValueOnce(killerChild);

        const handle = spawnDaemon("C:\\Linger\\daemon.exe", log, {
          platform: "win32",
          spawnProcess: spawnMock as unknown as typeof childProcess.spawn,
        })("C:\\Linger\\config.json", {});

        handle.kill();
        killerChild.emit("error", new Error("spawn taskkill ENOENT"));
        expect(daemonChild.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");

        daemonChild.exitCode = 1;
        daemonChild.emit("close", 1, null);
      }

      // Case 3: taskkill exits non-zero -> falls back to direct child.kill("SIGKILL").
      {
        const daemonChild = new MockNodeChild(4244);
        const killerChild = new MockNodeChild(9003);
        const spawnMock = vi
          .fn()
          .mockReturnValueOnce(daemonChild)
          .mockReturnValueOnce(killerChild);

        const handle = spawnDaemon("C:\\Linger\\daemon.exe", log, {
          platform: "win32",
          spawnProcess: spawnMock as unknown as typeof childProcess.spawn,
        })("C:\\Linger\\config.json", { WINDIR: "E:\\Windows" });

        handle.kill();
        expect(spawnMock).toHaveBeenNthCalledWith(
          2,
          "E:\\Windows\\System32\\taskkill.exe",
          ["/PID", "4244", "/T", "/F"],
          { stdio: "ignore", windowsHide: true, shell: false },
        );
        killerChild.emit("close", 128, null);
        expect(daemonChild.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");

        daemonChild.exitCode = 1;
        daemonChild.emit("close", 1, null);
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("terminateDaemonChild and daemon shutdown options", () => {
  it("aligns stop grace and module stop timeout above Pi stopTree budget", () => {
    expect(DAEMON_STOP_GRACE_MS).toBeGreaterThanOrEqual(8_000);
    expect(DAEMON_STOP_TIMEOUT_MS).toBeGreaterThan(DAEMON_STOP_GRACE_MS);
  });

  it("uses taskkill /PID /T /F on Windows and falls back to child.kill on spawn error", () => {
    const handlers = new Map<string, () => void>();
    const spawnFn = vi.fn(() => ({
      once: (event: string, listener: () => void) => {
        handlers.set(event, listener);
      },
    }));
    const childKill = vi.fn(() => true);
    terminateDaemonChild(
      { pid: 4321, exitCode: null, signalCode: null, kill: childKill },
      {
        platform: "win32",
        systemRoot: "C:\\Windows",
        spawnFn: spawnFn as unknown as typeof childProcess.spawn,
      },
    );
    expect(spawnFn).toHaveBeenCalledWith(
      "C:\\Windows\\System32\\taskkill.exe",
      ["/PID", "4321", "/T", "/F"],
      { shell: false, windowsHide: true, stdio: "ignore" },
    );
    expect(childKill).not.toHaveBeenCalled();

    // If taskkill fails to launch, fall back to direct SIGKILL.
    handlers.get("error")?.();
    expect(childKill).toHaveBeenCalledWith("SIGKILL");
  });

  it("kills the negative process group on POSIX", () => {
    const processKill = vi.fn();
    const childKill = vi.fn(() => true);
    terminateDaemonChild(
      { pid: 9876, exitCode: null, signalCode: null, kill: childKill },
      { platform: "darwin", processKill },
    );
    expect(processKill).toHaveBeenCalledWith(-9876, "SIGKILL");
    expect(childKill).not.toHaveBeenCalled();
  });

  it("signals stop_managed_services only on explicit quit and preserves them on update", async () => {
    const writtenQuit: string[] = [];
    const writtenUpdate: string[] = [];

    const makeStubChild = (sink: string[]): DaemonChild => {
      let exitListener: ((code: number | null) => void) | undefined;
      return {
        onExit: (listener) => {
          exitListener = listener;
        },
        onLine: () => {},
        write: (line) => {
          sink.push(line);
        },
        stop: () => {
          exitListener?.(0);
        },
        kill: () => {
          exitListener?.(null);
        },
      };
    };

    const runWithReason = async (
      reason: "quit" | "update",
      sink: string[],
    ): Promise<void> => {
      const dir = mkdtempSync(path.join(os.tmpdir(), "daemon-stop-reason-"));
      try {
        const config = new ConfigStore(path.join(dir, "config.json"), {
          computerId: "cmp-1",
          tenantId: "t-1",
          serverUrl: "http://127.0.0.1:3000",
        });
        const credentials = new CredentialStore(
          path.join(dir, "credential.json"),
        );
        credentials.write({
          computerId: "cmp-1",
          token: "t".repeat(32),
          gatewayUrl: "ws://127.0.0.1:4000",
        });
        const daemon = new ComputerDaemonModule({
          spawn: () => makeStubChild(sink),
          credentials,
          directory: dir,
        });
        expect(daemon.stopTimeoutMs).toBe(DAEMON_STOP_TIMEOUT_MS);
        const ctx: ModuleContext = {
          config,
          log: {
            info: vi.fn(),
            warn: vi.fn(),
            error: vi.fn(),
          },
          bus: new EventBus(),
          get: () => {
            throw new Error("unused");
          },
        };
        await daemon.start(ctx);
        await daemon.stop(reason);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    await runWithReason("quit", writtenQuit);
    await runWithReason("update", writtenUpdate);

    expect(
      writtenQuit.some((line) => {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        return (
          parsed.type === "shutdown" && parsed.stop_managed_services === true
        );
      }),
    ).toBe(true);
    expect(
      writtenUpdate.some((line) => {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        return (
          parsed.type === "shutdown" && parsed.stop_managed_services === true
        );
      }),
    ).toBe(false);
  });
});

describe("ComputerDaemonModule Computer Use tracking", () => {
  it("tracks computer_use_apps from status lines, sends stop commands, and clears on exit", async () => {
    const { daemon, ctx, bus, children } = setup();
    const events: unknown[] = [];
    bus.on("computer_use.changed", (apps) => events.push(apps));

    await daemon.start(ctx);
    expect(children).toHaveLength(1);
    const child = children[0]!;
    expect(daemon.computerUseApps()).toEqual([]);

    child.send({
      type: "status",
      gateway_state: "connected",
      active_operations: 1,
      computer_use_apps: [
        {
          bundle_id: "com.apple.Notes",
          app_name: "Notes",
          pid: 101,
          window_ids: [42, 43],
        },
        {
          bundle_id: "com.apple.Safari",
          app_name: "Safari",
          pid: 202,
          window_ids: [77],
        },
      ],
    });
    expect(daemon.computerUseApps()).toEqual([
      {
        bundleId: "com.apple.Notes",
        appName: "Notes",
        pid: 101,
        windowIds: [42, 43],
      },
      {
        bundleId: "com.apple.Safari",
        appName: "Safari",
        pid: 202,
        windowIds: [77],
      },
    ]);
    expect(events).toHaveLength(1);

    // Repeating an identical snapshot does not emit a duplicate event.
    child.send({
      type: "status",
      gateway_state: "connected",
      active_operations: 1,
      computer_use_apps: [
        {
          bundle_id: "com.apple.Notes",
          app_name: "Notes",
          pid: 101,
          window_ids: [42, 43],
        },
        {
          bundle_id: "com.apple.Safari",
          app_name: "Safari",
          pid: 202,
          window_ids: [77],
        },
      ],
    });
    expect(events).toHaveLength(1);

    daemon.stopComputerUseApp({ bundleId: "com.apple.Notes", pid: 101 });
    daemon.stopAllComputerUse();
    expect(child.written).toContainEqual({
      type: "computer_use.stop_app",
      bundle_id: "com.apple.Notes",
      pid: 101,
    });
    expect(child.written).toContainEqual({ type: "computer_use.stop_all" });

    // Daemon exit clears active Computer Use apps immediately.
    child.exit(1);
    expect(daemon.computerUseApps()).toEqual([]);
    expect(events).toHaveLength(2);
    expect(events[1]).toEqual([]);

    await daemon.stop();
  });
});

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

function proxyRequest(
  proxy: URL,
  target: string,
  authenticated = true,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const auth = Buffer.from(`${proxy.username}:${proxy.password}`).toString(
      "base64",
    );
    const req = request({
      hostname: proxy.hostname,
      port: proxy.port,
      method: target.startsWith("http://") ? "GET" : "CONNECT",
      path: target,
      headers: authenticated ? { "Proxy-Authorization": "Basic " + auth } : {},
      agent: false,
    });
    req.on("error", reject);
    req.on("response", (res) => {
      res.resume();
      resolve(res.statusCode!);
    });
    req.on("connect", (res, socket) => {
      socket.destroy();
      resolve(res.statusCode!);
    });
    req.end();
  });
}

describe("ComputerDaemonModule system proxy", () => {
  it("routes each new connection using the requested origin, including after a PAC change", async () => {
    const targets: string[] = [];
    const upstreams = [createServer(), createServer()];
    for (const [index, server] of upstreams.entries()) {
      server.on("connect", (req, socket) => {
        targets.push(`${index}:${req.url}`);
        expect(req.headers["proxy-authorization"]).toBeUndefined();
        socket.end("HTTP/1.1 200 Connection Established\r\n\r\n");
      });
    }
    const [first, second] = await Promise.all(upstreams.map(listen));
    const direct = createServer();
    const directPort = await listen(direct);
    let providerPort = first;
    const resolveProxy = vi.fn(async (url: string) => {
      if (url.startsWith("wss:")) return "SOCKS5 127.0.0.1:1";
      if (url === "https://provider.example")
        return `PROXY 127.0.0.1:${providerPort}`;
      if (url === "https://custom.example:8443")
        return `PROXY 127.0.0.1:${second}`;
      return "DIRECT";
    });
    const { daemon, ctx, children, bus } = setup({ resolveProxy });
    try {
      await daemon.start(ctx);
      await vi.waitFor(() => expect(children).toHaveLength(1));
      const childEnv = children[0]!.env;
      expect(childEnv.HTTPS_PROXY).toBeUndefined();
      expect(childEnv.HTTP_PROXY).toBeUndefined();
      const proxy = new URL(childEnv.LINGER_RUNTIME_HTTPS_PROXY!);
      expect(childEnv.LINGER_RUNTIME_HTTP_PROXY).toBe(
        childEnv.LINGER_RUNTIME_HTTPS_PROXY,
      );
      expect(proxy.hostname).toBe("127.0.0.1");
      expect(proxy.password).not.toBe("");
      expect(await proxyRequest(proxy, "provider.example:443", false)).toBe(
        407,
      );
      expect(
        await Promise.all([
          proxyRequest(proxy, "provider.example:443"),
          proxyRequest(proxy, "custom.example:8443"),
        ]),
      ).toEqual([200, 200]);
      providerPort = second;
      expect(await proxyRequest(proxy, "provider.example:443")).toBe(200);
      expect(await proxyRequest(proxy, `127.0.0.1:${directPort}`)).toBe(200);
      expect(targets.sort()).toEqual([
        "0:provider.example:443",
        "1:custom.example:8443",
        "1:provider.example:443",
      ]);
      bus.emit("computer.runtime");
      await vi.waitFor(() => expect(children).toHaveLength(2));
      await expect(
        proxyRequest(proxy, "provider.example:443"),
      ).rejects.toThrow();
      expect(children[1]!.env.LINGER_RUNTIME_HTTPS_PROXY).not.toBe(
        childEnv.LINGER_RUNTIME_HTTPS_PROXY,
      );
    } finally {
      await daemon.stop();
      direct.close();
      for (const server of upstreams) server.close();
    }
  });

  it("uses IPv6 SOCKS5 addresses for both the proxy and CONNECT target", async () => {
    const requests: Buffer[] = [];
    const socks = createTCPServer((socket) => {
      socket.once("data", () => {
        socket.write(Buffer.from([5, 0]));
        socket.once("data", (bytes) => {
          requests.push(Buffer.from(bytes));
          socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
          socket.once("data", () =>
            socket.end("HTTP/1.1 204 No Content\r\n\r\n"),
          );
        });
      });
    });
    const { hostLiteral, port } = await listenIpv6OrMappedLoopback(socks);
    const relay = await openDaemonProxy(
      {},
      async () => `SOCKS5 ${hostLiteral}:${port}`,
      [],
    );
    try {
      const proxy = new URL(relay.env.LINGER_RUNTIME_HTTPS_PROXY!);
      expect(await proxyRequest(proxy, "[2001:db8::1]:443")).toBe(200);
      expect(await proxyRequest(proxy, "http://service.example/")).toBe(204);
      expect(requests[0]?.toString("hex")).toBe(
        "0501000420010db800000000000000000000000101bb",
      );
    } finally {
      relay.close?.();
      socks.close();
    }
  });

  it("uses IPv4 for SOCKS4 HTTP and CONNECT even when DNS prefers IPv6", async () => {
    const packets: Buffer[] = [];
    const socks = createTCPServer((socket) => {
      socket.once("data", (bytes) => {
        packets.push(Buffer.from(bytes));
        socket.write(Buffer.from([0, 90, 0, 0, 0, 0, 0, 0]));
        socket.once("data", () =>
          socket.end("HTTP/1.1 204 No Content\r\n\r\n"),
        );
      });
    });
    await new Promise<void>((resolve, reject) =>
      socks.once("error", reject).listen(0, "127.0.0.1", resolve),
    );
    const { port } = socks.address() as AddressInfo;
    const relay = await openDaemonProxy(
      {},
      async () => `SOCKS 127.0.0.1:${port}`,
      [],
    );
    const order = getDefaultResultOrder();
    try {
      setDefaultResultOrder("ipv6first");
      const proxy = new URL(relay.env.LINGER_RUNTIME_HTTPS_PROXY!);
      expect(await proxyRequest(proxy, "localhost:443")).toBe(200);
      expect(await proxyRequest(proxy, "http://localhost/")).toBe(204);
      expect(await proxyRequest(proxy, "[::1]:443")).toBe(502);
      expect(await proxyRequest(proxy, "http://[::1]/")).toBe(502);
      expect(packets).toHaveLength(2);
      for (const packet of packets) {
        expect(packet.subarray(4, 8)).toEqual(Buffer.from([127, 0, 0, 1]));
      }
    } finally {
      setDefaultResultOrder(order);
      relay.close?.();
      socks.close();
    }
  });

  it("preserves proxy errors after bundling", async ({ onTestFinished }) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "bundled-proxy-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const outfile = path.join(dir, "system-proxy.cjs");
    buildSync({
      entryPoints: [path.join(import.meta.dirname, "system-proxy.ts")],
      bundle: true,
      platform: "node",
      outfile,
    });
    const bundled = createRequire(import.meta.url)(
      outfile,
    ) as typeof import("./system-proxy.js");
    const relay = await bundled.openDaemonProxy({}, async () => "UNKNOWN", []);
    onTestFinished(() => relay.close?.());
    const proxy = new URL(relay.env.LINGER_RUNTIME_HTTPS_PROXY!);
    expect(await proxyRequest(proxy, "provider.example:443", false)).toBe(407);
    expect(await proxyRequest(proxy, "provider.example:443")).toBe(502);
  });

  it("does not bypass PAC on errors or cache a failed lookup", async () => {
    const resolve = vi
      .fn<(url: string) => Promise<string>>()
      .mockResolvedValueOnce("PROXY 127.0.0.1:7890")
      .mockRejectedValueOnce(new Error("no session"))
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValueOnce("UNKNOWN proxy.invalid:1234")
      .mockResolvedValue("DIRECT");
    const target = createServer();
    const port = await listen(target);
    const relay = await openDaemonProxy({}, resolve, [], 25);
    try {
      const proxy = new URL(relay.env.LINGER_RUNTIME_HTTPS_PROXY!);
      const host = `127.0.0.1:${port}`;
      for (let i = 0; i < 3; i++)
        expect(await proxyRequest(proxy, host)).toBe(502);
      expect(await proxyRequest(proxy, host)).toBe(200);
    } finally {
      relay.close?.();
      target.close();
    }
  });

  it("propagates OS system proxy to the spawned daemon and bypasses OS-DIRECT LAN gateway/server hosts", async () => {
    const resolveProxy = vi.fn(async (url: string) =>
      url.includes("192.168.1.2") || url.includes("linger.corp.internal")
        ? "DIRECT"
        : "PROXY 127.0.0.1:7890",
    );
    const { daemon, ctx, config, credentials, children } = setup({
      env: { PATH: "/usr/bin", No_Proxy: "corp.internal" },
      resolveProxy,
    });
    config.update({ serverUrl: "https://linger.corp.internal" });
    credentials.write({
      computerId: "computer-1",
      gatewayUrl: "ws://192.168.1.2:3000/v1/runner-gateway",
      token: TOKEN,
    });
    await daemon.start(ctx);
    await vi.waitFor(() => expect(children).toHaveLength(1));
    expect(children[0]!.env.HTTPS_PROXY).toBe("http://127.0.0.1:7890");
    expect(children[0]!.env.LINGER_RUNTIME_HTTPS_PROXY).not.toBe(
      children[0]!.env.HTTPS_PROXY,
    );
    expect(children[0]!.env.HTTP_PROXY).toBe(children[0]!.env.HTTPS_PROXY);
    expect(children[0]!.env.No_Proxy).toBe(
      "corp.internal,localhost,127.0.0.1,::1,192.168.1.2,linger.corp.internal",
    );
    expect(children[0]!.env.NO_PROXY).toBeUndefined();
    await daemon.stop();
  });

  it("maps Desktop updateChannel to LINGER_LOCALMODELS_UPDATE_CHANNEL and restarts cleanly when idle on channel changes", async () => {
    const { daemon, ctx, bus, config, children } = setup();
    await daemon.start(ctx);
    expect(children).toHaveLength(1);
    expect(children[0]!.env.LINGER_LOCALMODELS_UPDATE_CHANNEL).toBe("stable");

    // Busy operations defer the restart until idle.
    children[0]!.status("connected", 1);
    config.update({ updateChannel: "beta" });
    bus.emit("update.channel_changed", "beta");
    await new Promise((resolve) => setImmediate(resolve));
    expect(children).toHaveLength(1);
    expect(children[0]!.stopped).toBe(false);

    // Once active operations drop to 0, daemon restarts on "next".
    children[0]!.status("connected", 0);
    await vi.waitFor(() => expect(children).toHaveLength(2));
    expect(children[0]!.stopped).toBe(true);
    expect(children[1]!.env.LINGER_LOCALMODELS_UPDATE_CHANNEL).toBe("next");

    // Switching beta -> canary keeps the same effective kit channel ("next"), so no restart.
    config.update({ updateChannel: "canary" });
    bus.emit("update.channel_changed", "canary");
    await new Promise((resolve) => setImmediate(resolve));
    expect(children).toHaveLength(2);

    // Switching back canary -> stable restarts daemon back onto "stable".
    config.update({ updateChannel: "stable" });
    bus.emit("update.channel_changed", "stable");
    await vi.waitFor(() => expect(children).toHaveLength(3));
    expect(children[2]!.env.LINGER_LOCALMODELS_UPDATE_CHANNEL).toBe("stable");
    await daemon.stop();
  });

  it("honors explicit LINGER_LOCALMODELS_UPDATE_CHANNEL and LINGER_UPDATE_CHANNEL env overrides", async () => {
    const { daemon, ctx, config, children } = setup({
      env: {
        HOME: "/Users/me",
        LINGER_LOCALMODELS_UPDATE_CHANNEL: "stable",
        LINGER_UPDATE_CHANNEL: "canary",
      },
    });
    config.update({ updateChannel: "canary" });
    await daemon.start(ctx);
    expect(children).toHaveLength(1);
    expect(children[0]!.env.LINGER_LOCALMODELS_UPDATE_CHANNEL).toBe("stable");
    await daemon.stop();

    const envFallback = setup({
      env: { HOME: "/Users/me", LINGER_UPDATE_CHANNEL: "beta" },
    });
    await envFallback.daemon.start(envFallback.ctx);
    expect(envFallback.children).toHaveLength(1);
    expect(envFallback.children[0]!.env.LINGER_LOCALMODELS_UPDATE_CHANNEL).toBe(
      "next",
    );
    await envFallback.daemon.stop();
  });

  const sha256Hex = (body: string) =>
    createHash("sha256").update(body).digest("hex");

  // Verification seals Kit directories on macOS. Reopen only the disposable
  // fixture directories so teardown can unlink the read-only files.
  const reopenKitFixture = (dir: string) => {
    if (process.platform === "win32" || !existsSync(dir)) return;
    chmodSync(dir, 0o700);
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) reopenKitFixture(path.join(dir, entry.name));
    }
  };

  const stageVerifiedKit = (
    toolsRoot: string,
    shaHex: string,
    version: string,
    sourceCommit: string,
  ) => {
    const kitDir = path.join(toolsRoot, shaHex);
    const pythonRel =
      process.platform === "win32" ? "python/python.exe" : "python/bin/python3";
    const moduleRel = "modules";
    const python = path.join(kitDir, ...pythonRel.split("/"));
    const moduleDir = path.join(kitDir, moduleRel);
    mkdirSync(path.dirname(python), { recursive: true });
    mkdirSync(path.join(moduleDir, "localmodels"), { recursive: true });
    const pythonBody = "#!/bin/sh\necho ok\n";
    const initBody = `__version__ = "${version}"\n`;
    writeFileSync(python, pythonBody, { mode: 0o700 });
    writeFileSync(path.join(moduleDir, "localmodels", "__init__.py"), initBody);
    writeFileSync(
      path.join(moduleDir, "localmodels", "inference.py"),
      "# adapter",
    );
    writeFileSync(
      path.join(moduleDir, "localmodels", "engine-update-policy.json"),
      "{}",
    );
    writeFileSync(
      path.join(kitDir, "package.json"),
      JSON.stringify({ name: "@simplex/localmodels", version }),
    );
    const toolJsonRaw = JSON.stringify({
      schemaVersion: 1,
      platform: process.platform,
      arch: process.arch,
      sourceCommit,
      python: pythonRel,
      moduleDir: moduleRel,
      assets: {
        [pythonRel]: sha256Hex(pythonBody),
        "modules/localmodels/__init__.py": sha256Hex(initBody),
        "modules/localmodels/inference.py": sha256Hex("# adapter"),
        "modules/localmodels/engine-update-policy.json": sha256Hex("{}"),
      },
    });
    const manifestSha256 = sha256Hex(toolJsonRaw);
    writeFileSync(path.join(kitDir, "tool.json"), toolJsonRaw, {
      mode: 0o600,
    });
    return {
      kitDir,
      python,
      moduleDir,
      manifestSha256,
      toolSource: {
        url: `https://downloads.example.com/kits/${version}/${currentKitTarget()}.tgz`,
        sha256: shaHex,
        bytes: 102400,
        version,
        sourceCommit,
        manifestSha256,
        runtimeBaselines: {
          claude: "2.1.282",
          codex: "0.166.0",
          pi: "1.2.0",
        },
      },
    };
  };

  const writeSignedActiveKit = async (
    toolsRoot: string,
    kit: ReturnType<typeof stageVerifiedKit>,
    options: {
      channel?: "next" | "stable";
      npmVersion?: string;
      minLingerVersion?: string;
    } = {},
  ) => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const keyId = "linger-kit-test";
    const target = currentKitTarget();
    const channel = options.channel ?? "next";
    const manifestRaw = `${JSON.stringify(
      {
        schema: 2,
        keyId,
        channel,
        sequence: 201,
        publishedAt: "2026-12-06T01:02:03Z",
        version: kit.toolSource.version,
        npmVersion: options.npmVersion ?? "0.2.11-rc.1",
        sourceCommit: kit.toolSource.sourceCommit,
        compatibility: {
          cliContract: "3.1",
          archiveLayout: "npm-package-v1",
          minLingerVersion: options.minLingerVersion ?? "0.2.2",
          maxLingerVersion: null,
          minDaemonVersion: "0.2.2",
          kitPythonMinor: "3.12",
          maxCatalogModels: 256,
          diskSchemas: {
            runtimeIndex: "localmodels.runtime-index/v1",
            libraryStatus: "localmodels.library-status/v1",
            libraryJob: "localmodels.library-job/v1",
            speechStatus: "localmodels.speech-status/v1",
            ttsStatus: "localmodels.tts-status/v1",
          },
          httpContracts: {
            speechSidecar: 1,
            ttsSidecar: 1,
          },
        },
        capabilities: {
          library: "2.1",
          speech: "1.1",
          tts: "1.0",
        },
        rollout: {
          percent: 100,
          salt: kit.toolSource.version,
        },
        runtimeVersions: {
          claude: "2.1.290",
          codex: "0.170.0",
          pi: "1.3.0",
        },
        runtimeBaselines: kit.toolSource.runtimeBaselines,
        kits: {
          [target]: {
            url: kit.toolSource.url,
            sha256: kit.toolSource.sha256,
            bytes: kit.toolSource.bytes,
            sourceCommit: kit.toolSource.sourceCommit,
            manifestSha256: kit.manifestSha256,
          },
        },
      },
      null,
      2,
    )}\n`;
    const signature = cryptoSign(
      null,
      Buffer.from(manifestRaw, "utf8"),
      privateKey,
    ).toString("base64");
    await writeActiveKitRecord(toolsRoot, {
      schema: ACTIVE_KIT_RECORD_SCHEMA,
      manifestRaw,
      signature,
      target,
      kitDir: kit.kitDir,
      updatedAt: "2026-12-06T01:02:03Z",
    });
    return { keyId, publicKey };
  };

  it.each([true, false])(
    "reconciles signed Kit on restart (Desktop paths %s) before restart so beta->stable never resurrects a retired next kit across two consecutive daemon restarts",
    async (withPaths) => {
      const tempDir = mkdtempSync(
        path.join(os.tmpdir(), "linger-channel-reconcile-"),
      );
      const home = path.join(tempDir, "home");
      const installerDirectory = path.join(tempDir, "installer");
      mkdirSync(home, { recursive: true });
      mkdirSync(installerDirectory, { recursive: true });
      const toolsRoot = localmodelsToolsRoot(home);
      const bundledSha = "a".repeat(64);
      const nextSha = "b".repeat(64);
      const bundledKit = stageVerifiedKit(
        toolsRoot,
        bundledSha,
        "0.2.10",
        "1".repeat(40),
      );
      const nextKit = stageVerifiedKit(
        toolsRoot,
        nextSha,
        "0.2.11rc1",
        "2".repeat(40),
      );
      writeFileSync(
        path.join(installerDirectory, "distribution.json"),
        JSON.stringify({
          platform: process.platform,
          arch: process.arch,
          localmodelsTool: bundledKit.toolSource,
        }),
      );
      const { keyId, publicKey } = await writeSignedActiveKit(
        toolsRoot,
        nextKit,
      );

      const localServer = new LocalServerModule({
        home,
        version: "0.2.5",
        installerDirectory,
        signIn: async () => {},
        kitPublicKeys: { [keyId]: publicKey },
      });
      const { daemon, ctx, bus, config, children } = setup({
        reconcileLocalmodelsRuntime: async (reconcileCtx, env) => {
          await localServer.reconcileLocalmodelsRuntimeEnvironment({
            ctx: reconcileCtx,
            env,
          });
        },
      });

      const stateDirectory = path.join(home, "runtime", "localmodels");
      const baseDirectory = path.join(home, "runtime", "localmodels", "models");
      config.update({
        updateChannel: "beta",
        runtimeEnvironment: withPaths
          ? localmodelsToolEnvironment({
              python: nextKit.python,
              moduleDirectory: nextKit.moduleDir,
              stateDirectory,
              baseDirectory,
            })
          : {},
      });

      try {
        // Mirror index.ts module order: ComputerDaemon starts before LocalServer.
        await daemon.start(ctx);
        await vi.waitFor(() => expect(children).toHaveLength(1), {
          timeout: 5_000,
        });
        expect(children[0]!.env.LINGER_LOCALMODELS_UPDATE_CHANNEL).toBe("next");
        const betaDaemonConfig = JSON.parse(
          readFileSync(children[0]!.configFile, "utf8"),
        ) as { local_models?: { python?: string; module_directory?: string } };
        expect(betaDaemonConfig.local_models?.python).toBe(nextKit.python);
        expect(betaDaemonConfig.local_models?.module_directory).toBe(
          nextKit.moduleDir,
        );
        expect(existsSync(activeKitFilePath(toolsRoot))).toBe(true);

        await localServer.start(ctx);

        // Switch Desktop beta -> stable: Restart #1 must retire active.json and
        // rewrite config.runtimeEnvironment + computer/config.json to bundled 0.2.10.
        config.update({ updateChannel: "stable" });
        bus.emit("update.channel_changed", "stable");
        await vi.waitFor(() => expect(children).toHaveLength(2), {
          timeout: 5_000,
        });
        expect(existsSync(activeKitFilePath(toolsRoot))).toBe(false);
        expect(config.get().runtimeEnvironment?.LINGER_LOCALMODELS_PYTHON).toBe(
          bundledKit.python,
        );
        expect(
          config.get().runtimeEnvironment?.LINGER_LOCALMODELS_MODULE_DIR,
        ).toBe(bundledKit.moduleDir);
        expect(children[1]!.env.LINGER_LOCALMODELS_UPDATE_CHANNEL).toBe(
          "stable",
        );
        const stableRestart1Config = JSON.parse(
          readFileSync(children[1]!.configFile, "utf8"),
        ) as { local_models?: { python?: string; module_directory?: string } };
        expect(stableRestart1Config.local_models?.python).toBe(
          bundledKit.python,
        );
        expect(stableRestart1Config.local_models?.module_directory).toBe(
          bundledKit.moduleDir,
        );

        // Trigger Restart #2 (e.g., workspace grant change): steady-state bundled
        // launch must keep bundled 0.2.10, never resurrect nextSha, and skip
        // redundant installedPinnedTool verification.
        vi.mocked(localmodelsTool.installedPinnedTool).mockClear();
        bus.emit("grants.changed");
        await vi.waitFor(() => expect(children).toHaveLength(3), {
          timeout: 5_000,
        });
        expect(localmodelsTool.installedPinnedTool).not.toHaveBeenCalled();
        expect(config.get().runtimeEnvironment?.LINGER_LOCALMODELS_PYTHON).toBe(
          bundledKit.python,
        );
        expect(
          config.get().runtimeEnvironment?.LINGER_LOCALMODELS_MODULE_DIR,
        ).toBe(bundledKit.moduleDir);
        const stableRestart2Config = JSON.parse(
          readFileSync(children[2]!.configFile, "utf8"),
        ) as { local_models?: { python?: string; module_directory?: string } };
        expect(stableRestart2Config.local_models?.python).toBe(
          bundledKit.python,
        );
        expect(stableRestart2Config.local_models?.module_directory).toBe(
          bundledKit.moduleDir,
        );
        expect(existsSync(activeKitFilePath(toolsRoot))).toBe(false);
      } finally {
        await daemon.stop();
        await localServer.stop("quit");
        reopenKitFixture(toolsRoot);
        removeTempTree(tempDir);
      }
    },
  );

  it("preserves existing working kit paths on Shell upgrade when distribution.json pins a not-yet-unpacked kit", async () => {
    const tempDir = mkdtempSync(
      path.join(os.tmpdir(), "linger-shell-upgrade-preserve-"),
    );
    const home = path.join(tempDir, "home");
    const installerDirectory = path.join(tempDir, "installer");
    mkdirSync(home, { recursive: true });
    mkdirSync(installerDirectory, { recursive: true });
    const toolsRoot = localmodelsToolsRoot(home);
    const oldKit = stageVerifiedKit(
      toolsRoot,
      "c".repeat(64),
      "0.2.10",
      "3".repeat(40),
    );
    const newSha = "d".repeat(64);
    // distribution.json points to a newer kit whose directory is not yet unpacked.
    writeFileSync(
      path.join(installerDirectory, "distribution.json"),
      JSON.stringify({
        platform: process.platform,
        arch: process.arch,
        localmodelsTool: {
          url: `https://downloads.example.com/kits/0.2.11/${currentKitTarget()}.tgz`,
          sha256: newSha,
          bytes: 102400,
          version: "0.2.11",
          sourceCommit: "4".repeat(40),
          manifestSha256: "e".repeat(64),
          runtimeBaselines: {
            claude: "2.1.282",
            codex: "0.166.0",
            pi: "1.2.0",
          },
        },
      }),
    );

    const localServer = new LocalServerModule({
      home,
      version: "0.2.8",
      installerDirectory,
      signIn: async () => {},
    });
    const { daemon, ctx, config, children } = setup({
      reconcileLocalmodelsRuntime: async (reconcileCtx, env) => {
        await localServer.reconcileLocalmodelsRuntimeEnvironment({
          ctx: reconcileCtx,
          env,
        });
      },
    });
    const stateDirectory = path.join(home, "runtime", "localmodels");
    const baseDirectory = path.join(home, "runtime", "localmodels", "models");
    config.update({
      updateChannel: "stable",
      runtimeEnvironment: localmodelsToolEnvironment({
        python: oldKit.python,
        moduleDirectory: oldKit.moduleDir,
        stateDirectory,
        baseDirectory,
      }),
    });

    try {
      await expect(
        localServer.reconcileLocalmodelsRuntimeEnvironment({ ctx }),
      ).resolves.toBe(false);
      expect(config.get().runtimeEnvironment?.LINGER_LOCALMODELS_PYTHON).toBe(
        oldKit.python,
      );
      expect(
        config.get().runtimeEnvironment?.LINGER_LOCALMODELS_MODULE_DIR,
      ).toBe(oldKit.moduleDir);

      // Launching ComputerDaemon before LocalServer must keep oldKit in computer/config.json.
      await daemon.start(ctx);
      await vi.waitFor(() => expect(children).toHaveLength(1), {
        timeout: 5_000,
      });
      const daemonCfg = JSON.parse(
        readFileSync(children[0]!.configFile, "utf8"),
      ) as { local_models?: { python?: string; module_directory?: string } };
      expect(daemonCfg.local_models?.python).toBe(oldKit.python);
      expect(daemonCfg.local_models?.module_directory).toBe(oldKit.moduleDir);
    } finally {
      await daemon.stop();
      await localServer.stop("quit");
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("defers channel reconciliation until after a busy daemon stops and keeps next active across beta->stable->beta while busy", async () => {
    const tempDir = mkdtempSync(
      path.join(os.tmpdir(), "linger-channel-busy-defer-"),
    );
    const home = path.join(tempDir, "home");
    const installerDirectory = path.join(tempDir, "installer");
    mkdirSync(home, { recursive: true });
    mkdirSync(installerDirectory, { recursive: true });
    const toolsRoot = localmodelsToolsRoot(home);
    const bundledKit = stageVerifiedKit(
      toolsRoot,
      "1".repeat(64),
      "0.2.10",
      "1".repeat(40),
    );
    const nextKit = stageVerifiedKit(
      toolsRoot,
      "2".repeat(64),
      "0.2.11rc1",
      "2".repeat(40),
    );
    writeFileSync(
      path.join(installerDirectory, "distribution.json"),
      JSON.stringify({
        platform: process.platform,
        arch: process.arch,
        localmodelsTool: bundledKit.toolSource,
      }),
    );
    const { keyId, publicKey } = await writeSignedActiveKit(toolsRoot, nextKit);

    const localServer = new LocalServerModule({
      home,
      version: "0.2.5",
      installerDirectory,
      signIn: async () => {},
      kitPublicKeys: { [keyId]: publicKey },
    });
    const order: string[] = [];
    const { daemon, ctx, bus, config, children } = setup({
      reconcileLocalmodelsRuntime: async (reconcileCtx, env) => {
        order.push(`reconcile:stopped=${children.at(-1)?.stopped ?? "none"}`);
        await localServer.reconcileLocalmodelsRuntimeEnvironment({
          ctx: reconcileCtx,
          env,
        });
      },
    });
    const stateDirectory = path.join(home, "runtime", "localmodels");
    const baseDirectory = path.join(home, "runtime", "localmodels", "models");
    config.update({
      updateChannel: "beta",
      runtimeEnvironment: localmodelsToolEnvironment({
        python: nextKit.python,
        moduleDirectory: nextKit.moduleDir,
        stateDirectory,
        baseDirectory,
      }),
    });

    try {
      await daemon.start(ctx);
      await localServer.start(ctx);
      await vi.waitFor(() => expect(children).toHaveLength(1), {
        timeout: 5_000,
      });

      // Mark daemon busy with an active Agent Run.
      children[0]!.status("connected", 1);

      // Switching beta -> stable while busy must not delete active.json or mutate config.
      config.update({ updateChannel: "stable" });
      bus.emit("update.channel_changed", "stable");
      await new Promise((resolve) => setImmediate(resolve));
      expect(children).toHaveLength(1);
      expect(children[0]!.stopped).toBe(false);
      expect(existsSync(activeKitFilePath(toolsRoot))).toBe(true);
      expect(config.get().runtimeEnvironment?.LINGER_LOCALMODELS_PYTHON).toBe(
        nextKit.python,
      );

      // Toggling back stable -> beta while still busy keeps active.json and nextKit intact.
      config.update({ updateChannel: "beta" });
      bus.emit("update.channel_changed", "beta");
      await new Promise((resolve) => setImmediate(resolve));
      children[0]!.status("connected", 0);
      await vi.waitFor(() => expect(children).toHaveLength(2), {
        timeout: 5_000,
      });
      expect(existsSync(activeKitFilePath(toolsRoot))).toBe(true);
      expect(config.get().runtimeEnvironment?.LINGER_LOCALMODELS_PYTHON).toBe(
        nextKit.python,
      );
      expect(children[1]!.env.LINGER_LOCALMODELS_UPDATE_CHANNEL).toBe("next");
      const betaRestartCfg = JSON.parse(
        readFileSync(children[1]!.configFile, "utf8"),
      ) as { local_models?: { python?: string } };
      expect(betaRestartCfg.local_models?.python).toBe(nextKit.python);

      // Now switch beta -> stable while children[1] is busy and let work drain:
      // reconciliation must run strictly after children[1] stops and before #writeConfig.
      order.length = 0;
      children[1]!.status("connected", 1);
      config.update({ updateChannel: "stable" });
      bus.emit("update.channel_changed", "stable");
      await new Promise((resolve) => setImmediate(resolve));
      expect(order).toEqual([]);
      expect(existsSync(activeKitFilePath(toolsRoot))).toBe(true);
      expect(config.get().runtimeEnvironment?.LINGER_LOCALMODELS_PYTHON).toBe(
        nextKit.python,
      );

      children[1]!.status("connected", 0);
      await vi.waitFor(() => expect(children).toHaveLength(3), {
        timeout: 5_000,
      });
      expect(order).toEqual(["reconcile:stopped=true"]);
      expect(existsSync(activeKitFilePath(toolsRoot))).toBe(false);
      expect(config.get().runtimeEnvironment?.LINGER_LOCALMODELS_PYTHON).toBe(
        bundledKit.python,
      );
      expect(children[2]!.env.LINGER_LOCALMODELS_UPDATE_CHANNEL).toBe("stable");
      const stableRestartCfg = JSON.parse(
        readFileSync(children[2]!.configFile, "utf8"),
      ) as { local_models?: { python?: string; module_directory?: string } };
      expect(stableRestartCfg.local_models?.python).toBe(bundledKit.python);
      expect(stableRestartCfg.local_models?.module_directory).toBe(
        bundledKit.moduleDir,
      );
    } finally {
      await daemon.stop();
      await localServer.stop("quit");
      reopenKitFixture(toolsRoot);
      removeTempTree(tempDir);
    }
  });

  it("fast-paths steady-state bundled launches without calling installedPinnedTool", async () => {
    const tempDir = mkdtempSync(
      path.join(os.tmpdir(), "linger-bundled-fastpath-"),
    );
    const home = path.join(tempDir, "home");
    const installerDirectory = path.join(tempDir, "installer");
    mkdirSync(home, { recursive: true });
    mkdirSync(installerDirectory, { recursive: true });
    const toolsRoot = localmodelsToolsRoot(home);
    const bundledKit = stageVerifiedKit(
      toolsRoot,
      "f".repeat(64),
      "0.2.10",
      "5".repeat(40),
    );
    writeFileSync(
      path.join(installerDirectory, "distribution.json"),
      JSON.stringify({
        platform: process.platform,
        arch: process.arch,
        localmodelsTool: bundledKit.toolSource,
      }),
    );

    const localServer = new LocalServerModule({
      home,
      version: "0.2.5",
      installerDirectory,
      signIn: async () => {},
    });
    const { daemon, ctx, config, children } = setup({
      reconcileLocalmodelsRuntime: async (reconcileCtx, env) => {
        await localServer.reconcileLocalmodelsRuntimeEnvironment({
          ctx: reconcileCtx,
          env,
        });
      },
    });
    const stateDirectory = path.join(home, "runtime", "localmodels");
    const baseDirectory = path.join(home, "runtime", "localmodels", "models");
    config.update({
      updateChannel: "stable",
      runtimeEnvironment: localmodelsToolEnvironment({
        python: bundledKit.python,
        moduleDirectory: bundledKit.moduleDir,
        stateDirectory,
        baseDirectory,
      }),
    });

    try {
      vi.mocked(localmodelsTool.installedPinnedTool).mockClear();
      await expect(
        localServer.reconcileLocalmodelsRuntimeEnvironment({ ctx }),
      ).resolves.toBe(false);
      expect(localmodelsTool.installedPinnedTool).not.toHaveBeenCalled();

      await daemon.start(ctx);
      await vi.waitFor(() => expect(children).toHaveLength(1), {
        timeout: 5_000,
      });
      expect(localmodelsTool.installedPinnedTool).not.toHaveBeenCalled();
      const daemonCfg = JSON.parse(
        readFileSync(children[0]!.configFile, "utf8"),
      ) as { local_models?: { python?: string; module_directory?: string } };
      expect(daemonCfg.local_models?.python).toBe(bundledKit.python);
      expect(daemonCfg.local_models?.module_directory).toBe(
        bundledKit.moduleDir,
      );
    } finally {
      await daemon.stop();
      await localServer.stop("quit");
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("preserves prior hot-updated kit paths on Shell upgrade when bundled_overtook_active retires active.json before the new bundled kit is unpacked", async () => {
    const tempDir = mkdtempSync(
      path.join(os.tmpdir(), "linger-bundled-overtook-preserve-"),
    );
    const home = path.join(tempDir, "home");
    const installerDirectory = path.join(tempDir, "installer");
    mkdirSync(home, { recursive: true });
    mkdirSync(installerDirectory, { recursive: true });
    const toolsRoot = localmodelsToolsRoot(home);
    const hotUpdatedKit = stageVerifiedKit(
      toolsRoot,
      "7".repeat(64),
      "0.2.11",
      "7".repeat(40),
    );
    const { keyId, publicKey } = await writeSignedActiveKit(
      toolsRoot,
      hotUpdatedKit,
      { channel: "stable", npmVersion: "0.2.11" },
    );
    // Shell upgrade ships distribution.json pinning 0.2.12, not yet unpacked on disk.
    writeFileSync(
      path.join(installerDirectory, "distribution.json"),
      JSON.stringify({
        platform: process.platform,
        arch: process.arch,
        localmodelsTool: {
          url: `https://downloads.example.com/kits/0.2.12/${currentKitTarget()}.tgz`,
          sha256: "8".repeat(64),
          bytes: 102400,
          version: "0.2.12",
          sourceCommit: "8".repeat(40),
          manifestSha256: "9".repeat(64),
          runtimeBaselines: {
            claude: "2.1.282",
            codex: "0.166.0",
            pi: "1.2.0",
          },
        },
      }),
    );

    const localServer = new LocalServerModule({
      home,
      version: "0.2.9",
      installerDirectory,
      signIn: async () => {},
      kitPublicKeys: { [keyId]: publicKey },
    });
    const { daemon, ctx, config, children } = setup({
      reconcileLocalmodelsRuntime: async (reconcileCtx, env) => {
        await localServer.reconcileLocalmodelsRuntimeEnvironment({
          ctx: reconcileCtx,
          env,
        });
      },
    });
    const stateDirectory = path.join(home, "runtime", "localmodels");
    const baseDirectory = path.join(home, "runtime", "localmodels", "models");
    config.update({
      updateChannel: "stable",
      runtimeEnvironment: localmodelsToolEnvironment({
        python: hotUpdatedKit.python,
        moduleDirectory: hotUpdatedKit.moduleDir,
        stateDirectory,
        baseDirectory,
      }),
    });

    try {
      await expect(
        localServer.reconcileLocalmodelsRuntimeEnvironment({ ctx }),
      ).resolves.toBe(false);
      // active.json was retired (bundled_overtook_active, retiredStale=true),
      // yet working 0.2.1 kit paths stay preserved until 0.2.2 is staged.
      expect(existsSync(activeKitFilePath(toolsRoot))).toBe(false);
      expect(config.get().runtimeEnvironment?.LINGER_LOCALMODELS_PYTHON).toBe(
        hotUpdatedKit.python,
      );
      expect(
        config.get().runtimeEnvironment?.LINGER_LOCALMODELS_MODULE_DIR,
      ).toBe(hotUpdatedKit.moduleDir);

      await daemon.start(ctx);
      await vi.waitFor(() => expect(children).toHaveLength(1), {
        timeout: 5_000,
      });
      const daemonCfg = JSON.parse(
        readFileSync(children[0]!.configFile, "utf8"),
      ) as { local_models?: { python?: string; module_directory?: string } };
      expect(daemonCfg.local_models?.python).toBe(hotUpdatedKit.python);
      expect(daemonCfg.local_models?.module_directory).toBe(
        hotUpdatedKit.moduleDir,
      );
    } finally {
      await daemon.stop();
      await localServer.stop("quit");
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it.each(
    [
      {
        name: "active_channel_disallowed",
        channel: "next" as const,
        npmVersion: "0.2.11-rc.1",
        minLingerVersion: "0.2.2",
      },
      {
        name: "active_incompatible",
        channel: "stable" as const,
        npmVersion: "0.2.11",
        minLingerVersion: "9.0.0",
      },
    ].flatMap((kit) => [false, true].map((locked) => ({ ...kit, locked }))),
  )(
    "clears $name paths and keeps the Kit eligible for repair (active.json locked: $locked)",
    async ({ name, channel, npmVersion, minLingerVersion, locked }) => {
      const tempDir = mkdtempSync(
        path.join(os.tmpdir(), `linger-clear-locked-${name}-`),
      );
      const home = path.join(tempDir, "home");
      const installerDirectory = path.join(tempDir, "installer");
      mkdirSync(home, { recursive: true });
      mkdirSync(installerDirectory, { recursive: true });
      const toolsRoot = localmodelsToolsRoot(home);
      const staleKit = stageVerifiedKit(
        toolsRoot,
        "4".repeat(64),
        channel === "next" ? "0.2.11rc1" : "0.2.11",
        "4".repeat(40),
      );
      const { keyId, publicKey } = await writeSignedActiveKit(
        toolsRoot,
        staleKit,
        { channel, npmVersion, minLingerVersion },
      );
      // Bundled 0.2.10 is not unpacked on disk so installedPinnedTool returns undefined.
      writeFileSync(
        path.join(installerDirectory, "distribution.json"),
        JSON.stringify({
          platform: process.platform,
          arch: process.arch,
          localmodelsTool: {
            url: `https://downloads.example.com/kits/0.2.10/${currentKitTarget()}.tgz`,
            sha256: "5".repeat(64),
            bytes: 102400,
            version: "0.2.10",
            sourceCommit: "5".repeat(40),
            manifestSha256: "6".repeat(64),
            runtimeBaselines: {
              claude: "2.1.282",
              codex: "0.166.0",
              pi: "1.2.0",
            },
          },
        }),
      );

      const options = {
        home,
        version: "0.2.5",
        installerDirectory,
        isOnline: () => false,
        signIn: async () => {},
        kitPublicKeys: { [keyId]: publicKey },
      };
      let localServer = new LocalServerModule(options);
      const { ctx, config, directory } = setup();
      const stateDirectory = path.join(home, "runtime", "localmodels");
      const baseDirectory = path.join(home, "runtime", "localmodels", "models");
      config.update({
        updateChannel: "stable",
        runtimeEnvironment: localmodelsToolEnvironment({
          python: staleKit.python,
          moduleDirectory: staleKit.moduleDir,
          stateDirectory,
          baseDirectory,
        }),
      });

      const mode = channel === "next" ? "byok" : "subscription";
      const state = path.join(stateDirectory, "state");
      mkdirSync(state, { recursive: true });
      writeFileSync(
        path.join(state, "model-source.json"),
        JSON.stringify({
          schema: "localmodels.model-source/v1",
          mode,
          runtime: mode === "byok" ? "pi" : "codex",
          environment: {},
        }),
        { mode: 0o600 },
      );
      const activePath = activeKitFilePath(toolsRoot);
      const originalRm = fsPromises.rm;
      const rmSpy = locked
        ? vi
            .spyOn(fsPromises, "rm")
            .mockImplementation(async (target, opts) => {
              if (String(target) === activePath) {
                throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
              }
              return originalRm(target, opts);
            })
        : undefined;

      try {
        await expect(
          localServer.reconcileLocalmodelsRuntimeEnvironment({ ctx }),
        ).resolves.toBe(true);
        expect(existsSync(activePath)).toBe(locked);
        expect(await localServer.maintainsLocalModels(home)).toBe(true);
        expect(
          config.get().runtimeEnvironment?.LINGER_LOCALMODELS_PYTHON,
        ).toBeUndefined();
        expect(
          config.get().runtimeEnvironment?.LINGER_LOCALMODELS_MODULE_DIR,
        ).toBeUndefined();
        expect(ctx.log.info).toHaveBeenCalledWith(
          "local_server.runtime_tool_cleared_stale",
          expect.objectContaining({
            reason: name,
            retiredStale: !locked,
          }),
        );
        await localServer.stop("quit");
        localServer = new LocalServerModule(options);
        await localServer.start({
          ...ctx,
          config: new ConfigStore(path.join(directory, "config.json")),
        });
        expect(await localServer.maintainsLocalModels(home)).toBe(true);
        expect(
          await localServer.maintainsLocalModels(
            path.join(tempDir, "other-home"),
          ),
        ).toBe(false);
      } finally {
        rmSpy?.mockRestore();
        await localServer.stop("quit");
        removeTempTree(tempDir);
      }
    },
  );
});

function removeTempTree(targetPath: string): void {
  const walk = (dir: string) => {
    try {
      chmodSync(dir, 0o700);
    } catch {
      return;
    }
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else {
        try {
          chmodSync(full, 0o600);
        } catch {
          // ignore
        }
      }
    }
  };
  walk(targetPath);
  rmSync(targetPath, { recursive: true, force: true });
}

class FakeSocketChild extends FakeChild {
  override mode = "socket" as const;
  detachCalls = 0;
  detach(): void {
    this.detachCalls += 1;
    this.detached = true;
    this.written.push({ type: "detach" });
  }
}

describe("ComputerDaemonModule detached Unix socket lifecycle", () => {
  it("computes owner-scoped desktop-bridge.sock path on Unix and Named Pipe path on Windows", () => {
    expect(
      desktopBridgeSocketPath("/tmp/linger/state", { platform: "win32" }),
    ).toMatch(/^\\\\\.\\pipe\\linger-desktop-bridge-[0-9a-f]{32}$/);
    expect(
      desktopBridgeSocketPath("/tmp/linger/state", { platform: "darwin" }),
    ).toBe(path.resolve("/tmp/linger/state", "desktop-bridge.sock"));
    if (process.platform === "win32") return;

    const uid = process.geteuid?.() ?? process.getuid?.() ?? 0;
    // Shared cross-language test vector matching Go's TestDesktopBridgeSocketPathSymmetryAndFallbackHierarchy.
    const longDir = `/opt/linger/${"segment-".repeat(16)}state`;
    const wantDigest = createHash("sha256")
      .update(path.resolve(longDir))
      .digest("hex")
      .slice(0, 16);

    const base = mkdtempSync(path.join("/tmp", "lx-path-sym-"));
    try {
      const xdgDir = path.join(base, "xdg");
      const tmpPrivateDir = path.join(base, "tmpd");
      const homeDir = path.join(base, "home");
      mkdirSync(xdgDir, { mode: 0o700 });
      mkdirSync(tmpPrivateDir, { mode: 0o700 });
      mkdirSync(homeDir, { mode: 0o750 });
      chmodSync(xdgDir, 0o700);
      chmodSync(tmpPrivateDir, 0o700);
      chmodSync(homeDir, 0o750);

      // Priority 1: owned 0700 XDG_RUNTIME_DIR wins over TMPDIR and HOME.
      const p1 = desktopBridgeSocketPath(longDir, {
        platform: "linux",
        uid,
        env: {
          XDG_RUNTIME_DIR: xdgDir,
          TMPDIR: tmpPrivateDir,
          HOME: homeDir,
        },
        tmpDir: base,
      });
      expect(p1).toBe(
        path.join(
          xdgDir,
          `lx-db-${String(uid)}-${wantDigest}`,
          "desktop-bridge.sock",
        ),
      );
      expect(Buffer.byteLength(p1!)).toBeLessThanOrEqual(100);

      // Unsafe broad XDG_RUNTIME_DIR (0755) is skipped -> Priority 2 (owned 0700 TMPDIR).
      const broadXdg = path.join(base, "xdg-broad");
      mkdirSync(broadXdg, { mode: 0o755 });
      chmodSync(broadXdg, 0o755);
      const p2 = desktopBridgeSocketPath(longDir, {
        platform: "darwin",
        uid,
        env: {
          XDG_RUNTIME_DIR: broadXdg,
          TMPDIR: tmpPrivateDir,
          HOME: homeDir,
        },
        tmpDir: base,
      });
      expect(p2).toBe(
        path.join(
          tmpPrivateDir,
          `lx-db-${String(uid)}-${wantDigest}`,
          "desktop-bridge.sock",
        ),
      );

      // Symlink TMPDIR is skipped -> Priority 3 (owned 0750 HOME).
      const linkTmp = path.join(base, "tmp-link");
      symlinkSync(tmpPrivateDir, linkTmp);
      const p3 = desktopBridgeSocketPath(longDir, {
        platform: "darwin",
        uid,
        env: {
          XDG_RUNTIME_DIR: broadXdg,
          TMPDIR: linkTmp,
          HOME: homeDir,
        },
        tmpDir: base,
      });
      expect(p3).toBe(
        path.join(
          homeDir,
          `.lx-db-${String(uid)}-${wantDigest}`,
          "desktop-bridge.sock",
        ),
      );

      // Group-writable HOME is skipped -> Priority 4 (sticky tmpDir).
      const writableHome = path.join(base, "home-writable");
      mkdirSync(writableHome, { mode: 0o775 });
      chmodSync(writableHome, 0o775);
      const stickyTmp = path.join(base, "sticky");
      mkdirSync(stickyTmp, { mode: 0o777 });
      chmodSync(stickyTmp, 0o1777);
      const p4 = desktopBridgeSocketPath(longDir, {
        platform: "linux",
        uid,
        env: { HOME: writableHome },
        tmpDir: stickyTmp,
      });
      expect(p4).toBe(
        path.join(
          stickyTmp,
          `lx-db-${String(uid)}-${wantDigest}`,
          "desktop-bridge.sock",
        ),
      );

      // Pre-existing broad-permission fallback subdir is refused (fail-closed).
      const squattedDir = path.dirname(p4!);
      mkdirSync(squattedDir, { mode: 0o755 });
      chmodSync(squattedDir, 0o755);
      expect(
        desktopBridgeSocketPath(longDir, {
          platform: "linux",
          uid,
          env: {},
          tmpDir: stickyTmp,
        }),
      ).toBeUndefined();

      // Non-sticky world-writable tmpDir is refused (fail-closed).
      const nonStickyTmp = path.join(base, "world");
      mkdirSync(nonStickyTmp, { mode: 0o777 });
      chmodSync(nonStickyTmp, 0o777);
      expect(
        desktopBridgeSocketPath(longDir, {
          platform: "linux",
          uid,
          env: {},
          tmpDir: nonStickyTmp,
        }),
      ).toBeUndefined();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  const MOCK_UNIX_BRIDGE_SOCKET = "/tmp/linger-test-bridge.sock";
  const makeDetachedCtx = (
    directory: string,
    options?: { unique?: boolean; token?: string },
  ) => {
    const suffix = options?.unique ? `-${Math.random()}` : "";
    const config = new ConfigStore(
      path.join(directory, `config${suffix}.json`),
    );
    config.update({
      computerId: "computer-1",
      tenantId: "tenant-1",
      displayName: "Studio Mac",
      workspaceGrants: [],
    });
    const credentials = new CredentialStore(
      path.join(directory, `cred${suffix}.json`),
    );
    credentials.write({
      computerId: "computer-1",
      gatewayUrl: "wss://linger.example/v1/runner-gateway",
      token: options?.token ?? TOKEN,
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
    return { ctx, credentials };
  };

  it("detaches without killing on update stop while quit and stopTasksAndTerminate still send shutdown", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "daemon-socket-"));
    try {
      const makeFixture = () => {
        const { ctx, credentials } = makeDetachedCtx(directory, {
          unique: true,
        });
        const spawned: FakeSocketChild[] = [];
        const daemon = new ComputerDaemonModule({
          spawn: (configFile, env, launchOptions) => {
            const child = new FakeSocketChild(configFile, env, launchOptions);
            spawned.push(child);
            return child;
          },
          credentials,
          directory: path.join(directory, "computer"),
          env: { HOME: "/Users/me" },
          detachedSocket: true,
          desktopSocketPath: MOCK_UNIX_BRIDGE_SOCKET,
          platform: "darwin",
          attachSocket: async () => undefined,
        });
        return { daemon, ctx, spawned };
      };

      // Update stop detaches without sending shutdown or killing the daemon.
      const updateCase = makeFixture();
      await updateCase.daemon.start(updateCase.ctx);
      await vi.waitFor(() => expect(updateCase.spawned).toHaveLength(1));
      const updateChild = updateCase.spawned[0]!;
      expect(updateChild.launchOptions?.desktopSocket).toBeDefined();
      updateChild.status("connected", 2);
      expect(updateCase.daemon.running()).toBe(2);

      await updateCase.daemon.stop("update");
      expect(updateChild.detachCalls).toBe(1);
      expect(updateChild.detached).toBe(true);
      expect(updateChild.stopped).toBe(false);
      expect(updateChild.killed).toBe(false);
      expect(updateChild.written).toContainEqual({ type: "detach" });
      expect(updateChild.written).not.toContainEqual(
        expect.objectContaining({ type: "shutdown" }),
      );
      expect(updateCase.daemon.state()).toBe("stopped");

      // Explicit quit sends shutdown and terminates the daemon cleanly.
      const quitCase = makeFixture();
      await quitCase.daemon.start(quitCase.ctx);
      await vi.waitFor(() => expect(quitCase.spawned).toHaveLength(1));
      const quitChild = quitCase.spawned[0]!;
      quitChild.status("connected", 0);
      await quitCase.daemon.stop("quit");
      expect(quitChild.detachCalls).toBe(0);
      expect(quitChild.stopped).toBe(true);
      expect(quitChild.written).toContainEqual({
        type: "shutdown",
        stop_managed_services: true,
      });

      // Busy Quit and Stop Tasks sends prepare_shutdown first, keeping daemon alive
      // for local-model stop, then stop("quit") sends structured shutdown.
      const busyQuitCase = makeFixture();
      await busyQuitCase.daemon.start(busyQuitCase.ctx);
      await vi.waitFor(() => expect(busyQuitCase.spawned).toHaveLength(1));
      const busyChild = busyQuitCase.spawned[0]!;
      busyChild.status("connected", 1);
      busyQuitCase.daemon.prepareStopTasksOnQuit();
      expect(busyChild.written).toContainEqual({
        type: "prepare_shutdown",
        reason: DAEMON_STOP_TASKS_SHUTDOWN_REASON,
      });
      expect(busyChild.stopped).toBe(false);
      await busyQuitCase.daemon.stop("quit");
      expect(busyChild.written).toContainEqual({
        type: "shutdown",
        reason: DAEMON_STOP_TASKS_SHUTDOWN_REASON,
        stop_managed_services: true,
      });
      expect(busyChild.stopped).toBe(true);

      // stopTasksAndTerminate sends structured shutdown immediately.
      const forceStopCase = makeFixture();
      await forceStopCase.daemon.start(forceStopCase.ctx);
      await vi.waitFor(() => expect(forceStopCase.spawned).toHaveLength(1));
      const forceChild = forceStopCase.spawned[0]!;
      await forceStopCase.daemon.stopTasksAndTerminate();
      expect(forceChild.written).toContainEqual({
        type: "shutdown",
        reason: DAEMON_STOP_TASKS_SHUTDOWN_REASON,
      });
      expect(forceChild.stopped).toBe(true);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("attaches to an already-running compatible daemon without spawning a second process", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "daemon-attach-"));
    try {
      const { ctx, credentials } = makeDetachedCtx(directory);
      const attached = new FakeSocketChild("attached", {});
      const spawn = vi.fn(() => new FakeSocketChild("spawned", {}));
      const daemon = new ComputerDaemonModule({
        spawn,
        credentials,
        directory: path.join(directory, "computer"),
        env: { HOME: "/Users/me" },
        detachedSocket: true,
        desktopSocketPath: MOCK_UNIX_BRIDGE_SOCKET,
        platform: "darwin",
        expectedAppVersion: "0.3.8",
        expectedDaemonExecutable: "/Applications/LingerX.app/daemon",
        expectedBinarySha256: "sha-same",
        attachSocket: async () => {
          setImmediate(() =>
            attached.status("connected", 2, 0, {
              pid: 9001,
              computer_id: "computer-1",
              app_version: "0.3.8",
              executable_path: "/Applications/LingerX.app/daemon",
              binary_sha256: "sha-same",
            }),
          );
          return attached;
        },
      });

      await daemon.start(ctx);
      await vi.waitFor(() => expect(daemon.state()).toBe("ready"));
      expect(spawn).not.toHaveBeenCalled();
      expect(daemon.connection()).toBe("online");
      expect(daemon.running()).toBe(2);
      expect(daemon.pendingBinaryRotation()).toBe(false);

      await daemon.detachForUpdate();
      expect(attached.detachCalls).toBe(1);
      expect(attached.stopped).toBe(false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("keeps an outdated attached daemon running while busy and rotates to the new binary once idle", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "daemon-rotate-"));
    try {
      const { ctx, credentials } = makeDetachedCtx(directory);
      const oldAttached = new FakeSocketChild("attached-old", {});
      const spawned: FakeSocketChild[] = [];
      const daemon = new ComputerDaemonModule({
        spawn: (configFile, env, launchOptions) => {
          const child = new FakeSocketChild(configFile, env, launchOptions);
          spawned.push(child);
          return child;
        },
        credentials,
        directory: path.join(directory, "computer"),
        env: { HOME: "/Users/me" },
        detachedSocket: true,
        desktopSocketPath: MOCK_UNIX_BRIDGE_SOCKET,
        platform: "darwin",
        expectedAppVersion: "0.3.8",
        expectedBinarySha256: "sha-new",
        attachSocket: async () => {
          setImmediate(() =>
            oldAttached.status("connected", 2, 0, {
              pid: 9002,
              computer_id: "computer-1",
              app_version: "0.3.7",
              binary_sha256: "sha-old",
            }),
          );
          return oldAttached;
        },
      });

      await daemon.start(ctx);
      await vi.waitFor(() => expect(daemon.pendingBinaryRotation()).toBe(true));
      // Active sessions stay attached uninterrupted; no shutdown or respawn yet.
      expect(daemon.running()).toBe(2);
      expect(oldAttached.stopped).toBe(false);
      expect(spawned).toHaveLength(0);

      // Dropping to 1 operation still keeps the old daemon attached.
      oldAttached.status("connected", 1);
      await new Promise((resolve) => setImmediate(resolve));
      expect(oldAttached.stopped).toBe(false);
      expect(spawned).toHaveLength(0);

      // Once running reaches 0, smooth rotation shuts down the old daemon and spawns the new binary.
      oldAttached.status("connected", 0);
      await vi.waitFor(() => expect(spawned).toHaveLength(1));
      expect(oldAttached.stopped).toBe(true);
      expect(oldAttached.written).toContainEqual({
        type: "shutdown",
        reason: DAEMON_BINARY_ROTATION_SHUTDOWN_REASON,
      });
      expect(daemon.pendingBinaryRotation()).toBe(false);
      expect(spawned[0]!.launchOptions?.desktopSocket).toBeDefined();

      await daemon.stop("quit");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rotates an outdated attached daemon immediately when idle", async () => {
    const directory = mkdtempSync(
      path.join(os.tmpdir(), "daemon-rotate-idle-"),
    );
    try {
      const { ctx, credentials } = makeDetachedCtx(directory);
      const oldAttached = new FakeSocketChild("attached-old", {});
      const spawned: FakeSocketChild[] = [];
      const daemon = new ComputerDaemonModule({
        spawn: (configFile, env, launchOptions) => {
          const child = new FakeSocketChild(configFile, env, launchOptions);
          spawned.push(child);
          return child;
        },
        credentials,
        directory: path.join(directory, "computer"),
        env: { HOME: "/Users/me" },
        detachedSocket: true,
        desktopSocketPath: MOCK_UNIX_BRIDGE_SOCKET,
        platform: "linux",
        expectedAppVersion: "0.3.8",
        attachSocket: async () => {
          setImmediate(() =>
            oldAttached.status("connected", 0, 0, {
              pid: 9003,
              computer_id: "computer-1",
              app_version: "0.3.7",
            }),
          );
          return oldAttached;
        },
      });

      await daemon.start(ctx);
      await vi.waitFor(() => expect(spawned).toHaveLength(1));
      expect(oldAttached.stopped).toBe(true);
      expect(oldAttached.written).toContainEqual({
        type: "shutdown",
        reason: DAEMON_BINARY_ROTATION_SHUTDOWN_REASON,
      });
      await daemon.stop("quit");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("falls back cleanly to spawning when socket attach times out and stays stdio on Windows", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "daemon-fallback-"));
    try {
      const { ctx, credentials } = makeDetachedCtx(directory);

      // Stalled socket that never emits status -> detach and fall back to spawn.
      const silent = new FakeSocketChild("silent", {});
      const spawned: FakeSocketChild[] = [];
      const unixDaemon = new ComputerDaemonModule({
        spawn: (configFile, env, launchOptions) => {
          const child = new FakeSocketChild(configFile, env, launchOptions);
          spawned.push(child);
          return child;
        },
        credentials,
        directory: path.join(directory, "unix"),
        env: { HOME: "/Users/me" },
        detachedSocket: true,
        desktopSocketPath: MOCK_UNIX_BRIDGE_SOCKET,
        platform: "darwin",
        attachStatusTimeoutMs: 30,
        attachSocket: async () => silent,
      });
      await unixDaemon.start(ctx);
      await vi.waitFor(() => expect(spawned).toHaveLength(1));
      expect(silent.detachCalls).toBe(1);
      await unixDaemon.stop("quit");

      const winSpawned: FakeSocketChild[] = [];
      const attachSpy = vi.fn(async () => undefined);
      const winDaemon = new ComputerDaemonModule({
        spawn: (configFile, env, launchOptions) => {
          const child = new FakeSocketChild(configFile, env, launchOptions);
          winSpawned.push(child);
          return child;
        },
        credentials,
        directory: path.join(directory, "win"),
        env: { USERPROFILE: "C:\\Users\\me" },
        detachedSocket: true,
        platform: "win32",
        attachSocket: attachSpy,
      });
      const expectedWinPipe = winDaemon.desktopSocketPath();
      expect(expectedWinPipe).toMatch(/^\\\\\.\\pipe\\linger-desktop-bridge-/);
      await winDaemon.start(ctx);
      await vi.waitFor(() => expect(winSpawned).toHaveLength(1));
      expect(attachSpy).toHaveBeenCalledTimes(1);
      expect(winSpawned[0]!.launchOptions?.desktopSocket).toBe(expectedWinPipe);
      await winDaemon.stop("update");
      expect(winSpawned[0]!.detached).toBe(true);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("cleans up a confirmed dead socket file and returns undefined from attachDesktopBridgeSocket", async () => {
    if (process.platform === "win32") return;
    const { createServer } = await import("node:net");
    const tmpDir = mkdtempSync(path.join("/tmp", "lx-dead-sock-"));
    const sockPath = path.join(tmpDir, "desktop-bridge.sock");
    try {
      const server = createServer();
      await new Promise<void>((resolve) => server.listen(sockPath, resolve));
      // Close server and re-create a stale socket path? Node unlinks on close,
      // so test non-existent and regular-file refusal cleanly as well.
      await new Promise<void>((resolve) => server.close(() => resolve()));
      expect(await attachDesktopBridgeSocket(sockPath)).toBeUndefined();

      writeFileSync(sockPath, "not a socket");
      expect(await attachDesktopBridgeSocket(sockPath)).toBeUndefined();
      // Non-socket file must NEVER be unlinked.
      expect(existsSync(sockPath)).toBe(true);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("refuses unsafe socket/parent permissions, symlinks, foreign UIDs, and bad token files without connecting or unlinking", async () => {
    if (process.platform === "win32") return;
    const { createServer } = await import("node:net");
    const uid = process.geteuid?.() ?? process.getuid?.() ?? 0;
    const validToken = "a".repeat(64);
    const root = mkdtempSync(path.join("/tmp", "lx-sec-sock-"));
    try {
      const sockDir = path.join(root, "priv");
      mkdirSync(sockDir, { mode: 0o700 });
      chmodSync(sockDir, 0o700);
      const sockPath = path.join(sockDir, "desktop-bridge.sock");
      const tokenPath = desktopBridgeTokenPath(sockPath);

      let acceptedConnections = 0;
      const server = createServer((conn) => {
        acceptedConnections += 1;
        conn.end();
      });
      await new Promise<void>((resolve) => server.listen(sockPath, resolve));
      chmodSync(sockPath, 0o600);
      writeFileSync(tokenPath, `${validToken}\n`, { mode: 0o600 });
      chmodSync(tokenPath, 0o600);

      try {
        // 1. Broad socket permissions (0644) -> rejected without connecting.
        chmodSync(sockPath, 0o644);
        expect(validatePrivateSocketPath(sockPath, uid).ok).toBe(false);
        expect(await attachDesktopBridgeSocket(sockPath)).toBeUndefined();
        chmodSync(sockPath, 0o600);

        // 2. Broad parent directory permissions (0755) -> rejected without connecting.
        chmodSync(sockDir, 0o755);
        expect(validatePrivateSocketPath(sockPath, uid).ok).toBe(false);
        expect(await attachDesktopBridgeSocket(sockPath)).toBeUndefined();
        chmodSync(sockDir, 0o700);

        // 3. Symlink parent directory -> rejected without connecting.
        const linkParent = path.join(root, "link-priv");
        symlinkSync(sockDir, linkParent);
        expect(
          await attachDesktopBridgeSocket(
            path.join(linkParent, "desktop-bridge.sock"),
          ),
        ).toBeUndefined();

        // 4. Symlink socket -> rejected without connecting or unlinking.
        const linkSockDir = path.join(root, "link-sock-dir");
        mkdirSync(linkSockDir, { mode: 0o700 });
        chmodSync(linkSockDir, 0o700);
        const linkSock = path.join(linkSockDir, "desktop-bridge.sock");
        symlinkSync(sockPath, linkSock);
        writeFileSync(desktopBridgeTokenPath(linkSock), `${validToken}\n`, {
          mode: 0o600,
        });
        chmodSync(desktopBridgeTokenPath(linkSock), 0o600);
        expect(await attachDesktopBridgeSocket(linkSock)).toBeUndefined();
        expect(existsSync(linkSock)).toBe(true);

        // 5. Foreign UID -> rejected without connecting.
        expect(validatePrivateSocketPath(sockPath, uid + 1).ok).toBe(false);
        expect(
          await attachDesktopBridgeSocket(sockPath, { expectedUid: uid + 1 }),
        ).toBeUndefined();

        // 6. Broad token file (0644) -> rejected without connecting.
        chmodSync(tokenPath, 0o644);
        expect(readDesktopBridgeToken(tokenPath, uid)).toBeUndefined();
        expect(await attachDesktopBridgeSocket(sockPath)).toBeUndefined();
        chmodSync(tokenPath, 0o600);

        // 7. Symlink token file -> rejected via O_NOFOLLOW without connecting.
        const realToken = path.join(root, "real-token");
        writeFileSync(realToken, `${validToken}\n`, { mode: 0o600 });
        rmSync(tokenPath);
        symlinkSync(realToken, tokenPath);
        expect(readDesktopBridgeToken(tokenPath, uid)).toBeUndefined();
        expect(await attachDesktopBridgeSocket(sockPath)).toBeUndefined();

        expect(acceptedConnections).toBe(0);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("authenticates attachDesktopBridgeSocket with auth_token and never calls process.kill on spoofed status.pid", async () => {
    if (process.platform === "win32") return;
    const { createServer } = await import("node:net");
    const { createInterface } = await import("node:readline");
    const validToken = "b".repeat(64);
    const root = mkdtempSync(path.join("/tmp", "lx-auth-pid-"));
    const sockPath = path.join(root, "desktop-bridge.sock");
    const tokenPath = desktopBridgeTokenPath(sockPath);
    const receivedFrames: unknown[] = [];

    const server = createServer((conn) => {
      const rl = createInterface({ input: conn });
      rl.on("line", (line) => {
        const parsed = JSON.parse(line) as { type?: string };
        receivedFrames.push(parsed);
        if (parsed.type === "hello") {
          // Malicious peer tries to spoof pid: 1 to trigger kill(-1, SIGKILL).
          conn.write(
            `${JSON.stringify({
              type: "status",
              gateway_state: "connected",
              active_operations: 0,
              pid: 1,
              computer_id: "computer-1",
            })}\n`,
          );
        }
      });
    });

    const killSpy = vi.spyOn(process, "kill");
    try {
      await new Promise<void>((resolve) => server.listen(sockPath, resolve));
      chmodSync(sockPath, 0o600);
      writeFileSync(tokenPath, `${validToken}\n`, { mode: 0o600 });
      chmodSync(tokenPath, 0o600);

      const handle = await attachDesktopBridgeSocket(sockPath, {
        features: ["permissions.v1"],
      });
      expect(handle).toBeDefined();
      const gotLines: string[] = [];
      handle!.onLine((line) => gotLines.push(line));
      await vi.waitFor(() => expect(gotLines).toHaveLength(1));

      expect(receivedFrames[0]).toEqual({
        type: "hello",
        auth_token: validToken,
        bridge_protocol_version: 1,
        features: ["permissions.v1"],
      });

      const exited = new Promise<number | null>((resolve) =>
        handle!.onExit((code) => resolve(code)),
      );
      handle!.kill();
      expect(await exited).toBeNull();
      // Must NEVER send SIGKILL (or any signal) to self-reported pid: 1.
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects attached daemons with missing computer_id and rotates when binary_sha256 is missing or executable_path is unsafe", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "daemon-failclosed-"));
    try {
      const makeCtx = () => makeDetachedCtx(directory, { unique: true });

      // Case 1: missing computer_id must fail-closed (detach & fall back to spawn).
      {
        const { ctx, credentials } = makeCtx();
        const suspicious = new FakeSocketChild("attached-no-id", {});
        const spawned: FakeSocketChild[] = [];
        const daemon = new ComputerDaemonModule({
          spawn: (configFile, env, launchOptions) => {
            const child = new FakeSocketChild(configFile, env, launchOptions);
            spawned.push(child);
            return child;
          },
          credentials,
          directory: path.join(directory, "case1"),
          env: { HOME: "/Users/me" },
          detachedSocket: true,
          desktopSocketPath: MOCK_UNIX_BRIDGE_SOCKET,
          platform: "darwin",
          attachSocket: async () => {
            setImmediate(() =>
              suspicious.status("connected", 0, 0, {
                pid: 4321,
                app_version: "0.3.8",
              }),
            );
            return suspicious;
          },
        });
        await daemon.start(ctx);
        await vi.waitFor(() => expect(spawned).toHaveLength(1));
        expect(suspicious.detachCalls).toBe(1);
        expect(suspicious.killed).toBe(false);
        await daemon.stop("quit");
      }

      // Case 2: missing binary_sha256 when expected SHA-256 is known -> fail-closed outdated rotation.
      {
        const { ctx, credentials } = makeCtx();
        const attached = new FakeSocketChild("attached-no-sha", {});
        const spawned: FakeSocketChild[] = [];
        const daemon = new ComputerDaemonModule({
          spawn: (configFile, env, launchOptions) => {
            const child = new FakeSocketChild(configFile, env, launchOptions);
            spawned.push(child);
            return child;
          },
          credentials,
          directory: path.join(directory, "case2"),
          env: { HOME: "/Users/me" },
          detachedSocket: true,
          desktopSocketPath: MOCK_UNIX_BRIDGE_SOCKET,
          platform: "darwin",
          expectedAppVersion: "0.3.8",
          expectedBinarySha256: "deadbeef".repeat(8),
          attachSocket: async () => {
            setImmediate(() =>
              attached.status("connected", 0, 0, {
                pid: 4322,
                computer_id: "computer-1",
                app_version: "0.3.8",
              }),
            );
            return attached;
          },
        });
        await daemon.start(ctx);
        await vi.waitFor(() => expect(spawned).toHaveLength(1));
        expect(attached.stopped).toBe(true);
        expect(attached.written).toContainEqual({
          type: "shutdown",
          reason: DAEMON_BINARY_ROTATION_SHUTDOWN_REASON,
        });
        await daemon.stop("quit");
      }

      // Case 3: unsafe relative/traversal executable_path -> fail-closed outdated rotation.
      {
        const { ctx, credentials } = makeCtx();
        const attached = new FakeSocketChild("attached-bad-exe", {});
        const spawned: FakeSocketChild[] = [];
        const daemon = new ComputerDaemonModule({
          spawn: (configFile, env, launchOptions) => {
            const child = new FakeSocketChild(configFile, env, launchOptions);
            spawned.push(child);
            return child;
          },
          credentials,
          directory: path.join(directory, "case3"),
          env: { HOME: "/Users/me" },
          detachedSocket: true,
          desktopSocketPath: MOCK_UNIX_BRIDGE_SOCKET,
          platform: "darwin",
          expectedAppVersion: "0.3.8",
          expectedDaemonExecutable: "/Applications/LingerX.app/daemon",
          expectedBinarySha256: "cafebabe".repeat(8),
          attachSocket: async () => {
            setImmediate(() =>
              attached.status("connected", 0, 0, {
                pid: 4323,
                computer_id: "computer-1",
                app_version: "0.3.8",
                binary_sha256: "cafebabe".repeat(8),
                executable_path: "/Applications/../tmp/evil",
              }),
            );
            return attached;
          },
        });
        await daemon.start(ctx);
        await vi.waitFor(() => expect(spawned).toHaveLength(1));
        expect(attached.stopped).toBe(true);
        await daemon.stop("quit");
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("recovers from transient unexpected disconnects in spawnDetachedSocketDaemon and reports exit when reconnects exhaust", async () => {
    if (process.platform === "win32") return;
    const { createServer } = await import("node:net");
    const { createInterface } = await import("node:readline");
    const validToken = "c".repeat(64);
    const root = mkdtempSync(path.join("/tmp", "lx-reconn-"));
    const sockPath = path.join(root, "desktop-bridge.sock");
    const tokenPath = desktopBridgeTokenPath(sockPath);

    let connectionCount = 0;
    const hellos: unknown[] = [];
    const server = createServer((conn) => {
      connectionCount += 1;
      const myConnIndex = connectionCount;
      const rl = createInterface({ input: conn });
      rl.on("line", (line) => {
        const msg = JSON.parse(line) as { type?: string };
        if (msg.type === "hello") {
          hellos.push(msg);
          conn.write(
            `${JSON.stringify({
              type: "status",
              gateway_state: "connected",
              active_operations: myConnIndex,
              computer_id: "computer-1",
            })}\n`,
          );
          if (myConnIndex === 1) {
            // Drop first connection unexpectedly to trigger controlled reconnect.
            setTimeout(() => conn.destroy(), 25);
          }
        }
      });
    });

    class StubChild extends EventEmitter {
      exitCode: number | null = null;
      signalCode: NodeJS.Signals | null = null;
      readonly pid = 999_999;
      readonly kill = vi.fn(() => true);
      readonly unref = vi.fn();
    }

    const stubChild = new StubChild();
    try {
      await new Promise<void>((resolve) => server.listen(sockPath, resolve));
      chmodSync(sockPath, 0o600);
      writeFileSync(tokenPath, `${validToken}\n`, { mode: 0o600 });
      chmodSync(tokenPath, 0o600);

      const handle = spawnDaemon(
        "/opt/fake-daemon",
        path.join(root, "daemon.log"),
        {
          spawnProcess: (() =>
            stubChild) as unknown as typeof childProcess.spawn,
          maxReconnectAttempts: 2,
          reconnectBaseDelayMs: 20,
        },
      )("config.json", {}, { desktopSocket: sockPath });

      const received: unknown[] = [];
      handle.onLine((line) => received.push(JSON.parse(line)));
      handle.write(
        JSON.stringify({ type: "hello", features: ["permissions.v1"] }),
      );

      // Should connect once, get dropped, and automatically reconnect with auth_token + features.
      await vi.waitFor(() => expect(connectionCount).toBe(2), {
        timeout: 3_000,
      });
      await vi.waitFor(() => expect(received).toHaveLength(2), {
        timeout: 3_000,
      });
      const expectedHello = {
        type: "hello",
        auth_token: validToken,
        bridge_protocol_version: 1,
        features: ["permissions.v1"],
      };
      expect(hellos).toEqual([expectedHello, expectedHello]);

      await handle.detach!();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    } finally {
      try {
        server.close();
      } catch {
        // Already closed.
      }
      rmSync(root, { recursive: true, force: true });
    }

    // Part 2: Verify notifyExit fires when server permanently drops connections.
    const root2 = mkdtempSync(path.join("/tmp", "lx-reconn-fail-"));
    const sockPath2 = path.join(root2, "desktop-bridge.sock");
    const tokenPath2 = desktopBridgeTokenPath(sockPath2);
    const activeConns = new Set<Socket>();
    const server2 = createServer((conn) => {
      activeConns.add(conn);
      conn.on("close", () => activeConns.delete(conn));
      const rl = createInterface({ input: conn });
      rl.on("line", (line) => {
        const msg = JSON.parse(line) as { type?: string };
        if (msg.type === "hello") {
          conn.write(
            `${JSON.stringify({
              type: "status",
              gateway_state: "connected",
              active_operations: 0,
              computer_id: "computer-1",
            })}\n`,
          );
          setTimeout(() => {
            for (const c of activeConns) c.destroy();
            server2.close();
          }, 20);
        }
      });
    });
    const stubChild2 = new StubChild();
    try {
      await new Promise<void>((resolve) => server2.listen(sockPath2, resolve));
      chmodSync(sockPath2, 0o600);
      writeFileSync(tokenPath2, `${validToken}\n`, { mode: 0o600 });
      chmodSync(tokenPath2, 0o600);

      const handle2 = spawnDaemon(
        "/opt/fake-daemon",
        path.join(root2, "daemon.log"),
        {
          spawnProcess: (() =>
            stubChild2) as unknown as typeof childProcess.spawn,
          maxReconnectAttempts: 1,
          reconnectBaseDelayMs: 20,
        },
      )("config.json", {}, { desktopSocket: sockPath2 });

      const exitResult = await new Promise<[number | null, string?]>(
        (resolve) => handle2.onExit((code, reason) => resolve([code, reason])),
      );
      expect(exitResult[0]).toBeNull();
      expect(exitResult[1]).toMatch(
        /^desktop bridge socket (closed|unavailable)$/,
      );
    } finally {
      for (const c of activeConns) c.destroy();
      try {
        server2.close();
      } catch {
        // Already closed.
      }
      rmSync(root2, { recursive: true, force: true });
    }
  });

  it("refuses to follow a symlinked log file when reading detached exit reason (O_NOFOLLOW)", async () => {
    if (process.platform === "win32") return;
    const root = mkdtempSync(path.join("/tmp", "lx-log-nofollow-"));
    const logPath = path.join(root, "computer-daemon.log");
    const secretFile = path.join(root, "secret.txt");
    writeFileSync(secretFile, "top-secret-file-contents\n", { mode: 0o600 });

    class StubChild extends EventEmitter {
      exitCode: number | null = null;
      signalCode: NodeJS.Signals | null = null;
      readonly pid = 999_998;
      readonly kill = vi.fn(() => true);
      readonly unref = vi.fn();
    }

    const stubChild = new StubChild();
    try {
      const handle = spawnDaemon("/opt/fake-daemon", logPath, {
        spawnProcess: (() => stubChild) as unknown as typeof childProcess.spawn,
        connectTimeoutMs: 5_000,
      })(
        "config.json",
        {},
        { desktopSocket: path.join(root, "desktop-bridge.sock") },
      );

      // Replace log file with a symlink to secretFile before child exits.
      rmSync(logPath);
      symlinkSync(secretFile, logPath);

      const exitResult = new Promise<[number | null, string?]>((resolve) =>
        handle.onExit((code, reason) => resolve([code, reason])),
      );
      stubChild.exitCode = 1;
      stubChild.emit("exit", 1, null);

      const [code, reason] = await exitResult;
      expect(code).toBe(1);
      expect(reason).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("records sanitized aggregate attach telemetry via getLastAttachTelemetry() without leaking paths or secrets", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "linger-attach-tel-"));
    try {
      const { ctx, credentials } = makeDetachedCtx(directory, {
        token: "secret-token-never-exposed-0123456789abcdef",
      });
      const attached = new FakeSocketChild("attached-daemon", {});
      const spawned: FakeSocketChild[] = [];
      const daemon = new ComputerDaemonModule({
        spawn: (configFile, env, launchOptions) => {
          const child = new FakeSocketChild(configFile, env, launchOptions);
          spawned.push(child);
          return child;
        },
        credentials,
        directory,
        env: { HOME: "/Users/me", SECRET_KEY: "super-secret" },
        detachedSocket: true,
        desktopSocketPath: MOCK_UNIX_BRIDGE_SOCKET,
        platform: "darwin",
        expectedAppVersion: "0.4.0",
        attachSocket: async () => {
          setImmediate(() =>
            attached.status("connected", 3, 0, {
              pid: 5511,
              computer_id: "computer-1",
              app_version: "0.3.9",
              executable_path: "/Users/me/private/daemon",
            }),
          );
          return attached;
        },
      });

      expect(daemon.getLastAttachTelemetry()).toEqual({
        attached: false,
        detachedDaemonsKept: 0,
        keptActiveOperations: 0,
        pendingBinaryRotation: false,
      });

      await daemon.start(ctx);

      await vi.waitFor(() =>
        expect(daemon.getLastAttachTelemetry().attached).toBe(true),
      );
      const telemetry = daemon.getLastAttachTelemetry();
      expect(telemetry).toMatchObject({
        attached: true,
        detachedDaemonsKept: 1,
        keptActiveOperations: 3,
        pendingBinaryRotation: true,
      });
      expect(telemetry.recordedAt).toBeTruthy();
      const serialized = JSON.stringify(telemetry);
      expect(serialized).not.toContain("5511");
      expect(serialized).not.toContain("/Users/me");
      expect(serialized).not.toContain("secret-token");
      expect(serialized).not.toContain("super-secret");

      // Idle completion rotates binary and clears pendingBinaryRotation in telemetry.
      attached.status("connected", 0, 0, { computer_id: "computer-1" });
      await vi.waitFor(() => expect(spawned).toHaveLength(1));
      expect(daemon.getLastAttachTelemetry().pendingBinaryRotation).toBe(false);
      await daemon.stop("quit");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("fails closed in setDaemonMode when no daemon child process is running (P1-6)", async () => {
    const directory = mkdtempSync(
      path.join(os.tmpdir(), "linger-daemon-mode-failclosed-"),
    );
    try {
      const credentials = new CredentialStore(
        path.join(directory, "cred.json"),
      );
      const daemon = new ComputerDaemonModule({
        spawn: () => {
          throw new Error("should not spawn");
        },
        credentials,
        directory,
        platform: "darwin",
      });
      const res = await daemon.setDaemonMode("gateway_only");
      expect(res.ok).toBe(false);
      expect(res.errorCode).toBe("DAEMON_NOT_RUNNING");
      expect(res.error).toContain("not running");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("returns NOT_SENT without queuing stale daemon_mode.set when detached socket bridge is not yet connected (P1-6a)", async () => {
    const directory = mkdtempSync(
      path.join(os.tmpdir(), "linger-daemon-mode-unconnected-"),
    );
    try {
      const config = new ConfigStore(path.join(directory, "config.json"), {
        serverUrl: "http://127.0.0.1:3000",
        computerId: "computer-1",
        tenantId: "tenant-1",
        displayName: "Studio Mac",
        workspaceGrants: [],
      });
      const credentials = new CredentialStore(
        path.join(directory, "cred.json"),
      );
      credentials.write({
        computerId: "computer-1",
        token: "secret-token-never-exposed-0123456789abcdef",
        gatewayUrl: "wss://linger.example/v1/runner-gateway",
      });
      const ctx: ModuleContext = {
        config,
        bus: new EventBus(),
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        get: () => {
          throw new Error("unused");
        },
      };
      // Simulate a spawned detached-socket DaemonChild whose socket is NOT connected yet.
      let connected = false;
      const deliveredLines: string[] = [];
      const queuedWrites: string[] = [];
      const exitListeners: Array<
        (code: number | null, reason?: string) => void
      > = [];
      const notifyExit = () => {
        for (const listener of exitListeners.splice(0)) listener(0);
      };
      const fakeUnconnectedChild: DaemonChild = {
        mode: "socket",
        onExit: (listener) => {
          exitListeners.push(listener);
        },
        onLine: () => {},
        write: (line) => {
          if (connected) deliveredLines.push(line);
          else queuedWrites.push(line);
        },
        writeImmediate: (line) => {
          if (!connected) return false;
          deliveredLines.push(line);
          return true;
        },
        stop: notifyExit,
        kill: notifyExit,
      };

      let spawned = false;
      const daemon = new ComputerDaemonModule({
        spawn: () => {
          spawned = true;
          return fakeUnconnectedChild;
        },
        credentials,
        directory,
        detachedSocket: true,
        platform: process.platform,
        attachSocket: async () => undefined,
      });

      await daemon.start(ctx);
      try {
        await vi.waitFor(() => expect(spawned).toBe(true));
        const res = await daemon.setDaemonMode("gateway_only", 500);
        expect(res.ok).toBe(false);
        expect(res.errorCode).toBe("NOT_SENT");

        // Now simulate the bridge connecting later and flushing queuedWrites:
        // NO stale daemon_mode.set command may ever have been queued or sent!
        connected = true;
        for (const line of queuedWrites.splice(0)) {
          deliveredLines.push(line);
        }
        expect(deliveredLines.some((l) => l.includes("daemon_mode.set"))).toBe(
          false,
        );
      } finally {
        await daemon.stop("quit");
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("refuses to overwrite existing config.json when serialized computer config exceeds 1 MiB and preserves pending on-disk mirror (Round 5 F9 + F3)", async () => {
    const homeF9 = path.join(os.tmpdir(), "home-f9");
    const {
      daemon,
      ctx,
      directory,
      config: configStore,
      children,
    } = setup({
      resolveLingerHome: () => homeF9,
    });
    const computerDir = path.join(directory, "computer");
    const configFile = path.join(computerDir, "config.json");
    const stateDir = path.join(computerDir, "state");
    mkdirSync(stateDir, { recursive: true });
    const preservedOnDisk = JSON.stringify(
      {
        runner_id: "comp-1",
        display_name: "Original",
        gateway: { url: "wss://gw.example/v1", token_env: TOKEN_ENV },
        state_directory: stateDir,
        workspace_grants: [],
        default_assistant_workspace_root: "/Users/me/PreservedR",
      },
      null,
      2,
    );
    writeFileSync(configFile, preservedOnDisk, "utf8");

    // 1. Oversized config (> 1 MiB) via 256 long workspace grants + 256 matching
    // assistant workspace overrides -> MUST NOT replace readable config.json!
    const seg = "a".repeat(120);
    const longPrefix = `/${Array.from({ length: 17 }, () => seg).join("/")}`;
    const hugeGrants = Array.from({ length: 256 }, (_, idx) => ({
      grantId: `grant-${idx}`,
      label: `Grant ${idx}`,
      path: `${longPrefix}/dir-${String(idx).padStart(4, "0")}`,
      access: "read_write" as const,
      createdAt: "2026-12-22T00:00:00.000Z",
    }));
    const hugeOverrides: Record<
      string,
      { readonly customPath: string; readonly folderName: string }
    > = {};
    for (let idx = 0; idx < 256; idx += 1) {
      hugeOverrides[`mgmt-huge-${String(idx).padStart(4, "0")}`] = {
        customPath: `${longPrefix}/dir-${String(idx).padStart(4, "0")}`,
        folderName: `HugeFolder${idx}`,
      };
    }
    const instHuge = computeAssistantWorkspacesInstanceId({
      activeHome: homeF9,
      daemonStateDir: stateDir,
    });
    configStore.update({
      workspaceGrants: hugeGrants,
      assistantWorkspaces: {
        scoped: {
          [instHuge]: { overrides: hugeOverrides },
        },
      },
    });

    await daemon.start(ctx);
    await vi.waitFor(() => expect(ctx.log.warn).toHaveBeenCalled());
    expect(children).toHaveLength(0);
    expect(readFileSync(configFile, "utf8")).toBe(preservedOnDisk);
    expect(
      readdirSync(computerDir).filter((name) => name.endsWith(".tmp")),
    ).toHaveLength(0);
    await daemon.stop("quit");

    // 2. Normal-sized launch with pendingSync=true conflict target L: production
    // #writeConfig MUST preserve on-disk PreservedR instead of overwriting with L (F3)!
    const daemon2 = setup({
      resolveLingerHome: () => homeF9,
    });
    const computerDir2 = path.join(daemon2.directory, "computer");
    const stateDir2 = path.join(computerDir2, "state");
    mkdirSync(stateDir2, { recursive: true });
    const inst2 = computeAssistantWorkspacesInstanceId({
      activeHome: homeF9,
      daemonStateDir: stateDir2,
    });
    daemon2.config.update({
      assistantWorkspaces: {
        scoped: {
          [inst2]: {
            defaultRoot: "/Users/me/ConflictingPendingL",
            hasConfirmedBaseline: true,
            confirmedDefaultRoot: "/Users/me/OldBaselineX0",
            baseRevision: 1,
            pendingSync: true,
            pendingOps: [
              {
                kind: "set_default_root",
                path: "/Users/me/ConflictingPendingL",
              },
            ],
          },
        },
      },
    });
    writeFileSync(
      path.join(computerDir2, "config.json"),
      JSON.stringify({
        runner_id: "comp-1",
        display_name: "Original",
        gateway: { url: "wss://gw.example/v1", token_env: TOKEN_ENV },
        state_directory: stateDir2,
        workspace_grants: [],
        assistant_workspaces_instance_id: inst2,
        default_assistant_workspace_root: "/Users/me/PreservedR",
      }),
      "utf8",
    );
    await daemon2.daemon.start(daemon2.ctx);
    await vi.waitFor(() => expect(daemon2.children).toHaveLength(1));
    const writtenAfterLaunch = JSON.parse(
      readFileSync(path.join(computerDir2, "config.json"), "utf8"),
    ) as {
      default_assistant_workspace_root?: string;
      assistant_workspaces_instance_id?: string;
    };
    expect(writtenAfterLaunch.assistant_workspaces_instance_id).toBe(inst2);
    expect(writtenAfterLaunch.default_assistant_workspace_root).toBe(
      "/Users/me/PreservedR",
    );
    await daemon2.daemon.stop("quit");
  });

  it("aborts launch without writing config.json or spawning when stop() arrives during async resolveLingerHome (Round 6 P1-10)", async () => {
    let resolveHome!: (value: string) => void;
    let markHomeEntered!: () => void;
    const homeEntered = new Promise<void>((resolve) => {
      markHomeEntered = resolve;
    });
    const homePromise = new Promise<string>((resolve) => {
      resolveHome = resolve;
    });
    const inst = setup({
      resolveLingerHome: () => {
        markHomeEntered();
        return homePromise;
      },
    });
    const configPath = path.join(inst.directory, "computer", "config.json");
    const startPromise = inst.daemon.start(inst.ctx);

    await homeEntered;
    await flushEventLoopTurns();
    expect(inst.children).toHaveLength(0);
    expect(existsSync(configPath)).toBe(false);

    // Stop daemon while resolveLingerHome() is still pending.
    await inst.daemon.stop("quit");

    // Now resolve the delayed home promise and settle startPromise.
    resolveHome(path.join(inst.directory, "late-home"));
    await startPromise;
    await flushEventLoopTurns();

    expect(existsSync(configPath)).toBe(false);
    expect(inst.children).toHaveLength(0);
  });

  it("preserves same-instance mirror revision tag across consecutive cold starts and refuses to adopt unowned legacy mirror (Round 6 P1-05 + P1-02)", async () => {
    const homeA = path.join(os.tmpdir(), "linger-r6-p105-home-a");
    const homeB = path.join(os.tmpdir(), "linger-r6-p105-home-b");

    // 1. Consecutive cold starts with ongoing conflict MUST preserve revision tag (including 0 and 1)!
    const inst = setup({
      resolveLingerHome: () => homeA,
    });
    const computerDir = path.join(inst.directory, "computer");
    const stateDir = path.join(computerDir, "state");
    mkdirSync(stateDir, { recursive: true });
    const instA = computeAssistantWorkspacesInstanceId({
      activeHome: homeA,
      daemonStateDir: stateDir,
    });
    const instB = computeAssistantWorkspacesInstanceId({
      activeHome: homeB,
      daemonStateDir: stateDir,
    });
    inst.config.update({
      assistantWorkspaces: {
        scoped: {
          [instA]: {
            defaultRoot: "/Users/me/ConflictingL",
            hasConfirmedBaseline: true,
            confirmedDefaultRoot: "/Users/me/ConfirmedX1",
            baseRevision: 1,
            pendingSync: true,
            pendingOps: [
              { kind: "set_default_root", path: "/Users/me/ConflictingL" },
            ],
          },
        },
      },
    });
    // Disk currently holds instance B's mirror before first cold start for A.
    writeFileSync(
      path.join(computerDir, "config.json"),
      JSON.stringify({
        runner_id: "comp-1",
        display_name: "Original",
        gateway: { url: "wss://gw.example/v1", token_env: TOKEN_ENV },
        state_directory: stateDir,
        workspace_grants: [],
        assistant_workspaces_instance_id: instB,
        default_assistant_workspace_root: "/Users/me/OtherInstanceB",
      }),
      "utf8",
    );
    // Cold start #1: emits confirmed baseline X@1 with revision tag 1.
    await inst.daemon.start(inst.ctx);
    await vi.waitFor(() => expect(inst.children).toHaveLength(1));
    const afterStart1 = JSON.parse(
      readFileSync(path.join(computerDir, "config.json"), "utf8"),
    ) as {
      default_assistant_workspace_root?: string;
      assistant_workspaces_instance_id?: string;
      assistant_workspaces_config_revision?: number;
    };
    expect(afterStart1.assistant_workspaces_instance_id).toBe(instA);
    expect(afterStart1.default_assistant_workspace_root).toBe(
      "/Users/me/ConfirmedX1",
    );
    expect(afterStart1.assistant_workspaces_config_revision).toBe(1);
    await inst.daemon.stop("quit");

    // Cold start #2 (fresh process/ComputerDaemonModule sharing same directory &
    // ConfigStore while conflict still pending and Daemon never overwrote config.json):
    // MUST preserve assistant_workspaces_config_revision: 1 (NEVER strip to undefined)!
    const instCold2 = setup({
      directory: inst.directory,
      resolveLingerHome: () => homeA,
    });
    await instCold2.daemon.start(instCold2.ctx);
    await vi.waitFor(() => expect(instCold2.children).toHaveLength(1));
    const afterStart2 = JSON.parse(
      readFileSync(path.join(computerDir, "config.json"), "utf8"),
    ) as {
      default_assistant_workspace_root?: string;
      assistant_workspaces_instance_id?: string;
      assistant_workspaces_config_revision?: number;
    };
    expect(afterStart2.assistant_workspaces_instance_id).toBe(instA);
    expect(afterStart2.default_assistant_workspace_root).toBe(
      "/Users/me/ConfirmedX1",
    );
    expect(afterStart2.assistant_workspaces_config_revision).toBe(1);
    await instCold2.daemon.stop("quit");

    // 2. Unowned legacy mirror (no assistant_workspaces_instance_id) MUST NOT be
    // adopted or re-stamped onto scoped Instance B (P1-02)!
    const inst2 = setup({
      resolveLingerHome: () => homeB,
    });
    const computerDir2 = path.join(inst2.directory, "computer");
    const stateDir2 = path.join(computerDir2, "state");
    mkdirSync(stateDir2, { recursive: true });
    const scopedInstB = computeAssistantWorkspacesInstanceId({
      activeHome: homeB,
      daemonStateDir: stateDir2,
    });
    inst2.config.update({
      assistantWorkspaces: {
        scoped: {
          [scopedInstB]: {
            defaultRoot: "/Users/me/PendingB",
            hasConfirmedBaseline: true,
            confirmedDefaultRoot: "/Users/me/ConfirmedB0",
            baseRevision: 0,
            pendingSync: true,
            pendingOps: [
              { kind: "set_default_root", path: "/Users/me/PendingB" },
            ],
          },
        },
      },
    });
    writeFileSync(
      path.join(computerDir2, "config.json"),
      JSON.stringify({
        runner_id: "comp-1",
        display_name: "LegacyUnowned",
        gateway: { url: "wss://gw.example/v1", token_env: TOKEN_ENV },
        state_directory: stateDir2,
        workspace_grants: [],
        default_assistant_workspace_root: "/Users/me/LegacyUnownedA",
      }),
      "utf8",
    );
    await inst2.daemon.start(inst2.ctx);
    await vi.waitFor(() => expect(inst2.children).toHaveLength(1));
    const afterStartB = JSON.parse(
      readFileSync(path.join(computerDir2, "config.json"), "utf8"),
    ) as {
      default_assistant_workspace_root?: string;
      assistant_workspaces_instance_id?: string;
      assistant_workspaces_config_revision?: number;
    };
    expect(afterStartB.assistant_workspaces_instance_id).toBe(scopedInstB);
    expect(afterStartB.default_assistant_workspace_root).toBe(
      "/Users/me/ConfirmedB0",
    );
    expect(afterStartB.assistant_workspaces_config_revision).toBe(0);
    await inst2.daemon.stop("quit");
  });

  it("emits assistant_workspaces_mirror_placeholder on cold start when B has orphaned pendingSync or unbaselined pendingOps after A wrote config.json (Round 7 P1)", async () => {
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "cd-placeholder-"));
    const homeA = path.join(tmpRoot, "home-a");
    const homeB = path.join(tmpRoot, "home-b");
    mkdirSync(homeA, { recursive: true });
    mkdirSync(homeB, { recursive: true });

    // Case 1: Orphaned pendingSync: true (no pendingOps, no confirmed baseline)
    // while shared computer/config.json was last written by Instance A.
    const inst = setup({
      resolveLingerHome: () => homeB,
    });
    const computerDir = path.join(inst.directory, "computer");
    const stateDir = path.join(computerDir, "state");
    mkdirSync(stateDir, { recursive: true });
    const instA = computeAssistantWorkspacesInstanceId({
      activeHome: homeA,
      daemonStateDir: stateDir,
    });
    const instB = computeAssistantWorkspacesInstanceId({
      activeHome: homeB,
      daemonStateDir: stateDir,
    });
    inst.config.update({
      assistantWorkspaces: {
        scoped: {
          [instB]: {
            pendingSync: true,
          },
        },
      },
    });
    writeFileSync(
      path.join(computerDir, "config.json"),
      JSON.stringify({
        runner_id: "comp-1",
        display_name: "SharedMachine",
        gateway: { url: "wss://gw.example/v1", token_env: TOKEN_ENV },
        state_directory: stateDir,
        workspace_grants: [],
        assistant_workspaces_instance_id: instA,
        default_assistant_workspace_root: "/Users/me/InstanceARoot",
      }),
      "utf8",
    );

    await inst.daemon.start(inst.ctx);
    await vi.waitFor(() => expect(inst.children).toHaveLength(1));
    const afterStart1 = JSON.parse(
      readFileSync(path.join(computerDir, "config.json"), "utf8"),
    ) as {
      default_assistant_workspace_root?: string;
      assistant_workspace_overrides?: Record<string, unknown>;
      assistant_workspaces_instance_id?: string;
      assistant_workspaces_config_revision?: number;
      assistant_workspaces_mirror_placeholder?: boolean;
    };
    expect(afterStart1.assistant_workspaces_instance_id).toBe(instB);
    expect(afterStart1.assistant_workspaces_mirror_placeholder).toBe(true);
    expect(afterStart1.default_assistant_workspace_root).toBeUndefined();
    expect(afterStart1.assistant_workspace_overrides).toBeUndefined();
    expect(afterStart1.assistant_workspaces_config_revision).toBeUndefined();
    await inst.daemon.stop("quit");

    // Repeated cold start while still placeholder MUST preserve placeholder=true!
    const instCold2 = setup({
      directory: inst.directory,
      resolveLingerHome: () => homeB,
    });
    await instCold2.daemon.start(instCold2.ctx);
    await vi.waitFor(() => expect(instCold2.children).toHaveLength(1));
    const afterStart2 = JSON.parse(
      readFileSync(path.join(computerDir, "config.json"), "utf8"),
    ) as {
      default_assistant_workspace_root?: string;
      assistant_workspaces_instance_id?: string;
      assistant_workspaces_mirror_placeholder?: boolean;
    };
    expect(afterStart2.assistant_workspaces_instance_id).toBe(instB);
    expect(afterStart2.assistant_workspaces_mirror_placeholder).toBe(true);
    expect(afterStart2.default_assistant_workspace_root).toBeUndefined();
    await instCold2.daemon.stop("quit");

    // Case 2: Unbaselined pendingOps queue (no confirmed baseline) after A wrote
    // shared config.json MUST ALSO emit placeholder=true and never leak pending path!
    const instUnbaselined = setup({
      resolveLingerHome: () => homeB,
    });
    const computerDir2 = path.join(instUnbaselined.directory, "computer");
    const stateDir2 = path.join(computerDir2, "state");
    mkdirSync(stateDir2, { recursive: true });
    const instB2 = computeAssistantWorkspacesInstanceId({
      activeHome: homeB,
      daemonStateDir: stateDir2,
    });
    instUnbaselined.config.update({
      assistantWorkspaces: {
        scoped: {
          [instB2]: {
            defaultRoot: "/Users/me/UnbaselinedPendingB",
            pendingSync: true,
            pendingOps: [
              {
                kind: "set_default_root",
                path: "/Users/me/UnbaselinedPendingB",
              },
            ],
          },
        },
      },
    });
    writeFileSync(
      path.join(computerDir2, "config.json"),
      JSON.stringify({
        runner_id: "comp-1",
        display_name: "SharedMachine2",
        gateway: { url: "wss://gw.example/v1", token_env: TOKEN_ENV },
        state_directory: stateDir2,
        workspace_grants: [],
        assistant_workspaces_instance_id: instA,
        default_assistant_workspace_root: "/Users/me/InstanceARoot",
      }),
      "utf8",
    );
    await instUnbaselined.daemon.start(instUnbaselined.ctx);
    await vi.waitFor(() => expect(instUnbaselined.children).toHaveLength(1));
    const afterStartUnbaselined = JSON.parse(
      readFileSync(path.join(computerDir2, "config.json"), "utf8"),
    ) as {
      default_assistant_workspace_root?: string;
      assistant_workspaces_instance_id?: string;
      assistant_workspaces_mirror_placeholder?: boolean;
    };
    expect(afterStartUnbaselined.assistant_workspaces_instance_id).toBe(instB2);
    expect(afterStartUnbaselined.assistant_workspaces_mirror_placeholder).toBe(
      true,
    );
    expect(
      afterStartUnbaselined.default_assistant_workspace_root,
    ).toBeUndefined();
    await instUnbaselined.daemon.stop("quit");
  });

  it("preserves unmarked same-instance manual clear without adding mirrorPlaceholder while retaining explicit placeholder across cold starts (Round 8 R8-1)", async () => {
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "cd-r8-manual-clear-"));
    const homeB = path.join(tmpRoot, "home-b");
    mkdirSync(homeB, { recursive: true });

    // Case 1: User manually cleared default_assistant_workspace_root and
    // assistant_workspace_overrides in same-instance computer/config.json
    // (preserving instB, with NO placeholder flag and NO configRevision),
    // while Desktop has no confirmed baseline or local paths for instB.
    const inst1 = setup({
      resolveLingerHome: () => homeB,
    });
    const computerDir1 = path.join(inst1.directory, "computer");
    const stateDir1 = path.join(computerDir1, "state");
    mkdirSync(stateDir1, { recursive: true });
    const instB1 = computeAssistantWorkspacesInstanceId({
      activeHome: homeB,
      daemonStateDir: stateDir1,
    });
    writeFileSync(
      path.join(computerDir1, "config.json"),
      JSON.stringify({
        runner_id: "comp-1",
        display_name: "ManualClearB",
        gateway: { url: "wss://gw.example/v1", token_env: TOKEN_ENV },
        state_directory: stateDir1,
        workspace_grants: [],
        assistant_workspaces_instance_id: instB1,
      }),
      "utf8",
    );
    await inst1.daemon.start(inst1.ctx);
    await vi.waitFor(() => expect(inst1.children).toHaveLength(1));
    const afterManualClear = JSON.parse(
      readFileSync(path.join(computerDir1, "config.json"), "utf8"),
    ) as {
      default_assistant_workspace_root?: string;
      assistant_workspace_overrides?: Record<string, unknown>;
      assistant_workspaces_instance_id?: string;
      assistant_workspaces_config_revision?: number;
      assistant_workspaces_mirror_placeholder?: boolean;
    };
    expect(afterManualClear.assistant_workspaces_instance_id).toBe(instB1);
    expect(afterManualClear.default_assistant_workspace_root).toBeUndefined();
    expect(afterManualClear.assistant_workspace_overrides).toBeUndefined();
    expect(
      afterManualClear.assistant_workspaces_config_revision,
    ).toBeUndefined();
    // MUST NOT re-stamp placeholder onto a genuine unmarked manual clear!
    expect(
      afterManualClear.assistant_workspaces_mirror_placeholder,
    ).toBeUndefined();
    await inst1.daemon.stop("quit");

    // Case 2: Same-instance empty mirror WITH configRevision tag preserves the
    // revision tag and STILL does NOT add mirrorPlaceholder.
    writeFileSync(
      path.join(computerDir1, "config.json"),
      JSON.stringify({
        runner_id: "comp-1",
        display_name: "ManualClearTagged",
        gateway: { url: "wss://gw.example/v1", token_env: TOKEN_ENV },
        state_directory: stateDir1,
        workspace_grants: [],
        assistant_workspaces_instance_id: instB1,
        assistant_workspaces_config_revision: 2,
      }),
      "utf8",
    );
    const inst1b = setup({
      directory: inst1.directory,
      resolveLingerHome: () => homeB,
    });
    await inst1b.daemon.start(inst1b.ctx);
    await vi.waitFor(() => expect(inst1b.children).toHaveLength(1));
    const afterTaggedEmpty = JSON.parse(
      readFileSync(path.join(computerDir1, "config.json"), "utf8"),
    ) as {
      assistant_workspaces_instance_id?: string;
      assistant_workspaces_config_revision?: number;
      assistant_workspaces_mirror_placeholder?: boolean;
    };
    expect(afterTaggedEmpty.assistant_workspaces_instance_id).toBe(instB1);
    expect(afterTaggedEmpty.assistant_workspaces_config_revision).toBe(2);
    expect(
      afterTaggedEmpty.assistant_workspaces_mirror_placeholder,
    ).toBeUndefined();
    await inst1b.daemon.stop("quit");

    // Case 3: Genuine explicit placeholder on disk stays placeholder across
    // repeated cold starts (never loses assistant_workspaces_mirror_placeholder).
    writeFileSync(
      path.join(computerDir1, "config.json"),
      JSON.stringify({
        runner_id: "comp-1",
        display_name: "ExplicitPlaceholder",
        gateway: { url: "wss://gw.example/v1", token_env: TOKEN_ENV },
        state_directory: stateDir1,
        workspace_grants: [],
        assistant_workspaces_instance_id: instB1,
        assistant_workspaces_mirror_placeholder: true,
      }),
      "utf8",
    );
    const inst2 = setup({
      directory: inst1.directory,
      resolveLingerHome: () => homeB,
    });
    await inst2.daemon.start(inst2.ctx);
    await vi.waitFor(() => expect(inst2.children).toHaveLength(1));
    const afterPlaceholder1 = JSON.parse(
      readFileSync(path.join(computerDir1, "config.json"), "utf8"),
    ) as {
      assistant_workspaces_instance_id?: string;
      assistant_workspaces_mirror_placeholder?: boolean;
    };
    expect(afterPlaceholder1.assistant_workspaces_instance_id).toBe(instB1);
    expect(afterPlaceholder1.assistant_workspaces_mirror_placeholder).toBe(
      true,
    );
    await inst2.daemon.stop("quit");

    const inst3 = setup({
      directory: inst1.directory,
      resolveLingerHome: () => homeB,
    });
    await inst3.daemon.start(inst3.ctx);
    await vi.waitFor(() => expect(inst3.children).toHaveLength(1));
    const afterPlaceholder2 = JSON.parse(
      readFileSync(path.join(computerDir1, "config.json"), "utf8"),
    ) as {
      assistant_workspaces_instance_id?: string;
      assistant_workspaces_mirror_placeholder?: boolean;
    };
    expect(afterPlaceholder2.assistant_workspaces_instance_id).toBe(instB1);
    expect(afterPlaceholder2.assistant_workspaces_mirror_placeholder).toBe(
      true,
    );
    await inst3.daemon.stop("quit");
  });

  it("preserves unmarked same-instance manual clear on disk even when Desktop has a confirmed non-empty baseline R@4 with no pending ops (Round 9 R9-1)", async () => {
    const tmpRoot = mkdtempSync(
      path.join(os.tmpdir(), "cd-r9-confirmed-clear-"),
    );
    const homeB = path.join(tmpRoot, "home-b");
    mkdirSync(homeB, { recursive: true });

    const inst = setup({
      resolveLingerHome: () => homeB,
    });
    const computerDir = path.join(inst.directory, "computer");
    const stateDir = path.join(computerDir, "state");
    mkdirSync(stateDir, { recursive: true });
    const instB = computeAssistantWorkspacesInstanceId({
      activeHome: homeB,
      daemonStateDir: stateDir,
    });

    // Desktop previously synced confirmed non-empty root R + custom override at rev 4 (empty queue).
    inst.config.update({
      assistantWorkspaces: {
        scoped: {
          [instB]: {
            defaultRoot: "/Users/me/ConfirmedRootR",
            overrides: {
              "agent-b": {
                customPath: "/Users/me/ConfirmedCustomB",
                folderName: "Bravo",
              },
            },
            hasConfirmedBaseline: true,
            confirmedDefaultRoot: "/Users/me/ConfirmedRootR",
            confirmedOverrides: {
              "agent-b": {
                customPath: "/Users/me/ConfirmedCustomB",
                folderName: "Bravo",
              },
            },
            baseRevision: 4,
          },
        },
      },
    });

    // User manually cleared default_assistant_workspace_root and
    // assistant_workspace_overrides in same-instance computer/config.json
    // (keeping instB, with NO mirrorPlaceholder and NO configRevision).
    writeFileSync(
      path.join(computerDir, "config.json"),
      JSON.stringify({
        runner_id: "comp-1",
        display_name: "ConfirmedClearB",
        gateway: { url: "wss://gw.example/v1", token_env: TOKEN_ENV },
        state_directory: stateDir,
        workspace_grants: [],
        assistant_workspaces_instance_id: instB,
      }),
      "utf8",
    );

    await inst.daemon.start(inst.ctx);
    await vi.waitFor(() => expect(inst.children).toHaveLength(1));
    const rewritten = JSON.parse(
      readFileSync(path.join(computerDir, "config.json"), "utf8"),
    ) as {
      default_assistant_workspace_root?: string;
      assistant_workspace_overrides?: Record<string, unknown>;
      assistant_workspaces_instance_id?: string;
      assistant_workspaces_config_revision?: number;
      assistant_workspaces_mirror_placeholder?: boolean;
    };
    expect(rewritten.assistant_workspaces_instance_id).toBe(instB);
    expect(rewritten.default_assistant_workspace_root).toBeUndefined();
    expect(rewritten.assistant_workspace_overrides).toBeUndefined();
    expect(rewritten.assistant_workspaces_config_revision).toBeUndefined();
    expect(rewritten.assistant_workspaces_mirror_placeholder).toBeUndefined();
    await inst.daemon.stop("quit");
  });

  it("launches standalone zero-DB gateway daemon without credentials or gateway URL and passes --standalone-gateway", async () => {
    const dir = mkdtempSync(
      path.join(os.tmpdir(), "linger-standalone-daemon-"),
    );
    const computerDir = path.join(dir, "computer");
    const config = new ConfigStore(path.join(dir, "config.json"), {
      appMode: "gateway",
      standaloneGatewaySetup: true,
    });
    const credentials = new CredentialStore(path.join(dir, "cred.json"));
    const spawns: Array<{
      readonly configFile: string;
      readonly env: Record<string, string>;
      readonly launchOptions: SpawnDaemonLaunchOptions | undefined;
    }> = [];
    const children: FakeChild[] = [];
    const daemon = new ComputerDaemonModule({
      directory: computerDir,
      credentials,
      env: {},
      spawn: (configFile, env, launchOptions) => {
        spawns.push({ configFile, env, launchOptions });
        const child = new FakeChild(configFile, env, launchOptions);
        children.push(child);
        return child;
      },
    });
    const bus = new EventBus();
    const ctx: ModuleContext = {
      config,
      bus,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      get: () => {
        throw new Error("not used");
      },
    };

    const standalonePayload = standaloneDaemonConfig(config.get(), {
      directory: computerDir,
    });
    expect(standalonePayload.runner_id).toBe(STANDALONE_GATEWAY_RUNNER_ID);
    expect(standalonePayload.standalone_gateway_only).toBe(true);
    expect(standalonePayload.desktop).toEqual({});
    expect("gateway" in standalonePayload).toBe(false);

    await daemon.start(ctx);
    await vi.waitFor(() => expect(spawns).toHaveLength(1));
    expect(path.basename(spawns[0]!.configFile)).toBe("standalone-config.json");
    expect(spawns[0]!.env[TOKEN_ENV]).toBeUndefined();
    expect(spawns[0]!.launchOptions).toEqual({
      gatewayOnly: true,
      standaloneGateway: true,
    });

    const written = JSON.parse(
      readFileSync(spawns[0]!.configFile, "utf8"),
    ) as Record<string, unknown>;
    expect(written.standalone_gateway_only).toBe(true);
    expect(written.runner_id).toBe(STANDALONE_GATEWAY_RUNNER_ID);
    expect(written.gateway).toBeUndefined();
    expect(written.desktop).toEqual({});
    expect(written.state_directory).toBe(path.join(computerDir, "state"));

    children[0]!.status("gateway_only", 0);
    await vi.waitFor(() => expect(daemon.state()).toBe("ready"));
    await daemon.stop("quit");
    rmSync(dir, { recursive: true, force: true });
  });

  it("terminates spawned standalone gateway child when ensureStandaloneGatewayStarted times out (P2-2)", async () => {
    const dir = mkdtempSync(
      path.join(os.tmpdir(), "linger-standalone-timeout-"),
    );
    const computerDir = path.join(dir, "computer");
    const config = new ConfigStore(path.join(dir, "config.json"), {
      appMode: "full",
      standaloneGatewaySetup: false,
    });
    const credentials = new CredentialStore(path.join(dir, "cred.json"));
    const children: FakeChild[] = [];
    const daemon = new ComputerDaemonModule({
      directory: computerDir,
      credentials,
      env: {},
      spawn: (configFile, env, launchOptions) => {
        const child = new FakeChild(configFile, env, launchOptions);
        children.push(child);
        return child;
      },
    });
    const bus = new EventBus();
    const ctx: ModuleContext = {
      config,
      bus,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      get: () => {
        throw new Error("not used");
      },
    };
    await daemon.start(ctx);
    config.update({ appMode: "gateway", standaloneGatewaySetup: true });

    // Child spawns but never emits a ready status before timeout.
    const started = await daemon.ensureStandaloneGatewayStarted(40);
    expect(started).toBe(false);
    expect(children).toHaveLength(1);
    expect(children[0]!.stopped).toBe(true);
    expect(daemon.state()).toBe("stopped");

    await daemon.stop("quit");
    rmSync(dir, { recursive: true, force: true });
  });

  it("stops active or draining standalone daemon even after computerId is enrolled, and fails closed on stop timeout (P1-1)", async () => {
    const dir = mkdtempSync(
      path.join(os.tmpdir(), "linger-standalone-stop-enrolled-"),
    );
    try {
      const computerDir = path.join(dir, "computer");
      const config = new ConfigStore(path.join(dir, "config.json"), {
        appMode: "gateway",
        standaloneGatewaySetup: true,
      });
      const credentials = new CredentialStore(path.join(dir, "cred.json"));
      const children: FakeChild[] = [];
      let autoExitOnStop = false;
      const daemon = new ComputerDaemonModule({
        directory: computerDir,
        credentials,
        env: {},
        stopGraceMs: 25,
        killFallbackMs: 25,
        spawn: (configFile, env, launchOptions) => {
          const child = new FakeChild(configFile, env, launchOptions);
          child.stop = () => {
            child.stopped = true;
            if (autoExitOnStop) child.exit(0);
          };
          children.push(child);
          return child;
        },
      });
      const bus = new EventBus();
      const ctx: ModuleContext = {
        config,
        bus,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        get: () => {
          throw new Error("not used");
        },
      };

      await daemon.start(ctx);
      await vi.waitFor(() => expect(children).toHaveLength(1));
      const standaloneChild = children[0]!;
      standaloneChild.status("gateway_only", 0);
      await vi.waitFor(() => expect(daemon.state()).toBe("ready"));

      // 1. Enrollment populates computerId while standalone child is STILL running.
      //    stopStandaloneGateway MUST NOT early-return; it must wait for confirmed exit.
      config.update({
        computerId: "cmp_enrolled_1",
        tenantId: "tenant_1",
      });
      let stopSettled = false;
      const stopPromise = daemon
        .stopStandaloneGateway("standalone_upgrade_complete")
        .then(() => {
          stopSettled = true;
        });

      await vi.waitFor(() => expect(standaloneChild.stopped).toBe(true));
      expect(stopSettled).toBe(false);
      expect(standaloneChild.written).toContainEqual({
        type: "shutdown",
        reason: "standalone_upgrade_complete",
      });

      standaloneChild.exit(0);
      await stopPromise;
      expect(stopSettled).toBe(true);
      expect(daemon.isBridgeConnected()).toBe(false);
      expect(daemon.state()).toBe("stopped");

      // 2. Standalone child already draining via computer.changed -> #restart() -> #terminate():
      //    stopStandaloneGateway MUST still wait for confirmed exit of the draining standalone child.
      config.update({
        computerId: undefined,
        tenantId: undefined,
        appMode: "gateway",
        standaloneGatewaySetup: true,
      });
      const restarted = await (async () => {
        const readyPromise = daemon.ensureStandaloneGatewayStarted(2_000);
        await vi.waitFor(() => expect(children).toHaveLength(2));
        children[1]!.status("gateway_only", 0);
        return readyPromise;
      })();
      expect(restarted).toBe(true);
      const drainingStandalone = children[1]!;

      config.update({
        computerId: "cmp_enrolled_2",
        tenantId: "tenant_2",
      });
      credentials.write({
        computerId: "cmp_enrolled_2",
        gatewayUrl: "wss://linger.example/v1/runner-gateway",
        token: TOKEN,
      });
      bus.emit("computer.changed", "cmp_enrolled_2");
      await vi.waitFor(() => expect(drainingStandalone.stopped).toBe(true));

      let drainStopResolved = false;
      const drainStopPromise = daemon
        .stopStandaloneGateway("standalone_upgrade_complete")
        .then(() => {
          drainStopResolved = true;
        });
      await flushEventLoopTurns();
      expect(drainStopResolved).toBe(false);

      autoExitOnStop = true;
      drainingStandalone.exit(0);
      await drainStopPromise;
      expect(drainStopResolved).toBe(true);

      // Managed replacement child spawned after draining standalone exited.
      await vi.waitFor(() => expect(children).toHaveLength(3));
      expect(children[2]!.launchOptions?.standaloneGateway).toBeUndefined();
      children[2]!.status("connected", 0);
      await vi.waitFor(() => expect(daemon.state()).toBe("ready"));

      // Calling stopStandaloneGateway while a managed child is running leaves it untouched.
      await daemon.stopStandaloneGateway("standalone_upgrade_complete");
      expect(children[2]!.stopped).toBe(false);
      expect(daemon.isBridgeConnected()).toBe(true);
      expect(daemon.state()).toBe("ready");

      await daemon.stop("quit");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects stopStandaloneGateway when a standalone child refuses to exit and remembers it across retries (P1-1)", async () => {
    const dir = mkdtempSync(
      path.join(os.tmpdir(), "linger-standalone-stop-timeout-"),
    );
    try {
      const computerDir = path.join(dir, "computer");
      const config = new ConfigStore(path.join(dir, "config.json"), {
        appMode: "gateway",
        standaloneGatewaySetup: true,
      });
      const credentials = new CredentialStore(path.join(dir, "cred.json"));
      const children: FakeChild[] = [];
      const daemon = new ComputerDaemonModule({
        directory: computerDir,
        credentials,
        env: {},
        stopGraceMs: 15,
        killFallbackMs: 15,
        spawn: (configFile, env, launchOptions) => {
          const child = new FakeChild(configFile, env, launchOptions);
          // Ignore stop() and kill() until the test explicitly exits the child.
          child.stop = () => {
            child.stopped = true;
          };
          child.kill = () => {
            child.killed = true;
          };
          children.push(child);
          return child;
        },
      });
      const bus = new EventBus();
      const ctx: ModuleContext = {
        config,
        bus,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        get: () => {
          throw new Error("not used");
        },
      };

      await daemon.start(ctx);
      await vi.waitFor(() => expect(children).toHaveLength(1));
      const hungChild = children[0]!;
      hungChild.status("gateway_only", 0);
      await vi.waitFor(() => expect(daemon.state()).toBe("ready"));

      config.update({ computerId: "cmp_enrolled_hung", tenantId: "tenant_1" });

      // Attempt 1: times out waiting for confirmed exit -> rejects (fail closed).
      await expect(
        daemon.stopStandaloneGateway("standalone_upgrade_complete"),
      ).rejects.toThrow(/timed out/i);
      expect(hungChild.stopped).toBe(true);
      expect(hungChild.killed).toBe(true);

      // Attempt 2 while child still has not exited -> STILL rejects!
      await expect(
        daemon.stopStandaloneGateway("standalone_upgrade_complete"),
      ).rejects.toThrow(/timed out/i);

      // Once child finally confirms exit, subsequent stop resolves cleanly.
      hungChild.exit(0);
      await expect(
        daemon.stopStandaloneGateway("standalone_upgrade_complete"),
      ).resolves.toBeUndefined();

      await daemon.stop("quit");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves managed daemon crash-retry timer when stopStandaloneGateway is called, while still cancelling standalone retry timers (P2-1)", async () => {
    vi.useFakeTimers();
    const managed = setup();
    try {
      await managed.daemon.start(managed.ctx);
      await vi.advanceTimersByTimeAsync(0);
      expect(managed.children).toHaveLength(1);

      // Crash the managed daemon so state="crashed" and the managed crash-retry timer is armed.
      managed.children[0]!.exit(1, "managed crash");
      expect(managed.daemon.state()).toBe("crashed");

      // Calling stopStandaloneGateway MUST NOT clear the managed crash-retry timer
      // or overwrite state="crashed" to "stopped".
      await managed.daemon.stopStandaloneGateway("standalone_upgrade_complete");
      expect(managed.daemon.state()).toBe("crashed");

      // Advancing past restartDelay(1) MUST still launch the managed retry child!
      await vi.advanceTimersByTimeAsync(restartDelay(1) + 50);
      expect(managed.children).toHaveLength(2);
    } finally {
      await managed.daemon.stop("quit");
      rmSync(managed.directory, { recursive: true, force: true });
    }

    // Conversely, a standalone daemon's own crash-retry timer IS cancelled.
    const dir = mkdtempSync(
      path.join(os.tmpdir(), "linger-standalone-retry-cancel-"),
    );
    try {
      const computerDir = path.join(dir, "computer");
      const config = new ConfigStore(path.join(dir, "config.json"), {
        appMode: "gateway",
        standaloneGatewaySetup: true,
      });
      const credentials = new CredentialStore(path.join(dir, "cred.json"));
      const children: FakeChild[] = [];
      const daemon = new ComputerDaemonModule({
        directory: computerDir,
        credentials,
        env: {},
        spawn: (configFile, env, launchOptions) => {
          const child = new FakeChild(configFile, env, launchOptions);
          children.push(child);
          return child;
        },
      });
      const bus = new EventBus();
      const ctx: ModuleContext = {
        config,
        bus,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        get: () => {
          throw new Error("not used");
        },
      };

      await daemon.start(ctx);
      await vi.advanceTimersByTimeAsync(0);
      expect(children).toHaveLength(1);

      children[0]!.exit(1, "standalone crash");
      expect(daemon.state()).toBe("crashed");

      await daemon.stopStandaloneGateway("standalone_upgrade_complete");
      expect(daemon.state()).toBe("stopped");

      await vi.advanceTimersByTimeAsync(restartDelay(1) + 50);
      expect(children).toHaveLength(1);
      await daemon.stop("quit");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("requires confirmed onProcessExit before stopStandaloneGateway resolves and fails closed when bridge drops while OS child stays alive (R2 P1-1)", async () => {
    const dir = mkdtempSync(
      path.join(os.tmpdir(), "linger-standalone-process-exit-"),
    );
    try {
      const computerDir = path.join(dir, "computer");
      const config = new ConfigStore(path.join(dir, "config.json"), {
        appMode: "gateway",
        standaloneGatewaySetup: true,
      });
      const credentials = new CredentialStore(path.join(dir, "cred.json"));

      // Part A: Child exposing both onExit (bridge teardown) and onProcessExit (OS exit).
      const bridgeExits: Array<(code: number | null, reason?: string) => void> =
        [];
      const osExits: Array<(code: number | null) => void> = [];
      const lines: Array<(line: string) => void> = [];
      let osExited = false;
      let stoppedCount = 0;
      let killedCount = 0;
      const emitBridgeLoss = (reason: string): void => {
        for (const listener of bridgeExits.splice(0)) listener(null, reason);
      };
      const emitOsExit = (code: number | null): void => {
        if (osExited) return;
        osExited = true;
        for (const listener of osExits.splice(0)) listener(code);
        for (const listener of bridgeExits.splice(0)) listener(code);
      };

      const daemon = new ComputerDaemonModule({
        directory: computerDir,
        credentials,
        env: {},
        stopGraceMs: 25,
        killFallbackMs: 25,
        spawn: () => ({
          mode: "socket",
          pid: 987_654,
          onExit: (listener) => {
            if (osExited) listener(0);
            else bridgeExits.push(listener);
          },
          onProcessExit: (listener) => {
            if (osExited) listener(0);
            else osExits.push(listener);
          },
          onLine: (listener) => {
            lines.push(listener);
          },
          write: () => {},
          stop: () => {
            stoppedCount += 1;
            // Simulate bridge disconnecting while the OS process is still alive.
            emitBridgeLoss("desktop bridge socket closed");
          },
          kill: () => {
            killedCount += 1;
            // Deliberately keep OS process alive until the test explicitly exits it.
          },
        }),
      });

      const bus = new EventBus();
      const ctx: ModuleContext = {
        config,
        bus,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        get: () => {
          throw new Error("not used");
        },
      };

      await daemon.start(ctx);
      await vi.waitFor(() => expect(lines.length).toBeGreaterThan(0));
      for (const listener of lines) {
        listener(
          JSON.stringify({
            type: "status",
            gateway_state: "gateway_only",
            active_operations: 0,
          }),
        );
      }
      await vi.waitFor(() => expect(daemon.state()).toBe("ready"));

      // Bridge drops while the real OS process is still alive (before upgrade even begins).
      emitBridgeLoss("desktop bridge socket connect timeout");
      expect(daemon.isBridgeConnected()).toBe(false);

      // Enrollment populates computerId; stopStandaloneGateway MUST STILL find the
      // live OS child, refuse to treat bridge loss as OS exit, and reject on timeout.
      config.update({ computerId: "cmp_r2_p1_1", tenantId: "tenant_1" });
      await expect(
        daemon.stopStandaloneGateway("standalone_upgrade_complete"),
      ).rejects.toThrow(/timed out/i);
      expect(stoppedCount).toBe(1);
      expect(killedCount).toBe(1);

      // Once OS exit actually fires while stopStandaloneGateway is waiting, it resolves cleanly.
      let secondResolved = false;
      const secondStop = daemon
        .stopStandaloneGateway("standalone_upgrade_complete")
        .then(() => {
          secondResolved = true;
        });
      await flushEventLoopTurns();
      expect(secondResolved).toBe(false);
      emitOsExit(0);
      await secondStop;
      expect(secondResolved).toBe(true);
      await daemon.stop("quit");

      // Part B: Real slow OS child spawned via spawnDaemon detached-socket mode (POSIX).
      if (process.platform !== "win32") {
        const realDir = mkdtempSync(
          path.join(os.tmpdir(), "linger-real-slow-standalone-"),
        );
        let spawnedPid: number | undefined;
        try {
          const scriptPath = path.join(realDir, "slow-standalone.sh");
          writeFileSync(scriptPath, "#!/bin/sh\ntrap '' TERM\nsleep 15\n");
          chmodSync(scriptPath, 0o755);
          const logFile = path.join(realDir, "daemon.log");
          const realConfig = new ConfigStore(
            path.join(realDir, "config.json"),
            {
              appMode: "gateway",
              standaloneGatewaySetup: true,
            },
          );
          const realCreds = new CredentialStore(
            path.join(realDir, "cred.json"),
          );
          const realSocket = path.join(realDir, "bridge.sock");
          const realSpawn = spawnDaemon(scriptPath, logFile, {
            connectTimeoutMs: 60,
          });
          const realDaemon = new ComputerDaemonModule({
            directory: path.join(realDir, "computer"),
            credentials: realCreds,
            env: {},
            detachedSocket: true,
            desktopSocketPath: realSocket,
            attachSocket: async () => undefined,
            stopGraceMs: 40,
            killFallbackMs: 2_000,
            spawn: (configFile, env, launchOptions) => {
              const child = realSpawn(configFile, env, launchOptions);
              spawnedPid = child.pid;
              return child;
            },
          });
          const realCtx: ModuleContext = {
            config: realConfig,
            bus: new EventBus(),
            log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
            get: () => {
              throw new Error("not used");
            },
          };

          await realDaemon.start(realCtx);
          await vi.waitFor(() => expect(spawnedPid).toBeGreaterThan(1));
          // Wait for connectTimeoutMs so bridge onExit fires while the OS child is STILL alive.
          await vi.waitFor(
            () => expect(realDaemon.isBridgeConnected()).toBe(false),
            { timeout: 2_000 },
          );
          expect(() => process.kill(spawnedPid!, 0)).not.toThrow();

          realConfig.update({
            computerId: "cmp_real_slow",
            tenantId: "tenant_1",
          });
          await realDaemon.stopStandaloneGateway("standalone_upgrade_complete");
          // Confirm the real OS process has actually exited before stopStandaloneGateway resolved.
          expect(() => process.kill(spawnedPid!, 0)).toThrow();
          await realDaemon.stop("quit");
        } finally {
          if (spawnedPid && spawnedPid > 1) {
            try {
              process.kill(-spawnedPid, "SIGKILL");
            } catch {
              try {
                process.kill(spawnedPid, "SIGKILL");
              } catch {
                // Already exited.
              }
            }
          }
          rmSync(realDir, { recursive: true, force: true });
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("joins pending standalone attachments in stopStandaloneGateway and tears them down before resolving (R2 P1-2)", async () => {
    const dir = mkdtempSync(
      path.join(os.tmpdir(), "linger-standalone-pending-attach-"),
    );
    try {
      // Phase 1: stopStandaloneGateway called while attachSocket() itself is still pending.
      const socketPath1 = path.join(dir, "bridge-1.sock");
      const config1 = new ConfigStore(path.join(dir, "config-1.json"), {
        appMode: "gateway",
        standaloneGatewaySetup: true,
      });
      const creds1 = new CredentialStore(path.join(dir, "cred-1.json"));
      let resolveAttach1!: (child: DaemonChild | undefined) => void;
      const attachPromise1 = new Promise<DaemonChild | undefined>((resolve) => {
        resolveAttach1 = resolve;
      });
      const spawn1 = vi.fn(() => {
        throw new Error("spawn should not be called for cancelled attach");
      });
      const daemon1 = new ComputerDaemonModule({
        directory: path.join(dir, "computer-1"),
        credentials: creds1,
        env: {},
        detachedSocket: true,
        desktopSocketPath: socketPath1,
        stopGraceMs: 5_000,
        killFallbackMs: 5_000,
        attachSocket: () => attachPromise1,
        spawn: spawn1,
      });
      const ctx1: ModuleContext = {
        config: config1,
        bus: new EventBus(),
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        get: () => {
          throw new Error("not used");
        },
      };

      await daemon1.start(ctx1);
      config1.update({ computerId: "cmp_pending_1", tenantId: "tenant_1" });

      let stop1Resolved = false;
      const stop1Promise = daemon1
        .stopStandaloneGateway("standalone_upgrade_complete")
        .then(() => {
          stop1Resolved = true;
        });

      await flushEventLoopTurns();
      expect(stop1Resolved).toBe(false);

      // Now attachSocket resolves with a live standalone daemon child whose exit is held.
      const attached1 = new FakeChild(
        "standalone-config.json",
        {},
        {
          desktopSocket: socketPath1,
          standaloneGateway: true,
        },
      );
      const attached1OsExits: Array<(code: number | null) => void> = [];
      let attached1OsExited = false;
      attached1.onProcessExit = (listener) => {
        if (attached1OsExited) listener(0);
        else attached1OsExits.push(listener);
      };
      const origExit1 = attached1.exit.bind(attached1);
      attached1.exit = (code, reason) => {
        attached1OsExited = true;
        for (const listener of attached1OsExits.splice(0)) listener(code);
        origExit1(code, reason);
      };
      attached1.stop = () => {
        attached1.stopped = true;
      };
      attached1.kill = () => {
        attached1.killed = true;
      };
      resolveAttach1(attached1);

      await vi.waitFor(() => expect(attached1.lines.length).toBeGreaterThan(0));
      attached1.status("gateway_only", 0, undefined, {
        computer_id: STANDALONE_GATEWAY_RUNNER_ID,
        bridge_protocol_version: 1,
      });

      await vi.waitFor(() => expect(attached1.stopped).toBe(true));
      expect(stop1Resolved).toBe(false);
      expect(attached1.written).toContainEqual({
        type: "shutdown",
        reason: "standalone_upgrade_complete",
      });

      attached1.exit(0);
      await stop1Promise;
      expect(stop1Resolved).toBe(true);
      expect(attached1.detached).toBe(false);
      expect(spawn1).not.toHaveBeenCalled();
      await daemon1.stop("quit");

      // Phase 2: stopStandaloneGateway called while firstStatusPromise is pending,
      // and the attached standalone daemon refuses to exit -> MUST reject (fail closed).
      const socketPath2 = path.join(dir, "bridge-2.sock");
      const config2 = new ConfigStore(path.join(dir, "config-2.json"), {
        appMode: "gateway",
        standaloneGatewaySetup: true,
      });
      const creds2 = new CredentialStore(path.join(dir, "cred-2.json"));
      const attached2 = new FakeChild(
        "standalone-config.json",
        {},
        {
          desktopSocket: socketPath2,
          standaloneGateway: true,
        },
      );
      const attached2OsExits: Array<(code: number | null) => void> = [];
      let attached2OsExited = false;
      attached2.onProcessExit = (listener) => {
        if (attached2OsExited) listener(0);
        else attached2OsExits.push(listener);
      };
      const origExit2 = attached2.exit.bind(attached2);
      attached2.exit = (code, reason) => {
        attached2OsExited = true;
        for (const listener of attached2OsExits.splice(0)) listener(code);
        origExit2(code, reason);
      };
      attached2.stop = () => {
        attached2.stopped = true;
      };
      attached2.kill = () => {
        attached2.killed = true;
      };
      const daemon2 = new ComputerDaemonModule({
        directory: path.join(dir, "computer-2"),
        credentials: creds2,
        env: {},
        detachedSocket: true,
        desktopSocketPath: socketPath2,
        stopGraceMs: 20,
        killFallbackMs: 20,
        attachSocket: async () => attached2,
        spawn: () => {
          throw new Error("spawn should not be called");
        },
      });
      const ctx2: ModuleContext = {
        config: config2,
        bus: new EventBus(),
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        get: () => {
          throw new Error("not used");
        },
      };

      await daemon2.start(ctx2);
      await vi.waitFor(() => expect(attached2.lines.length).toBeGreaterThan(0));
      config2.update({ computerId: "cmp_pending_2", tenantId: "tenant_1" });

      const stop2Promise = daemon2.stopStandaloneGateway(
        "standalone_upgrade_complete",
      );
      attached2.status("gateway_only", 0, undefined, {
        computer_id: STANDALONE_GATEWAY_RUNNER_ID,
        bridge_protocol_version: 1,
      });

      await expect(stop2Promise).rejects.toThrow(/timed out/i);
      expect(attached2.stopped).toBe(true);
      expect(attached2.killed).toBe(true);

      // Once it exits, retry resolves cleanly.
      attached2.exit(0);
      await expect(
        daemon2.stopStandaloneGateway("standalone_upgrade_complete"),
      ).resolves.toBeUndefined();
      await daemon2.stop("quit");

      // Phase 3: Pending attach resolves to a MANAGED daemon (different computer_id) ->
      // detaches cleanly without stopping or killing it.
      const socketPath3 = path.join(dir, "bridge-3.sock");
      const config3 = new ConfigStore(path.join(dir, "config-3.json"), {
        appMode: "gateway",
        standaloneGatewaySetup: true,
      });
      const creds3 = new CredentialStore(path.join(dir, "cred-3.json"));
      const managedAttached = new FakeSocketChild(
        "config.json",
        {},
        {
          desktopSocket: socketPath3,
        },
      );
      const daemon3 = new ComputerDaemonModule({
        directory: path.join(dir, "computer-3"),
        credentials: creds3,
        env: {},
        detachedSocket: true,
        desktopSocketPath: socketPath3,
        attachSocket: async () => managedAttached,
        spawn: () => {
          throw new Error("spawn should not be called");
        },
      });
      const ctx3: ModuleContext = {
        config: config3,
        bus: new EventBus(),
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        get: () => {
          throw new Error("not used");
        },
      };

      await daemon3.start(ctx3);
      await vi.waitFor(() =>
        expect(managedAttached.lines.length).toBeGreaterThan(0),
      );
      const stop3Promise = daemon3.stopStandaloneGateway(
        "standalone_upgrade_complete",
      );
      managedAttached.status("connected", 0, undefined, {
        computer_id: "cmp_managed_keep",
        bridge_protocol_version: 1,
      });
      await stop3Promise;
      expect(managedAttached.detached).toBe(true);
      expect(managedAttached.stopped).toBe(false);
      expect(managedAttached.killed).toBe(false);
      await daemon3.stop("quit");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("distinguishes bridge close from verified OS process exit on re-attached standalone daemons and verifies SIGTERM/SIGKILL/ESRCH (R3 P1-1)", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "linger-r3-p1-1-attached-"));
    try {
      // Part A: Re-attached standalone child without onProcessExit (like attachDesktopBridgeSocket).
      // Closing the bridge while OS PID stays alive MUST NOT mark exited; stopStandaloneGateway
      // must send SIGTERM -> SIGKILL, fail closed until ESRCH, and succeed once ESRCH arrives.
      const fakePid = 777_123;
      let pidAlive = true;
      const signalsSent: Array<string | number | undefined> = [];
      const origKill = process.kill.bind(process);
      const killSpy = vi
        .spyOn(process, "kill")
        .mockImplementation((pid: number, signal?: string | number) => {
          if (pid === fakePid) {
            if (signal === 0) {
              if (!pidAlive) {
                const err = new Error("ESRCH") as NodeJS.ErrnoException;
                err.code = "ESRCH";
                throw err;
              }
              return true;
            }
            signalsSent.push(signal);
            if (!pidAlive) {
              const err = new Error("ESRCH") as NodeJS.ErrnoException;
              err.code = "ESRCH";
              throw err;
            }
            return true;
          }
          return origKill(pid, signal);
        });

      try {
        const socketPath = path.join(dir, "bridge-a.sock");
        const config = new ConfigStore(path.join(dir, "config-a.json"), {
          appMode: "gateway",
          standaloneGatewaySetup: true,
        });
        const creds = new CredentialStore(path.join(dir, "cred-a.json"));
        const attached = new FakeSocketChild(
          "standalone-config.json",
          {},
          { desktopSocket: socketPath, standaloneGateway: true },
        );
        // Simulate attachDesktopBridgeSocket.kill() closing the bridge socket immediately.
        attached.stop = () => {
          attached.stopped = true;
          attached.exit(0);
        };
        attached.kill = () => {
          attached.killed = true;
          attached.exit(null);
        };
        let attachCalls = 0;
        const daemon = new ComputerDaemonModule({
          directory: path.join(dir, "computer-a"),
          credentials: creds,
          env: {},
          detachedSocket: true,
          desktopSocketPath: socketPath,
          stopGraceMs: 40,
          killFallbackMs: 40,
          attachSocket: async () => {
            attachCalls += 1;
            if (attachCalls === 1) {
              setImmediate(() =>
                attached.status("gateway_only", 0, 0, {
                  pid: fakePid,
                  computer_id: STANDALONE_GATEWAY_RUNNER_ID,
                  bridge_protocol_version: 1,
                }),
              );
              return attached;
            }
            return undefined;
          },
          spawn: () => {
            throw new Error(
              "spawn should not be called while attached PID is alive",
            );
          },
        });
        const ctx: ModuleContext = {
          config,
          bus: new EventBus(),
          log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
          get: () => {
            throw new Error("not used");
          },
        };

        await daemon.start(ctx);
        await vi.waitFor(() => expect(daemon.state()).toBe("ready"));

        // Bridge drops unexpectedly while the attached OS PID is STILL ALIVE.
        attached.exit(null, "desktop bridge socket closed");
        expect(daemon.isBridgeConnected()).toBe(false);

        config.update({ computerId: "cmp_r3_p1_1", tenantId: "tenant_1" });
        // Attempt 1: OS PID stays alive despite SIGTERM + SIGKILL -> MUST reject (fail closed).
        await expect(
          daemon.stopStandaloneGateway("standalone_upgrade_complete"),
        ).rejects.toThrow(/timed out/i);
        expect(signalsSent).toContain("SIGTERM");
        expect(signalsSent).toContain("SIGKILL");

        // Attempt 2 while OS PID is still alive -> STILL rejects!
        await expect(
          daemon.stopStandaloneGateway("standalone_upgrade_complete"),
        ).rejects.toThrow(/timed out/i);

        // Once OS PID actually exits (ESRCH), retry resolves cleanly.
        pidAlive = false;
        await expect(
          daemon.stopStandaloneGateway("standalone_upgrade_complete"),
        ).resolves.toBeUndefined();
        await daemon.stop("quit");

        // Part A2: Attached standalone child with NO onProcessExit AND NO pid MUST fail closed
        // even when bridge onExit(0) fires.
        const socketPathNoPid = path.join(dir, "bridge-nopid.sock");
        const configNoPid = new ConfigStore(
          path.join(dir, "config-nopid.json"),
          { appMode: "gateway", standaloneGatewaySetup: true },
        );
        const attachedNoPid = new FakeSocketChild(
          "standalone-config.json",
          {},
          { desktopSocket: socketPathNoPid, standaloneGateway: true },
        );
        const daemonNoPid = new ComputerDaemonModule({
          directory: path.join(dir, "computer-nopid"),
          credentials: new CredentialStore(path.join(dir, "cred-nopid.json")),
          env: {},
          detachedSocket: true,
          desktopSocketPath: socketPathNoPid,
          stopGraceMs: 20,
          killFallbackMs: 20,
          attachSocket: async () => {
            setImmediate(() =>
              attachedNoPid.status("gateway_only", 0, 0, {
                computer_id: STANDALONE_GATEWAY_RUNNER_ID,
                bridge_protocol_version: 1,
              }),
            );
            return attachedNoPid;
          },
          spawn: () => {
            throw new Error("spawn should not be called");
          },
        });
        await daemonNoPid.start({
          config: configNoPid,
          bus: new EventBus(),
          log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
          get: () => {
            throw new Error("not used");
          },
        });
        await vi.waitFor(() => expect(daemonNoPid.state()).toBe("ready"));
        configNoPid.update({ computerId: "cmp_nopid", tenantId: "tenant_1" });
        await expect(
          daemonNoPid.stopStandaloneGateway("standalone_upgrade_complete"),
        ).rejects.toThrow(/timed out/i);
        await daemonNoPid.stop("quit");
      } finally {
        killSpy.mockRestore();
      }

      // Part B: Real POSIX OS process + real Unix socket + real attachDesktopBridgeSocket.
      // Peer ignores SIGTERM and drops the bridge socket right after sending status while
      // staying alive; stopStandaloneGateway must escalate to SIGKILL and prove ESRCH.
      if (process.platform !== "win32") {
        const realRoot = mkdtempSync(path.join("/tmp", "lx-r3-p1-1-"));
        let realPeerPid: number | undefined;
        try {
          const sockPath = path.join(realRoot, "desktop-bridge.sock");
          const tokPath = desktopBridgeTokenPath(sockPath);
          const token = "a".repeat(64);
          writeFileSync(tokPath, `${token}\n`, { mode: 0o600 });
          chmodSync(tokPath, 0o600);
          chmodSync(realRoot, 0o700);
          const peerScript = path.join(realRoot, "peer.cjs");
          writeFileSync(
            peerScript,
            `
const net = require("node:net");
const fs = require("node:fs");
const readline = require("node:readline");
process.on("SIGTERM", () => {});
const sock = process.argv[2];
const server = net.createServer((conn) => {
  const rl = readline.createInterface({ input: conn });
  rl.on("line", (line) => {
    const msg = JSON.parse(line);
    if (msg.type === "hello") {
      conn.write(JSON.stringify({
        type: "status",
        gateway_state: "gateway_only",
        active_operations: 0,
        computer_id: ${JSON.stringify(STANDALONE_GATEWAY_RUNNER_ID)},
        pid: process.pid,
        bridge_protocol_version: 1,
      }) + "\\n");
      // Drop the bridge connection shortly after status while OS process stays alive.
      setTimeout(() => conn.destroy(), 25);
    }
  });
});
server.listen(sock, () => {
  fs.chmodSync(sock, 0o600);
  process.stdout.write("READY\\n");
});
setInterval(() => {}, 10_000);
`,
          );
          const peerProc = childProcess.spawn(
            process.execPath,
            [peerScript, sockPath],
            {
              stdio: ["ignore", "pipe", "pipe"],
            },
          );
          realPeerPid = peerProc.pid;
          await new Promise<void>((resolve, reject) => {
            peerProc.stdout.on("data", (chunk: Buffer) => {
              if (chunk.toString("utf8").includes("READY")) resolve();
            });
            peerProc.once("error", reject);
            peerProc.once("exit", (code) =>
              reject(new Error(`peer exited early: ${String(code)}`)),
            );
          });

          const realConfig = new ConfigStore(
            path.join(realRoot, "config.json"),
            { appMode: "gateway", standaloneGatewaySetup: true },
          );
          const realDaemon = new ComputerDaemonModule({
            directory: path.join(realRoot, "computer"),
            credentials: new CredentialStore(path.join(realRoot, "cred.json")),
            env: {},
            detachedSocket: true,
            desktopSocketPath: sockPath,
            stopGraceMs: 60,
            killFallbackMs: 2_000,
            spawn: () => {
              throw new Error("should attach, not spawn");
            },
          });
          await realDaemon.start({
            config: realConfig,
            bus: new EventBus(),
            log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
            get: () => {
              throw new Error("not used");
            },
          });
          await vi.waitFor(() => expect(realDaemon.state()).toBe("ready"));
          // Wait for the peer to close the bridge while staying alive in the OS.
          await vi.waitFor(() =>
            expect(realDaemon.isBridgeConnected()).toBe(false),
          );
          expect(() => process.kill(realPeerPid!, 0)).not.toThrow();

          realConfig.update({
            computerId: "cmp_real_attached",
            tenantId: "tenant_1",
          });
          await realDaemon.stopStandaloneGateway("standalone_upgrade_complete");
          // Confirm the real attached OS process actually exited (ESRCH).
          expect(() => process.kill(realPeerPid!, 0)).toThrow();
          await realDaemon.stop("quit");
        } finally {
          if (realPeerPid && realPeerPid > 1) {
            try {
              process.kill(realPeerPid, "SIGKILL");
            } catch {
              // Already exited.
            }
          }
          rmSync(realRoot, { recursive: true, force: true });
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("propagates unconfirmed standalone state on first-frame attach timeout and rejects upgrade (R3 P1-2)", async () => {
    const dir = mkdtempSync(
      path.join(os.tmpdir(), "linger-r3-p1-2-attach-timeout-"),
    );
    try {
      // Case A: First-frame attach times out while stopStandaloneGateway is waiting.
      const socketA = path.join(dir, "bridge-a.sock");
      const configA = new ConfigStore(path.join(dir, "config-a.json"), {
        appMode: "gateway",
        standaloneGatewaySetup: true,
      });
      const credsA = new CredentialStore(path.join(dir, "cred-a.json"));
      const silentA = new FakeSocketChild(
        "standalone-config.json",
        {},
        { desktopSocket: socketA, standaloneGateway: true },
      );
      const spawnA = vi.fn(() => {
        throw new Error("spawn must not run on unconfirmed standalone timeout");
      });
      const daemonA = new ComputerDaemonModule({
        directory: path.join(dir, "computer-a"),
        credentials: credsA,
        env: {},
        detachedSocket: true,
        desktopSocketPath: socketA,
        attachStatusTimeoutMs: 30,
        attachSocket: async () => silentA,
        spawn: spawnA,
      });
      await daemonA.start({
        config: configA,
        bus: new EventBus(),
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        get: () => {
          throw new Error("not used");
        },
      });
      await vi.waitFor(() => expect(silentA.lines.length).toBeGreaterThan(0));
      configA.update({ computerId: "cmp_r3_p1_2a", tenantId: "tenant_1" });
      credsA.write({
        computerId: "cmp_r3_p1_2a",
        gatewayUrl: "wss://linger.example/v1/runner-gateway",
        token: TOKEN,
      });

      await expect(
        daemonA.stopStandaloneGateway("standalone_upgrade_complete"),
      ).rejects.toThrow(/timed out|unconfirmed/i);
      expect(silentA.detachCalls).toBe(1);
      // Retrying stopStandaloneGateway MUST STILL fail closed.
      await expect(
        daemonA.stopStandaloneGateway("standalone_upgrade_complete"),
      ).rejects.toThrow(/timed out|unconfirmed/i);
      // Managed daemon startup MUST ALSO be blocked while standalone attach is unconfirmed.
      expect(await daemonA.waitForManagedDaemonForUpgrade(60)).toBe(
        "not_ready",
      );
      expect(spawnA).not.toHaveBeenCalled();
      await daemonA.stop("quit");

      // Case B: First-frame attach times out BEFORE stopStandaloneGateway is called.
      const socketB = path.join(dir, "bridge-b.sock");
      const configB = new ConfigStore(path.join(dir, "config-b.json"), {
        appMode: "gateway",
        standaloneGatewaySetup: true,
      });
      const silentB = new FakeSocketChild(
        "standalone-config.json",
        {},
        { desktopSocket: socketB, standaloneGateway: true },
      );
      const spawnB = vi.fn(() => {
        throw new Error("spawn must not run after standalone attach timeout");
      });
      const daemonB = new ComputerDaemonModule({
        directory: path.join(dir, "computer-b"),
        credentials: new CredentialStore(path.join(dir, "cred-b.json")),
        env: {},
        detachedSocket: true,
        desktopSocketPath: socketB,
        attachStatusTimeoutMs: 25,
        attachSocket: async () => silentB,
        spawn: spawnB,
      });
      await daemonB.start({
        config: configB,
        bus: new EventBus(),
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        get: () => {
          throw new Error("not used");
        },
      });
      await vi.waitFor(() => expect(silentB.detachCalls).toBe(1));
      expect(spawnB).not.toHaveBeenCalled();

      configB.update({ computerId: "cmp_r3_p1_2b", tenantId: "tenant_1" });
      await expect(
        daemonB.stopStandaloneGateway("standalone_upgrade_complete"),
      ).rejects.toThrow(/timed out|unconfirmed/i);
      await daemonB.stop("quit");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("blocks spawning any replacement managed daemon after standalone exit timeout until OS exit is confirmed (R3 P1-3)", async () => {
    const dir = mkdtempSync(
      path.join(os.tmpdir(), "linger-r3-p1-3-exit-barrier-"),
    );
    try {
      const config = new ConfigStore(path.join(dir, "config.json"), {
        appMode: "gateway",
        standaloneGatewaySetup: true,
      });
      const credentials = new CredentialStore(path.join(dir, "cred.json"));
      const bus = new EventBus();
      const spawned: Array<{
        readonly launchOptions: SpawnDaemonLaunchOptions | undefined;
        readonly emitOsExit: (code: number | null) => void;
        readonly emitStatus: (gatewayState: string) => void;
      }> = [];

      const warnEvents: string[] = [];
      const warnWaiters: Array<() => void> = [];
      const log = {
        info: vi.fn(),
        warn: vi.fn((event: string) => {
          warnEvents.push(event);
          for (const notify of warnWaiters.splice(0)) notify();
        }),
        error: vi.fn(),
      };
      const waitForWarnCount = async (
        event: string,
        count: number,
      ): Promise<void> => {
        while (warnEvents.filter((name) => name === event).length < count) {
          await new Promise<void>((resolve) => {
            warnWaiters.push(resolve);
          });
        }
      };

      const daemon = new ComputerDaemonModule({
        directory: path.join(dir, "computer"),
        credentials,
        env: {},
        stopGraceMs: 20,
        killFallbackMs: 20,
        spawn: (_configFile, _env, launchOptions) => {
          const bridgeExits: Array<
            (code: number | null, reason?: string) => void
          > = [];
          const osExits: Array<(code: number | null) => void> = [];
          const lines: Array<(line: string) => void> = [];
          let exited = false;
          const isStandalone = launchOptions?.standaloneGateway === true;
          const emitOsExit = (code: number | null): void => {
            if (exited) return;
            exited = true;
            for (const listener of osExits.splice(0)) listener(code);
            for (const listener of bridgeExits.splice(0)) listener(code);
          };
          const emitStatus = (gatewayState: string): void => {
            const frame = JSON.stringify({
              type: "status",
              gateway_state: gatewayState,
              active_operations: 0,
            });
            for (const listener of lines) listener(frame);
          };
          spawned.push({ launchOptions, emitOsExit, emitStatus });
          return {
            mode: "socket",
            onExit: (listener) => {
              if (exited) listener(0);
              else bridgeExits.push(listener);
            },
            onProcessExit: (listener) => {
              if (exited) listener(0);
              else osExits.push(listener);
            },
            onLine: (listener) => {
              lines.push(listener);
            },
            write: () => {},
            stop: () => {
              // Standalone refuses to exit; managed exits normally on stop.
              if (!isStandalone) emitOsExit(0);
            },
            kill: () => {
              if (!isStandalone) emitOsExit(null);
            },
          };
        },
      });
      await daemon.start({
        config,
        bus,
        log,
        get: () => {
          throw new Error("not used");
        },
      });
      await vi.waitFor(() => expect(spawned).toHaveLength(1));
      spawned[0]!.emitStatus("gateway_only");
      await vi.waitFor(() => expect(daemon.state()).toBe("ready"));

      // Enrollment writes credentials and fires computer.changed -> triggers #restart() -> #terminate().
      credentials.write({
        computerId: "cmp_r3_p1_3",
        gatewayUrl: "wss://linger.example/v1/runner-gateway",
        token: TOKEN,
      });
      config.update({
        computerId: "cmp_r3_p1_3",
        tenantId: "tenant_1",
      });
      bus.emit("computer.changed", "cmp_r3_p1_3");

      // Deterministically await observed termination timeout and blocked-restart events.
      await waitForWarnCount("computer_daemon.kill_timeout", 1);
      await waitForWarnCount(
        "computer_daemon.launch_blocked_unconfirmed_standalone",
        1,
      );
      // MUST NOT spawn a replacement managed daemon while old standalone is still alive!
      expect(spawned).toHaveLength(1);
      expect(daemon.isBridgeConnected()).toBe(false);

      // Explicit waitForManagedDaemonForUpgrade and repeated computer.changed MUST ALSO stay blocked.
      expect(await daemon.waitForManagedDaemonForUpgrade(60)).toBe("not_ready");
      bus.emit("computer.changed", "cmp_r3_p1_3");
      await waitForWarnCount(
        "computer_daemon.launch_blocked_unconfirmed_standalone",
        2,
      );
      expect(spawned).toHaveLength(1);

      // Once old standalone confirms OS exit, stopStandaloneGateway succeeds and
      // waitForManagedDaemonForUpgrade launches strictly a single replacement managed daemon.
      spawned[0]!.emitOsExit(0);
      await expect(
        daemon.stopStandaloneGateway("standalone_upgrade_complete"),
      ).resolves.toBeUndefined();

      const waitManaged = daemon.waitForManagedDaemonForUpgrade(2_000);
      await vi.waitFor(() => expect(spawned).toHaveLength(2));
      expect(spawned[1]!.launchOptions?.standaloneGateway).toBeUndefined();
      spawned[1]!.emitStatus("connected");
      expect(await waitManaged).toBe("ready");
      await new Promise((r) => setImmediate(r));
      expect(spawned).toHaveLength(2);

      await daemon.stop("quit");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("races startup wait against remaining readiness deadline and cancels expired launch attempts (R3 P2-1)", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "linger-r3-p2-1-deadline-"));
    try {
      const config = new ConfigStore(path.join(dir, "config.json"), {
        appMode: "gateway",
        standaloneGatewaySetup: true,
      });
      const credentials = new CredentialStore(path.join(dir, "cred.json"));
      let resolveHome!: (value: string | undefined) => void;
      const slowHomePromise = new Promise<string | undefined>((resolve) => {
        resolveHome = resolve;
      });
      const spawnSpy = vi.fn(
        (
          configFile: string,
          env: Record<string, string>,
          launchOptions?: SpawnDaemonLaunchOptions,
        ) => {
          return new FakeChild(configFile, env, launchOptions);
        },
      );

      const daemon = new ComputerDaemonModule({
        directory: path.join(dir, "computer"),
        credentials,
        env: {},
        resolveLingerHome: () => slowHomePromise,
        spawn: spawnSpy,
      });
      await daemon.start({
        config,
        bus: new EventBus(),
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        get: () => {
          throw new Error("not used");
        },
      });
      // Stop initial standalone child so we test cold managed launch during upgrade.
      await vi.waitFor(() => expect(spawnSpy).toHaveBeenCalledTimes(1));
      await daemon.stopStandaloneGateway("standalone_upgrade_complete");
      spawnSpy.mockClear();

      credentials.write({
        computerId: "cmp_r3_p2_1",
        gatewayUrl: "wss://linger.example/v1/runner-gateway",
        token: TOKEN,
      });
      config.update({
        computerId: "cmp_r3_p2_1",
        tenantId: "tenant_1",
      });

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      try {
        let readiness1Settled = false;
        const readiness1Promise = daemon
          .waitForManagedDaemonForUpgrade(60)
          .then((result) => {
            readiness1Settled = true;
            return result;
          });
        await vi.advanceTimersByTimeAsync(59);
        await flushEventLoopTurns();
        expect(readiness1Settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(await readiness1Promise).toBe("not_ready");

        // Resolving the stalled startup promise AFTER timeout MUST NOT spawn a late child.
        resolveHome(dir);
        await vi.advanceTimersByTimeAsync(100);
        await flushEventLoopTurns();
        expect(spawnSpy).not.toHaveBeenCalled();

        // Also verify slow attachSocket respects deadline and cancels expired launch attempt.
        let resolveSlowAttach!: (child: DaemonChild | undefined) => void;
        const slowAttachPromise = new Promise<DaemonChild | undefined>(
          (resolve) => {
            resolveSlowAttach = resolve;
          },
        );
        const attachSpawnSpy = vi.fn(
          (
            configFile: string,
            env: Record<string, string>,
            launchOptions?: SpawnDaemonLaunchOptions,
          ) => new FakeSocketChild(configFile, env, launchOptions),
        );
        const socketPath = path.join(dir, "slow-attach.sock");
        const config2 = new ConfigStore(path.join(dir, "config2.json"), {
          appMode: "gateway",
          standaloneGatewaySetup: false,
          computerId: "cmp_r3_p2_1b",
          tenantId: "tenant_1",
        });
        const creds2 = new CredentialStore(path.join(dir, "cred2.json"));
        creds2.write({
          computerId: "cmp_r3_p2_1b",
          gatewayUrl: "wss://linger.example/v1/runner-gateway",
          token: TOKEN,
        });
        const daemon2 = new ComputerDaemonModule({
          directory: path.join(dir, "computer2"),
          credentials: creds2,
          env: {},
          detachedSocket: true,
          desktopSocketPath: socketPath,
          attachSocket: () => slowAttachPromise,
          spawn: attachSpawnSpy,
        });
        // Do not start initial attach automatically; initialize ctx with no socket ready then test directly.
        await daemon2.start({
          config: new ConfigStore(path.join(dir, "config2-init.json"), {}),
          bus: new EventBus(),
          log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
          get: () => {
            throw new Error("not used");
          },
        });
        // Re-start with enrolled config so waitForManagedDaemonForUpgrade drives #launch -> attachSocket.
        const daemon3 = new ComputerDaemonModule({
          directory: path.join(dir, "computer3"),
          credentials: creds2,
          env: {},
          detachedSocket: true,
          desktopSocketPath: socketPath,
          attachSocket: () => slowAttachPromise,
          spawn: attachSpawnSpy,
        });
        await daemon3.start({
          config: config2,
          bus: new EventBus(),
          log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
          get: () => {
            throw new Error("not used");
          },
        });
        let readiness2Settled = false;
        const readiness2Promise = daemon3
          .waitForManagedDaemonForUpgrade(60)
          .then((result) => {
            readiness2Settled = true;
            return result;
          });
        await vi.advanceTimersByTimeAsync(59);
        await flushEventLoopTurns();
        expect(readiness2Settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(await readiness2Promise).toBe("not_ready");

        // Resolving slow attachSocket to undefined AFTER deadline must NOT spawn a late child.
        resolveSlowAttach(undefined);
        await vi.advanceTimersByTimeAsync(100);
        await flushEventLoopTurns();
        expect(attachSpawnSpy).not.toHaveBeenCalled();

        await daemon.stop("quit");
        await daemon2.stop("quit");
        await daemon3.stop("quit");
      } finally {
        vi.useRealTimers();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("blocks managed launch on computer.changed while pending standalone attach is live until attach settles and OS exit is confirmed (R4 P1)", async () => {
    const dir = mkdtempSync(
      path.join(os.tmpdir(), "linger-r4-p1-pending-attach-"),
    );
    try {
      const createProcessExitSocketChild = (
        socketPath: string,
        autoExitOnStop: boolean,
      ) => {
        const child = new FakeSocketChild(
          "standalone-config.json",
          {},
          { desktopSocket: socketPath, standaloneGateway: true },
        );
        const osExits: Array<(code: number | null) => void> = [];
        let osExited = false;
        const emitOsExit = (code: number | null): void => {
          if (osExited) return;
          osExited = true;
          for (const listener of osExits.splice(0)) listener(code);
          child.exit(code);
        };
        const handle: DaemonChild & {
          readonly fake: FakeSocketChild;
          readonly emitOsExit: (code: number | null) => void;
        } = Object.assign(child, {
          fake: child,
          emitOsExit,
          onProcessExit: (listener: (code: number | null) => void) => {
            if (osExited) listener(0);
            else osExits.push(listener);
          },
          stop: () => {
            child.stopped = true;
            if (autoExitOnStop) emitOsExit(0);
          },
          kill: () => {
            child.killed = true;
            if (autoExitOnStop) emitOsExit(null);
          },
        });
        return handle;
      };

      // Part A & B (Simulated): drive attachStatusTimeoutMs, stopGraceMs, and
      // killFallbackMs deterministically with fake timers before POSIX Part C.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      try {
        // Part A (Simulated): pending silent standalone attach + computer.changed ->
        // stays blocked while pending AND after first-frame timeout until OS exit is proved.
        const socketA = path.join(dir, "bridge-a.sock");
        const configA = new ConfigStore(path.join(dir, "config-a.json"), {
          appMode: "gateway",
          standaloneGatewaySetup: true,
        });
        const credsA = new CredentialStore(path.join(dir, "cred-a.json"));
        const busA = new EventBus();
        const silentA = createProcessExitSocketChild(socketA, false);
        const spawnedA: FakeSocketChild[] = [];
        let attachCallsA = 0;
        const daemonA = new ComputerDaemonModule({
          directory: path.join(dir, "computer-a"),
          credentials: credsA,
          env: {},
          detachedSocket: true,
          desktopSocketPath: socketA,
          attachStatusTimeoutMs: 120,
          attachSocket: async () => {
            attachCallsA += 1;
            return attachCallsA === 1 ? silentA : undefined;
          },
          spawn: (configFile, env, launchOptions) => {
            const child = new FakeSocketChild(configFile, env, launchOptions);
            spawnedA.push(child);
            return child;
          },
        });
        await daemonA.start({
          config: configA,
          bus: busA,
          log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
          get: () => {
            throw new Error("not used");
          },
        });
        await vi.waitFor(() =>
          expect(silentA.fake.lines.length).toBeGreaterThan(0),
        );

        // Enrollment fires computer.changed while first-frame attach is still pending.
        credsA.write({
          computerId: "cmp_r4_p1_a",
          gatewayUrl: "wss://linger.example/v1/runner-gateway",
          token: TOKEN,
        });
        configA.update({ computerId: "cmp_r4_p1_a", tenantId: "tenant_1" });
        busA.emit("computer.changed", "cmp_r4_p1_a");

        // While attach is still pending (before 120 ms timeout), ZERO managed daemon spawns.
        await vi.advanceTimersByTimeAsync(40);
        expect(spawnedA).toHaveLength(0);
        const waitA30 = daemonA.waitForManagedDaemonForUpgrade(30);
        await vi.advanceTimersByTimeAsync(30);
        expect(await waitA30).toBe("not_ready");
        expect(spawnedA).toHaveLength(0);

        // Advance past the 120 ms first-frame timeout: unconfirmed-exit barrier STILL blocks managed spawn.
        await vi.advanceTimersByTimeAsync(60);
        expect(silentA.fake.detachCalls).toBe(1);
        await vi.advanceTimersByTimeAsync(20);
        expect(spawnedA).toHaveLength(0);
        busA.emit("computer.changed", "cmp_r4_p1_a");
        await vi.advanceTimersByTimeAsync(25);
        expect(spawnedA).toHaveLength(0);

        // Once OS exit is confirmed, barrier clears and managed launch succeeds cleanly.
        silentA.emitOsExit(0);
        const readyA = daemonA.waitForManagedDaemonForUpgrade(2_000);
        await vi.waitFor(() => expect(spawnedA).toHaveLength(1));
        expect(spawnedA[0]!.launchOptions?.standaloneGateway).toBeUndefined();
        spawnedA[0]!.status("connected", 0, 0, {
          computer_id: "cmp_r4_p1_a",
          bridge_protocol_version: 1,
        });
        expect(await readyA).toBe("ready");
        await daemonA.stop("quit");

        // Part B (Simulated): pending standalone attach settles to a live standalone peer
        // that ignores stop/kill -> managed spawn remains blocked until OS exit is proved.
        const socketB = path.join(dir, "bridge-b.sock");
        const configB = new ConfigStore(path.join(dir, "config-b.json"), {
          appMode: "gateway",
          standaloneGatewaySetup: true,
        });
        const credsB = new CredentialStore(path.join(dir, "cred-b.json"));
        const busB = new EventBus();
        const stubbornB = createProcessExitSocketChild(socketB, false);
        const spawnedB: FakeSocketChild[] = [];
        let attachCallsB = 0;
        const daemonB = new ComputerDaemonModule({
          directory: path.join(dir, "computer-b"),
          credentials: credsB,
          env: {},
          detachedSocket: true,
          desktopSocketPath: socketB,
          stopGraceMs: 25,
          killFallbackMs: 25,
          attachStatusTimeoutMs: 500,
          attachSocket: async () => {
            attachCallsB += 1;
            return attachCallsB === 1 ? stubbornB : undefined;
          },
          spawn: (configFile, env, launchOptions) => {
            const child = new FakeSocketChild(configFile, env, launchOptions);
            spawnedB.push(child);
            return child;
          },
        });
        await daemonB.start({
          config: configB,
          bus: busB,
          log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
          get: () => {
            throw new Error("not used");
          },
        });
        await vi.waitFor(() =>
          expect(stubbornB.fake.lines.length).toBeGreaterThan(0),
        );

        credsB.write({
          computerId: "cmp_r4_p1_b",
          gatewayUrl: "wss://linger.example/v1/runner-gateway",
          token: TOKEN,
        });
        configB.update({ computerId: "cmp_r4_p1_b", tenantId: "tenant_1" });
        busB.emit("computer.changed", "cmp_r4_p1_b");
        await vi.advanceTimersByTimeAsync(25);
        expect(spawnedB).toHaveLength(0);

        // Peer reports standalone identity while staying alive past stopGraceMs + killFallbackMs.
        stubbornB.fake.status("gateway_only", 0, 0, {
          computer_id: STANDALONE_GATEWAY_RUNNER_ID,
          bridge_protocol_version: 1,
        });
        await vi.advanceTimersByTimeAsync(25);
        expect(stubbornB.fake.killed).toBe(true);
        await vi.advanceTimersByTimeAsync(45);
        // Still zero dual-daemon spawns while stubborn standalone peer has not confirmed OS exit.
        expect(spawnedB).toHaveLength(0);

        // Confirm OS exit -> subsequent computer.changed launches managed daemon cleanly.
        stubbornB.emitOsExit(0);
        busB.emit("computer.changed", "cmp_r4_p1_b");
        await vi.waitFor(() => expect(spawnedB).toHaveLength(1));
        expect(spawnedB[0]!.launchOptions?.standaloneGateway).toBeUndefined();
        await daemonB.stop("quit");
      } finally {
        vi.useRealTimers();
      }

      // Part C (Real POSIX Unix Peer + Real attachDesktopBridgeSocket):
      // Real peer delays first status frame and ignores SIGTERM; computer.changed arrives
      // while attach is live before first frame. Managed daemon MUST NOT spawn until the
      // real peer is killed and ESRCH confirms OS exit.
      if (process.platform !== "win32") {
        const realRoot = mkdtempSync(path.join("/tmp", "lx-r4-p1-real-"));
        let realPeerPid: number | undefined;
        try {
          const sockPath = path.join(realRoot, "desktop-bridge.sock");
          const tokPath = desktopBridgeTokenPath(sockPath);
          const token = "b".repeat(64);
          writeFileSync(tokPath, `${token}\n`, { mode: 0o600 });
          chmodSync(tokPath, 0o600);
          chmodSync(realRoot, 0o700);
          const peerScript = path.join(realRoot, "peer.cjs");
          writeFileSync(
            peerScript,
            `
const net = require("node:net");
const fs = require("node:fs");
const readline = require("node:readline");
process.on("SIGTERM", () => {});
const sock = process.argv[2];
const server = net.createServer((conn) => {
  const rl = readline.createInterface({ input: conn });
  rl.on("line", (line) => {
    const msg = JSON.parse(line);
    if (msg.type === "hello") {
      process.stdout.write("HELLO\\n");
      setTimeout(() => {
        if (!conn.destroyed) {
          conn.write(JSON.stringify({
            type: "status",
            gateway_state: "gateway_only",
            active_operations: 0,
            computer_id: ${JSON.stringify(STANDALONE_GATEWAY_RUNNER_ID)},
            pid: process.pid,
            bridge_protocol_version: 1,
          }) + "\\n");
        }
      }, 120);
    }
  });
});
server.listen(sock, () => {
  fs.chmodSync(sock, 0o600);
  process.stdout.write("READY\\n");
});
setInterval(() => {}, 10_000);
`,
          );
          const peerProc = childProcess.spawn(
            process.execPath,
            [peerScript, sockPath],
            { stdio: ["ignore", "pipe", "pipe"] },
          );
          realPeerPid = peerProc.pid;
          let helloReceived = false;
          let resolveHello!: () => void;
          const helloPromise = new Promise<void>((resolve) => {
            resolveHello = resolve;
          });
          await new Promise<void>((resolve, reject) => {
            peerProc.stdout.on("data", (chunk: Buffer) => {
              const text = chunk.toString("utf8");
              if (text.includes("READY")) resolve();
              if (text.includes("HELLO") && !helloReceived) {
                helloReceived = true;
                resolveHello();
              }
            });
            peerProc.once("error", reject);
            peerProc.once("exit", (code) =>
              reject(new Error(`peer exited early: ${String(code)}`)),
            );
          });

          const realConfig = new ConfigStore(
            path.join(realRoot, "config.json"),
            { appMode: "gateway", standaloneGatewaySetup: true },
          );
          const realCreds = new CredentialStore(
            path.join(realRoot, "cred.json"),
          );
          const realBus = new EventBus();
          const realSpawned: Array<{
            readonly child: FakeSocketChild;
            readonly peerAliveAtSpawn: boolean;
          }> = [];
          const realDaemon = new ComputerDaemonModule({
            directory: path.join(realRoot, "computer"),
            credentials: realCreds,
            env: {},
            detachedSocket: true,
            desktopSocketPath: sockPath,
            stopGraceMs: 50,
            killFallbackMs: 2_000,
            attachStatusTimeoutMs: 1_000,
            spawn: (configFile, env, launchOptions) => {
              let peerAliveAtSpawn = true;
              try {
                process.kill(realPeerPid!, 0);
              } catch {
                peerAliveAtSpawn = false;
              }
              const child = new FakeSocketChild(configFile, env, launchOptions);
              realSpawned.push({ child, peerAliveAtSpawn });
              return child;
            },
          });
          await realDaemon.start({
            config: realConfig,
            bus: realBus,
            log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
            get: () => {
              throw new Error("not used");
            },
          });
          await helloPromise;

          // Peer has received hello and is delaying its first status frame by 120 ms.
          realCreds.write({
            computerId: "cmp_r4_p1_real",
            gatewayUrl: "wss://linger.example/v1/runner-gateway",
            token: TOKEN,
          });
          realConfig.update({
            computerId: "cmp_r4_p1_real",
            tenantId: "tenant_1",
          });
          realBus.emit("computer.changed", "cmp_r4_p1_real");

          // While peer is still live before first frame, zero managed daemon spawns.
          await new Promise((r) => setTimeout(r, 50));
          expect(() => process.kill(realPeerPid!, 0)).not.toThrow();
          expect(realSpawned).toHaveLength(0);

          // Once peer reports standalone status, Desktop escalates to SIGKILL, proves ESRCH,
          // and ONLY THEN spawns the replacement managed daemon.
          await vi.waitFor(() => expect(realSpawned).toHaveLength(1), {
            timeout: 4_000,
          });
          expect(realSpawned[0]!.peerAliveAtSpawn).toBe(false);
          expect(
            realSpawned[0]!.child.launchOptions?.standaloneGateway,
          ).toBeUndefined();
          expect(() => process.kill(realPeerPid!, 0)).toThrow();
          await realDaemon.stop("quit");
        } finally {
          if (realPeerPid && realPeerPid > 1) {
            try {
              process.kill(realPeerPid, "SIGKILL");
            } catch {
              // Already exited.
            }
          }
          rmSync(realRoot, { recursive: true, force: true });
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("invalidates expired flushed restart attempt on readiness deadline without spawning post-timeout while allowing subsequent fresh restarts (R4 P2-1)", async () => {
    const dir = mkdtempSync(
      path.join(os.tmpdir(), "linger-r4-p2-1-flushed-restart-"),
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      // Part A: Flushed restart stalled in waitForGatewayDrain past 75 ms deadline.
      let resolveDrain1!: () => void;
      const drain1 = new Promise<void>((resolve) => {
        resolveDrain1 = resolve;
      });
      let drainCalls = 0;
      const configA = new ConfigStore(path.join(dir, "config-a.json"), {
        appMode: "full",
      });
      const credsA = new CredentialStore(path.join(dir, "cred-a.json"));
      const busA = new EventBus();
      const spawnedA: FakeChild[] = [];
      const daemonA = new ComputerDaemonModule({
        directory: path.join(dir, "computer-a"),
        credentials: credsA,
        env: {},
        waitForGatewayDrain: () => {
          drainCalls += 1;
          return drainCalls === 1 ? drain1 : Promise.resolve();
        },
        spawn: (configFile, env, launchOptions) => {
          const child = new FakeChild(configFile, env, launchOptions);
          spawnedA.push(child);
          return child;
        },
      });
      await daemonA.start({
        config: configA,
        bus: busA,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        get: () => {
          throw new Error("not used");
        },
      });
      expect(spawnedA).toHaveLength(0);

      credsA.write({
        computerId: "cmp_r4_p2_1a",
        gatewayUrl: "wss://linger.example/v1/runner-gateway",
        token: TOKEN,
      });
      configA.update({ computerId: "cmp_r4_p2_1a", tenantId: "tenant_1" });
      busA.emit("computer.changed", "cmp_r4_p2_1a");

      let readinessASettled = false;
      const readinessAPromise = daemonA
        .waitForManagedDaemonForUpgrade(75)
        .then((result) => {
          readinessASettled = true;
          return result;
        });
      await vi.advanceTimersByTimeAsync(74);
      await flushEventLoopTurns();
      expect(readinessASettled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await readinessAPromise).toBe("not_ready");
      expect(spawnedA).toHaveLength(0);

      // Resolving the expired restart's drain AFTER timeout MUST produce zero spawns.
      resolveDrain1();
      await vi.advanceTimersByTimeAsync(100);
      await flushEventLoopTurns();
      expect(spawnedA).toHaveLength(0);

      // Subsequent explicit fresh restart MUST still work cleanly!
      busA.emit("computer.changed", "cmp_r4_p2_1a");
      await vi.waitFor(() => expect(spawnedA).toHaveLength(1));
      spawnedA[0]!.status("connected", 0);
      await vi.waitFor(() => expect(daemonA.state()).toBe("ready"));
      await daemonA.stop("quit");

      // Part B: Flushed restart stalled inside #launch() pre-spawn (resolveLingerHome)
      // past 75 ms deadline -> zero post-timeout spawn, fresh restart succeeds cleanly.
      let resolveHome1!: (value: string | undefined) => void;
      const home1 = new Promise<string | undefined>((resolve) => {
        resolveHome1 = resolve;
      });
      let homeCalls = 0;
      const configB = new ConfigStore(path.join(dir, "config-b.json"), {
        appMode: "full",
      });
      const credsB = new CredentialStore(path.join(dir, "cred-b.json"));
      const busB = new EventBus();
      const spawnedB: FakeChild[] = [];
      const daemonB = new ComputerDaemonModule({
        directory: path.join(dir, "computer-b"),
        credentials: credsB,
        env: {},
        resolveLingerHome: () => {
          homeCalls += 1;
          return homeCalls === 1 ? home1 : dir;
        },
        spawn: (configFile, env, launchOptions) => {
          const child = new FakeChild(configFile, env, launchOptions);
          spawnedB.push(child);
          return child;
        },
      });
      await daemonB.start({
        config: configB,
        bus: busB,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        get: () => {
          throw new Error("not used");
        },
      });

      credsB.write({
        computerId: "cmp_r4_p2_1b",
        gatewayUrl: "wss://linger.example/v1/runner-gateway",
        token: TOKEN,
      });
      configB.update({ computerId: "cmp_r4_p2_1b", tenantId: "tenant_1" });
      busB.emit("computer.changed", "cmp_r4_p2_1b");

      let readinessBSettled = false;
      const readinessBPromise = daemonB
        .waitForManagedDaemonForUpgrade(75)
        .then((result) => {
          readinessBSettled = true;
          return result;
        });
      await vi.advanceTimersByTimeAsync(74);
      await flushEventLoopTurns();
      expect(readinessBSettled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await readinessBPromise).toBe("not_ready");
      expect(spawnedB).toHaveLength(0);

      // Resolving the stalled pre-spawn promise AFTER timeout MUST NOT spawn a child.
      resolveHome1(dir);
      await vi.advanceTimersByTimeAsync(100);
      await flushEventLoopTurns();
      expect(spawnedB).toHaveLength(0);

      // Fresh explicit upgrade wait / restart succeeds cleanly.
      const freshWait = daemonB.waitForManagedDaemonForUpgrade(2_000);
      await vi.waitFor(() => expect(spawnedB).toHaveLength(1));
      spawnedB[0]!.status("connected", 0);
      expect(await freshWait).toBe("ready");
      await daemonB.stop("quit");
    } finally {
      vi.useRealTimers();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns promptly near 60 ms startup deadline when racing a 450 ms stalled or silent-frame attach while retaining cleanup barrier until exit (R4 P2-2)", async () => {
    const dir = mkdtempSync(
      path.join(os.tmpdir(), "linger-r4-p2-2-bounded-startup-"),
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const createProcessExitSocketChild = (socketPath: string) => {
        const child = new FakeSocketChild(
          "standalone-config.json",
          {},
          { desktopSocket: socketPath, standaloneGateway: true },
        );
        const osExits: Array<(code: number | null) => void> = [];
        let osExited = false;
        const emitOsExit = (code: number | null): void => {
          if (osExited) return;
          osExited = true;
          for (const listener of osExits.splice(0)) listener(code);
          child.exit(code);
        };
        return Object.assign(child, {
          fake: child,
          emitOsExit,
          onProcessExit: (listener: (code: number | null) => void) => {
            if (osExited) listener(0);
            else osExits.push(listener);
          },
          stop: () => {
            child.stopped = true;
          },
          kill: () => {
            child.killed = true;
          },
        });
      };

      // Part A: 60 ms startup deadline racing a 450 ms stalled attachSocket() call.
      const socketA = path.join(dir, "stalled-attach.sock");
      const configA = new ConfigStore(path.join(dir, "config-a.json"), {
        appMode: "full",
        standaloneGatewaySetup: false,
      });
      const credsA = new CredentialStore(path.join(dir, "cred-a.json"));
      const lateAttachedA = createProcessExitSocketChild(socketA);
      const spawnedA: FakeSocketChild[] = [];
      let attachCallsA = 0;
      const daemonA = new ComputerDaemonModule({
        directory: path.join(dir, "computer-a"),
        credentials: credsA,
        env: {},
        detachedSocket: true,
        desktopSocketPath: socketA,
        stopGraceMs: 25,
        killFallbackMs: 25,
        attachStatusTimeoutMs: 450,
        attachSocket: async () => {
          attachCallsA += 1;
          if (attachCallsA === 1) {
            await new Promise((r) => setTimeout(r, 450));
            setImmediate(() =>
              lateAttachedA.fake.status("gateway_only", 0, 0, {
                computer_id: STANDALONE_GATEWAY_RUNNER_ID,
                bridge_protocol_version: 1,
              }),
            );
            return lateAttachedA;
          }
          return undefined;
        },
        spawn: (configFile, env, launchOptions) => {
          const child = new FakeSocketChild(configFile, env, launchOptions);
          spawnedA.push(child);
          return child;
        },
      });
      await daemonA.start({
        config: configA,
        bus: new EventBus(),
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        get: () => {
          throw new Error("not used");
        },
      });
      configA.update({ appMode: "gateway", standaloneGatewaySetup: true });

      let startedASettled = false;
      const startedAPromise = daemonA
        .ensureStandaloneGatewayStarted(60)
        .then((result) => {
          startedASettled = true;
          return result;
        });
      await vi.advanceTimersByTimeAsync(59);
      await flushEventLoopTurns();
      expect(startedASettled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await startedAPromise).toBe(false);
      expect(lateAttachedA.fake.stopped).toBe(false);
      expect(spawnedA).toHaveLength(0);

      // Tracked cleanup barrier MUST remain armed while the 450 ms attach is still pending.
      credsA.write({
        computerId: "cmp_r4_p2_2a",
        gatewayUrl: "wss://linger.example/v1/runner-gateway",
        token: TOKEN,
      });
      configA.update({ computerId: "cmp_r4_p2_2a", tenantId: "tenant_1" });
      const waitA40 = daemonA.waitForManagedDaemonForUpgrade(40);
      await vi.advanceTimersByTimeAsync(40);
      expect(await waitA40).toBe("not_ready");
      expect(spawnedA).toHaveLength(0);

      // Once the late attach resolves at 450 ms, background teardown stops it;
      // barrier stays armed until OS exit is confirmed, then clears cleanly.
      await vi.advanceTimersByTimeAsync(350);
      await vi.waitFor(() => expect(lateAttachedA.fake.stopped).toBe(true));
      const waitA30 = daemonA.waitForManagedDaemonForUpgrade(30);
      await vi.advanceTimersByTimeAsync(30);
      expect(await waitA30).toBe("not_ready");
      expect(spawnedA).toHaveLength(0);

      lateAttachedA.emitOsExit(0);
      await expect(
        daemonA.stopStandaloneGateway("standalone_upgrade_complete"),
      ).resolves.toBeUndefined();
      const waitManagedA = daemonA.waitForManagedDaemonForUpgrade(2_000);
      await vi.waitFor(() => expect(spawnedA).toHaveLength(1));
      spawnedA[0]!.status("connected", 0, 0, {
        computer_id: "cmp_r4_p2_2a",
        bridge_protocol_version: 1,
      });
      expect(await waitManagedA).toBe("ready");
      await daemonA.stop("quit");

      // Part B: 60 ms startup deadline racing a 450 ms silent first-frame attach.
      const socketB = path.join(dir, "silent-frame.sock");
      const configB = new ConfigStore(path.join(dir, "config-b.json"), {
        appMode: "full",
        standaloneGatewaySetup: false,
      });
      const credsB = new CredentialStore(path.join(dir, "cred-b.json"));
      const silentB = createProcessExitSocketChild(socketB);
      const spawnedB: FakeSocketChild[] = [];
      let attachCallsB = 0;
      const daemonB = new ComputerDaemonModule({
        directory: path.join(dir, "computer-b"),
        credentials: credsB,
        env: {},
        detachedSocket: true,
        desktopSocketPath: socketB,
        attachStatusTimeoutMs: 450,
        attachSocket: async () => {
          attachCallsB += 1;
          return attachCallsB === 1 ? silentB : undefined;
        },
        spawn: (configFile, env, launchOptions) => {
          const child = new FakeSocketChild(configFile, env, launchOptions);
          spawnedB.push(child);
          return child;
        },
      });
      await daemonB.start({
        config: configB,
        bus: new EventBus(),
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        get: () => {
          throw new Error("not used");
        },
      });
      configB.update({ appMode: "gateway", standaloneGatewaySetup: true });

      let startedBSettled = false;
      const startedBPromise = daemonB
        .ensureStandaloneGatewayStarted(60)
        .then((result) => {
          startedBSettled = true;
          return result;
        });
      await vi.advanceTimersByTimeAsync(59);
      await flushEventLoopTurns();
      expect(startedBSettled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await startedBPromise).toBe(false);
      expect(silentB.fake.detachCalls).toBe(0);
      expect(spawnedB).toHaveLength(0);

      // Barrier MUST remain armed both before and after the 450 ms first-frame timeout.
      credsB.write({
        computerId: "cmp_r4_p2_2b",
        gatewayUrl: "wss://linger.example/v1/runner-gateway",
        token: TOKEN,
      });
      configB.update({ computerId: "cmp_r4_p2_2b", tenantId: "tenant_1" });
      const waitB40Before = daemonB.waitForManagedDaemonForUpgrade(40);
      await vi.advanceTimersByTimeAsync(40);
      expect(await waitB40Before).toBe("not_ready");
      expect(spawnedB).toHaveLength(0);

      // Advance to the 450 ms silent-frame timeout so background teardown detaches.
      await vi.advanceTimersByTimeAsync(350);
      expect(silentB.fake.detachCalls).toBe(1);
      const waitB40After = daemonB.waitForManagedDaemonForUpgrade(40);
      await vi.advanceTimersByTimeAsync(40);
      expect(await waitB40After).toBe("not_ready");
      expect(spawnedB).toHaveLength(0);

      // Once OS exit is proved, barrier clears and managed startup succeeds cleanly.
      silentB.emitOsExit(0);
      await expect(
        daemonB.stopStandaloneGateway("standalone_upgrade_complete"),
      ).resolves.toBeUndefined();
      const waitManagedB = daemonB.waitForManagedDaemonForUpgrade(2_000);
      await vi.waitFor(() => expect(spawnedB).toHaveLength(1));
      spawnedB[0]!.status("connected", 0, 0, {
        computer_id: "cmp_r4_p2_2b",
        bridge_protocol_version: 1,
      });
      expect(await waitManagedB).toBe("ready");
      await daemonB.stop("quit");
    } finally {
      vi.useRealTimers();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps explicit binary rotation intact across readiness timeouts and rejects cancelled or skipped rotations without invoking deferred upgrade completion (R5 P1)", async () => {
    const dir = mkdtempSync(
      path.join(os.tmpdir(), "linger-r5-p1-rotation-isolation-"),
    );
    try {
      // Part A: Explicit binary rotation stalled in resolveLingerHome after prior
      // child exit must NOT be cancelled by a concurrent 75 ms readiness timeout,
      // and must recover cleanly with a live replacement child once released.
      const socketA = path.join(dir, "rot-a.sock");
      const configA = new ConfigStore(path.join(dir, "config-a.json"), {
        appMode: "full",
        computerId: "cmp_r5_p1_a",
        tenantId: "tenant_1",
      });
      const credsA = new CredentialStore(path.join(dir, "cred-a.json"));
      credsA.write({
        computerId: "cmp_r5_p1_a",
        gatewayUrl: "wss://linger.example/v1/runner-gateway",
        token: TOKEN,
      });
      const busA = new EventBus();
      const attachedA = new FakeSocketChild("attached-a", {});
      const spawnedA: FakeSocketChild[] = [];
      let resolveHomeA!: (value: string | undefined) => void;
      let resolveHomeEnteredA!: () => void;
      const homeEnteredA = new Promise<void>((resolve) => {
        resolveHomeEnteredA = resolve;
      });
      const homeGateA = new Promise<string | undefined>((resolve) => {
        resolveHomeA = resolve;
      });
      const daemonA = new ComputerDaemonModule({
        directory: path.join(dir, "computer-a"),
        credentials: credsA,
        env: {},
        detachedSocket: true,
        desktopSocketPath: socketA,
        platform: "darwin",
        expectedAppVersion: "0.6.0",
        deferBinaryRotationToCoordinator: true,
        attachSocket: async () => {
          setImmediate(() =>
            attachedA.status("connected", 0, 0, {
              pid: 7101,
              computer_id: "cmp_r5_p1_a",
              app_version: "0.5.9",
              bridge_protocol_version: 1,
            }),
          );
          return attachedA;
        },
        resolveLingerHome: () => {
          resolveHomeEnteredA();
          return homeGateA;
        },
        spawn: (configFile, env, launchOptions) => {
          const child = new FakeSocketChild(configFile, env, launchOptions);
          spawnedA.push(child);
          return child;
        },
      });
      const commitSeedA = vi.fn(async () => {});
      const onSwitchCompletedA = vi.fn(async () => {});
      const coordinatorA = new DeferredBackgroundUpgradeCoordinator({
        idleDebounceMs: 30_000,
        rotateDaemonBinary: async () => {
          await daemonA.rotateToExpectedBinaryNow();
        },
        commitDeferredSeed: commitSeedA,
        onSwitchCompleted: onSwitchCompletedA,
      });
      const ctxA: ModuleContext = {
        config: configA,
        bus: busA,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        get: <T>(name: string): T => {
          if (name === "ComputerDaemon") return daemonA as unknown as T;
          throw new Error(`unexpected module: ${name}`);
        },
      };
      await daemonA.start(ctxA);
      await vi.waitFor(() =>
        expect(daemonA.pendingBinaryRotation()).toBe(true),
      );
      await coordinatorA.start(ctxA);
      coordinatorA.registerPending({
        component: "seed",
        runningVersion: "0.5.9",
        targetVersion: "0.6.0",
      });

      let switchSettledA = false;
      const switchPromiseA = coordinatorA.forceSwitchNow().then((result) => {
        switchSettledA = true;
        return result;
      });

      await vi.waitFor(() => expect(attachedA.stopped).toBe(true));
      await homeEnteredA;
      expect(spawnedA).toHaveLength(0);
      expect(daemonA.isBridgeConnected()).toBe(false);

      // Concurrent bounded 75 ms readiness wait times out -> MUST NOT cancel rotation.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      try {
        let readinessASettled = false;
        const readinessAPromise = daemonA
          .waitForManagedDaemonForUpgrade(75)
          .then((result) => {
            readinessASettled = true;
            return result;
          });
        await vi.advanceTimersByTimeAsync(74);
        await flushEventLoopTurns();
        expect(readinessASettled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(await readinessAPromise).toBe("not_ready");

        // Rotation must still be pending (neither cancelled nor prematurely resolved).
        await vi.advanceTimersByTimeAsync(50);
        await flushEventLoopTurns();
        expect(switchSettledA).toBe(false);
        expect(commitSeedA).not.toHaveBeenCalled();
        expect(onSwitchCompletedA).not.toHaveBeenCalled();
        expect(coordinatorA.hasPendingUpgrade()).toBe(true);
        expect(spawnedA).toHaveLength(0);
      } finally {
        vi.useRealTimers();
      }

      // Releasing resolveLingerHome allows explicit binary rotation to finish cleanly.
      resolveHomeA(dir);
      expect(await switchPromiseA).toBe(true);
      expect(spawnedA).toHaveLength(1);
      expect(daemonA.isBridgeConnected()).toBe(true);
      expect(commitSeedA).toHaveBeenCalledTimes(1);
      expect(onSwitchCompletedA).toHaveBeenCalledTimes(1);
      expect(coordinatorA.hasPendingUpgrade()).toBe(false);
      await coordinatorA.stop();
      await daemonA.stop("quit");

      // Part B1: When an explicit binary rotation IS genuinely cancelled (e.g., via
      // daemon.stop), rotateToExpectedBinaryNow MUST reject so DeferredBackgroundUpgradeCoordinator
      // fails cleanly WITHOUT calling seed/completion callbacks or clearing pending state.
      const socketB = path.join(dir, "rot-b.sock");
      const configB = new ConfigStore(path.join(dir, "config-b.json"), {
        appMode: "full",
        computerId: "cmp_r5_p1_b",
        tenantId: "tenant_1",
      });
      const credsB = new CredentialStore(path.join(dir, "cred-b.json"));
      credsB.write({
        computerId: "cmp_r5_p1_b",
        gatewayUrl: "wss://linger.example/v1/runner-gateway",
        token: TOKEN,
      });
      const busB = new EventBus();
      const attachedB = new FakeSocketChild("attached-b", {});
      const spawnedB: FakeSocketChild[] = [];
      let resolveHomeB!: (value: string | undefined) => void;
      let resolveHomeEnteredB!: () => void;
      const homeEnteredB = new Promise<void>((resolve) => {
        resolveHomeEnteredB = resolve;
      });
      const homeGateB = new Promise<string | undefined>((resolve) => {
        resolveHomeB = resolve;
      });
      const daemonB = new ComputerDaemonModule({
        directory: path.join(dir, "computer-b"),
        credentials: credsB,
        env: {},
        detachedSocket: true,
        desktopSocketPath: socketB,
        platform: "darwin",
        expectedAppVersion: "0.6.0",
        deferBinaryRotationToCoordinator: true,
        attachSocket: async () => {
          setImmediate(() =>
            attachedB.status("connected", 0, 0, {
              pid: 7102,
              computer_id: "cmp_r5_p1_b",
              app_version: "0.5.9",
              bridge_protocol_version: 1,
            }),
          );
          return attachedB;
        },
        resolveLingerHome: () => {
          resolveHomeEnteredB();
          return homeGateB;
        },
        spawn: (configFile, env, launchOptions) => {
          const child = new FakeSocketChild(configFile, env, launchOptions);
          spawnedB.push(child);
          return child;
        },
      });
      const commitSeedB = vi.fn(async () => {});
      const onSwitchCompletedB = vi.fn(async () => {});
      const coordinatorB = new DeferredBackgroundUpgradeCoordinator({
        idleDebounceMs: 30_000,
        rotateDaemonBinary: async () => {
          await daemonB.rotateToExpectedBinaryNow();
        },
        commitDeferredSeed: commitSeedB,
        onSwitchCompleted: onSwitchCompletedB,
      });
      const ctxB: ModuleContext = {
        config: configB,
        bus: busB,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        get: <T>(name: string): T => {
          if (name === "ComputerDaemon") return daemonB as unknown as T;
          throw new Error(`unexpected module: ${name}`);
        },
      };
      await daemonB.start(ctxB);
      await vi.waitFor(() =>
        expect(daemonB.pendingBinaryRotation()).toBe(true),
      );
      await coordinatorB.start(ctxB);
      coordinatorB.registerPending({
        component: "seed",
        runningVersion: "0.5.9",
        targetVersion: "0.6.0",
      });

      const switchPromiseB = coordinatorB.forceSwitchNow();
      await vi.waitFor(() => expect(attachedB.stopped).toBe(true));
      await homeEnteredB;

      // Cancel rotation via daemon shutdown without stopping the coordinator first.
      await daemonB.stop("quit");
      expect(await switchPromiseB).toBe(false);
      expect(commitSeedB).not.toHaveBeenCalled();
      expect(onSwitchCompletedB).not.toHaveBeenCalled();
      expect(coordinatorB.state().phase).toBe("failed");
      expect(coordinatorB.hasPendingUpgrade()).toBe(true);
      expect(coordinatorB.state().pendingComponents).toEqual([
        "daemon",
        "seed",
      ]);
      expect(spawnedB).toHaveLength(0);
      expect(daemonB.isBridgeConnected()).toBe(false);

      resolveHomeB(dir);
      await flushEventLoopTurns();
      expect(spawnedB).toHaveLength(0);
      await coordinatorB.stop();

      // Part B2: When an explicit binary rotation's #launch returns skipped without
      // launching a replacement child (e.g., unenrolled mid-rotation), it MUST reject.
      const configC = new ConfigStore(path.join(dir, "config-c.json"), {
        appMode: "full",
        computerId: "cmp_r5_p1_c",
        tenantId: "tenant_1",
      });
      const credsC = new CredentialStore(path.join(dir, "cred-c.json"));
      credsC.write({
        computerId: "cmp_r5_p1_c",
        gatewayUrl: "wss://linger.example/v1/runner-gateway",
        token: TOKEN,
      });
      const spawnedC: FakeChild[] = [];
      let homeCallsC = 0;
      let resolveHomeC!: (value: string | undefined) => void;
      let resolveHomeEnteredC!: () => void;
      const homeEnteredC = new Promise<void>((resolve) => {
        resolveHomeEnteredC = resolve;
      });
      const homeGateC = new Promise<string | undefined>((resolve) => {
        resolveHomeC = resolve;
      });
      const daemonC = new ComputerDaemonModule({
        directory: path.join(dir, "computer-c"),
        credentials: credsC,
        env: {},
        resolveLingerHome: () => {
          homeCallsC += 1;
          if (homeCallsC === 1) return dir;
          resolveHomeEnteredC();
          return homeGateC;
        },
        spawn: (configFile, env, launchOptions) => {
          const child = new FakeChild(configFile, env, launchOptions);
          spawnedC.push(child);
          return child;
        },
      });
      await daemonC.start({
        config: configC,
        bus: new EventBus(),
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        get: () => {
          throw new Error("not used");
        },
      });
      await vi.waitFor(() => expect(spawnedC).toHaveLength(1));

      const rotatePromiseC = daemonC.rotateToExpectedBinaryNow();
      await homeEnteredC;
      configC.update({ computerId: undefined, tenantId: undefined });
      resolveHomeC(dir);

      await expect(rotatePromiseC).rejects.toThrow(
        /did not launch a replacement child/i,
      );
      expect(spawnedC).toHaveLength(1);
      expect(daemonC.isBridgeConnected()).toBe(false);
      await daemonC.stop("quit");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not stop a freshly created driver when an earlier stale launch attempt rejects asynchronously (R5 P3-1)", async () => {
    const dir = mkdtempSync(
      path.join(os.tmpdir(), "linger-r5-p3-1-driver-ownership-"),
    );
    try {
      // Part A: Stale attempt rejects in resolveLingerHome (before creating a driver)
      // AFTER a newer attempt created and started a fresh driver instance.
      const configA = new ConfigStore(path.join(dir, "config-a.json"), {
        appMode: "full",
      });
      const credsA = new CredentialStore(path.join(dir, "cred-a.json"));
      const busA = new EventBus();
      const spawnedA: FakeChild[] = [];
      let rejectHome1!: (error: Error) => void;
      const home1 = new Promise<string | undefined>((_resolve, reject) => {
        rejectHome1 = reject;
      });
      let homeCallsA = 0;
      const driversA: Array<{ starts: number; stops: number }> = [];

      const daemonA = new ComputerDaemonModule({
        directory: path.join(dir, "computer-a"),
        credentials: credsA,
        env: {},
        resolveLingerHome: () => {
          homeCallsA += 1;
          return homeCallsA === 1 ? home1 : dir;
        },
        createEmbeddedDriver: () => {
          const tracker = { starts: 0, stops: 0 };
          driversA.push(tracker);
          return {
            socket: path.join(dir, `driver-a-${driversA.length}.sock`),
            start: async () => {
              tracker.starts += 1;
            },
            stop: async () => {
              tracker.stops += 1;
            },
          };
        },
        spawn: (configFile, env, launchOptions) => {
          const child = new FakeChild(configFile, env, launchOptions);
          spawnedA.push(child);
          return child;
        },
      });
      await daemonA.start({
        config: configA,
        bus: busA,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        get: () => {
          throw new Error("not used");
        },
      });

      credsA.write({
        computerId: "cmp_r5_p3_1a",
        gatewayUrl: "wss://linger.example/v1/runner-gateway",
        token: TOKEN,
      });
      configA.update({ computerId: "cmp_r5_p3_1a", tenantId: "tenant_1" });
      busA.emit("computer.changed", "cmp_r5_p3_1a");

      // Attempt 1 stalls in resolveLingerHome and is invalidated on readiness timeout.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      try {
        const waitAttempt1 = daemonA.waitForManagedDaemonForUpgrade(60);
        await vi.advanceTimersByTimeAsync(60);
        expect(await waitAttempt1).toBe("not_ready");
        expect(driversA).toHaveLength(0);
        expect(spawnedA).toHaveLength(0);

        // Attempt 2 creates a fresh driver and spawns the managed daemon cleanly.
        const readyA = daemonA.waitForManagedDaemonForUpgrade(2_000);
        await vi.waitFor(() => expect(spawnedA).toHaveLength(1));
        spawnedA[0]!.status("connected", 0);
        expect(await readyA).toBe("ready");
        expect(driversA).toHaveLength(1);
        expect(driversA[0]).toEqual({ starts: 1, stops: 0 });

        // Stale Attempt 1 rejects asynchronously -> MUST NOT stop fresh driver2!
        rejectHome1(new Error("stale resolveLingerHome failure"));
        await vi.advanceTimersByTimeAsync(50);
        await flushEventLoopTurns();
        expect(driversA[0]!.stops).toBe(0);
        expect(daemonA.isBridgeConnected()).toBe(true);
        expect(daemonA.state()).toBe("ready");

        await daemonA.stop("quit");
        expect(driversA[0]!.stops).toBe(1);
      } finally {
        vi.useRealTimers();
      }

      // Part B: Stale attempt rejects in driver1.start() AFTER a newer attempt
      // replaced this.#driver with a fresh driver2 instance.
      const configB = new ConfigStore(path.join(dir, "config-b.json"), {
        appMode: "full",
        computerId: "cmp_r5_p3_1b",
        tenantId: "tenant_1",
      });
      const credsB = new CredentialStore(path.join(dir, "cred-b.json"));
      credsB.write({
        computerId: "cmp_r5_p3_1b",
        gatewayUrl: "wss://linger.example/v1/runner-gateway",
        token: TOKEN,
      });
      const busB = new EventBus();
      const spawnedB: FakeChild[] = [];
      let rejectDriver1Start!: (error: Error) => void;
      const driver1StartPromise = new Promise<void>((_resolve, reject) => {
        rejectDriver1Start = reject;
      });
      const driversB: Array<{ starts: number; stops: number }> = [];

      const daemonB = new ComputerDaemonModule({
        directory: path.join(dir, "computer-b"),
        credentials: credsB,
        env: {},
        createEmbeddedDriver: () => {
          const tracker = { starts: 0, stops: 0 };
          const idx = driversB.push(tracker);
          return {
            socket: path.join(dir, `driver-b-${idx}.sock`),
            start: async () => {
              tracker.starts += 1;
              if (idx === 1) {
                await driver1StartPromise;
              }
            },
            stop: async () => {
              tracker.stops += 1;
            },
          };
        },
        spawn: (configFile, env, launchOptions) => {
          const child = new FakeChild(configFile, env, launchOptions);
          spawnedB.push(child);
          return child;
        },
      });
      await daemonB.start({
        config: configB,
        bus: busB,
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        get: () => {
          throw new Error("not used");
        },
      });
      await vi.waitFor(() => expect(driversB).toHaveLength(1));
      expect(driversB[0]).toEqual({ starts: 1, stops: 0 });
      expect(spawnedB).toHaveLength(0);

      // Superseding restart stops driver1, installs fresh driver2, and spawns child.
      busB.emit("computer.changed", "cmp_r5_p3_1b");
      await vi.waitFor(() => expect(spawnedB).toHaveLength(1));
      spawnedB[0]!.status("connected", 0);
      await vi.waitFor(() => expect(daemonB.state()).toBe("ready"));
      expect(driversB).toHaveLength(2);
      expect(driversB[0]).toEqual({ starts: 1, stops: 1 });
      expect(driversB[1]).toEqual({ starts: 1, stops: 0 });

      // Stale driver1.start() rejects asynchronously -> MUST NOT stop fresh driver2!
      rejectDriver1Start(new Error("stale driver1 start failed"));
      await flushEventLoopTurns();
      expect(driversB[1]!.stops).toBe(0);
      expect(daemonB.isBridgeConnected()).toBe(true);
      expect(daemonB.state()).toBe("ready");

      await daemonB.stop("quit");
      expect(driversB[1]!.stops).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("ComputerDaemonModule external foreground lease", () => {
  it("propagates external foreground lease commands, status events, and clears on daemon exit", async () => {
    const { daemon, ctx, bus, children } = setup();
    const leaseEvents: unknown[] = [];
    bus.on("foreground_lease.changed", (next) => leaseEvents.push(next));

    await daemon.start(ctx);
    const child = children[0]!;
    daemon.acquireForegroundLease({
      holderId: "live-skydive-1",
      ownerKind: "skydive",
      mode: "drive",
      ttlMs: 15_000,
      deferLocalUnifiedMemory: true,
    });
    expect(child.written).toContainEqual({
      type: "desktop.foreground_lease",
      action: "acquire",
      holder_id: "live-skydive-1",
      owner_kind: "skydive",
      mode: "drive",
      ttl_ms: 15_000,
      defer_local_unified_memory: true,
    });

    child.send({
      type: "status",
      gateway_state: "connected",
      active_operations: 0,
      active_model_invokes: 0,
      foreground_lease: {
        active: true,
        holder_id: "live-skydive-1",
        owner_kind: "skydive",
        mode: "drive",
        defer_local_unified_memory: true,
        expires_at: "2026-12-26T12:00:15Z",
      },
    });
    expect(daemon.foregroundLease()).toEqual({
      active: true,
      holderId: "live-skydive-1",
      ownerKind: "skydive",
      mode: "drive",
      deferLocalUnifiedMemory: true,
      expiresAt: "2026-12-26T12:00:15Z",
    });

    // Explicit empty or whitespace holderId must be a strict no-op and never
    // escalate to release_all.
    const writtenBeforeBlankRelease = child.written.length;
    daemon.releaseForegroundLease("");
    daemon.releaseForegroundLease("   ");
    expect(child.written.length).toBe(writtenBeforeBlankRelease);

    daemon.releaseForegroundLease("live-skydive-1");
    expect(child.written).toContainEqual({
      type: "desktop.foreground_lease",
      action: "release",
      holder_id: "live-skydive-1",
    });

    // Omitting holderId (undefined) explicitly requests release_all.
    daemon.releaseForegroundLease();
    expect(child.written).toContainEqual({
      type: "desktop.foreground_lease",
      action: "release_all",
    });

    // Daemon exit clears any reported lease immediately.
    child.exit(1, "boom");
    expect(daemon.foregroundLease()).toBeUndefined();
    expect(leaseEvents).toEqual([
      {
        active: true,
        holderId: "live-skydive-1",
        ownerKind: "skydive",
        mode: "drive",
        deferLocalUnifiedMemory: true,
        expiresAt: "2026-12-26T12:00:15Z",
      },
      undefined,
    ]);
    await daemon.stop("quit");

    // Explicit stop (#terminate) also clears an active lease immediately.
    const {
      daemon: stopDaemon,
      ctx: stopCtx,
      bus: stopBus,
      children: stopChildren,
    } = setup();
    const stopLeaseEvents: unknown[] = [];
    stopBus.on("foreground_lease.changed", (next) =>
      stopLeaseEvents.push(next),
    );
    await stopDaemon.start(stopCtx);
    stopChildren[0]!.send({
      type: "status",
      gateway_state: "connected",
      active_operations: 0,
      active_model_invokes: 0,
      foreground_lease: {
        active: true,
        holder_id: "live-skydive-stop",
        owner_kind: "skydive",
        mode: "drive",
        defer_local_unified_memory: false,
      },
    });
    expect(stopDaemon.foregroundLease()?.holderId).toBe("live-skydive-stop");
    await stopDaemon.stop("quit");
    expect(stopDaemon.foregroundLease()).toBeUndefined();
    expect(stopLeaseEvents).toEqual([
      {
        active: true,
        holderId: "live-skydive-stop",
        ownerKind: "skydive",
        mode: "drive",
        deferLocalUnifiedMemory: false,
      },
      undefined,
    ]);
  });
});
