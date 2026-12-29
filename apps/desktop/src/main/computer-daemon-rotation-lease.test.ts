import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { CredentialStore } from "./computer-credential.js";
import {
  attachDesktopBridgeSocket,
  ComputerDaemonModule,
  spawnDaemon,
} from "./computer-daemon.js";
import { ConfigStore } from "./config.js";
import { DeferredBackgroundUpgradeCoordinator } from "./deferred-background-upgrade.js";
import { EventBus, type Module, type ModuleContext } from "./modules.js";

const TOKEN = "sr1.test-rotation-lease-0123456789abcdef";

function buildLockingSocketDaemonScript(options: {
  readonly appVersion: string;
  readonly shutdownHoldMs: number;
  readonly hangAfterBridgeClose?: boolean;
  readonly ignoreShutdown?: boolean;
  readonly failStartupWithError?: string;
  readonly omitStatusPid?: boolean;
}): string {
  return `#!${process.execPath}
import { execFileSync } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const sockIndex = args.indexOf("--desktop-socket");
const sockPath = process.env.TEST_DESKTOP_SOCKET || (sockIndex >= 0 ? args[sockIndex + 1] : "");
const stateDir = path.dirname(sockPath);
const tokenPath = path.join(stateDir, "desktop-bridge.token");
const leaseLockPath = path.join(stateDir, "test-instance.lease");
const ownerDir = path.join(stateDir, "daemon.lock");
const ownerFile = path.join(ownerDir, "owner.json");
const eventsFile = path.join(stateDir, "daemon-events.jsonl");

const logEvent = (event) => {
  try {
    writeFileSync(eventsFile, JSON.stringify({ ...event, pid: process.pid, at: Date.now() }) + "\\n", { flag: "a" });
  } catch {}
};

const failStartup = ${JSON.stringify(options.failStartupWithError ?? "")};
if (failStartup) {
  logEvent({ event: "startup_fail", reason: failStartup });
  process.stderr.write(failStartup + "\\n");
  process.exit(1);
}

mkdirSync(stateDir, { recursive: true, mode: 0o700 });

// Exclusive instance lease simulation: fails immediately with exact Go daemon
// message if the previous daemon has not released the lease yet.
let lockFd;
try {
  lockFd = openSync(leaseLockPath, "wx", 0o600);
  writeFileSync(lockFd, String(process.pid));
  closeSync(lockFd);
} catch {
  logEvent({ event: "lease_collision", version: ${JSON.stringify(options.appVersion)} });
  process.stderr.write("Local Computer Daemon is already running\\n");
  process.exit(1);
}

const readSelfStartTime = () => {
  if (process.platform === "linux") {
    try {
      const raw = readFileSync("/proc/self/stat", "utf8");
      const closeIdx = raw.lastIndexOf(")");
      const fields = raw.slice(closeIdx + 1).trim().split(/\\s+/);
      if (fields[19]) return fields[19];
    } catch {}
  } else if (process.platform === "darwin") {
    try {
      const lstart = execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(process.pid)], {
        env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
        encoding: "utf8",
      }).trim();
      const ms = Date.parse(lstart + " UTC");
      if (Number.isFinite(ms)) return new Date(ms).toISOString();
    } catch {}
  }
  return new Date().toISOString();
};

mkdirSync(ownerDir, { recursive: true, mode: 0o700 });
writeFileSync(
  ownerFile,
  JSON.stringify({
    pid: process.pid,
    processGroupId: process.pid,
    startTime: readSelfStartTime(),
    nonce: randomBytes(8).toString("hex"),
  }),
  { mode: 0o600 },
);

const releaseLease = () => {
  try { rmSync(ownerDir, { recursive: true, force: true }); } catch {}
  try { unlinkSync(leaseLockPath); } catch {}
};

const expectedToken = randomBytes(32).toString("hex");
let activeClient = null;
const server = createServer((socket) => {
  let authenticated = false;
  const rl = createInterface({ input: socket });
  rl.on("line", (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { socket.destroy(); return; }
    if (!authenticated) {
      const provided = typeof msg.auth_token === "string" ? msg.auth_token : "";
      const valid =
        msg.type === "hello" &&
        provided.length === expectedToken.length &&
        timingSafeEqual(Buffer.from(provided), Buffer.from(expectedToken));
      if (!valid) { socket.destroy(); return; }
      authenticated = true;
      if (activeClient && activeClient !== socket) activeClient.destroy();
      activeClient = socket;
      const statusPayload = {
        type: "status",
        gateway_state: "connected",
        active_operations: 0,
        active_model_invokes: 0,
        executable_path: process.argv[1],
        app_version: ${JSON.stringify(options.appVersion)},
        computer_id: "comp-rot-1",
        bridge_protocol_version: 1,
      };
      if (!${JSON.stringify(Boolean(options.omitStatusPid))}) {
        statusPayload.pid = process.pid;
      }
      socket.write(JSON.stringify(statusPayload) + "\\n");
      return;
    }
    if (msg.type === "drain_enter") {
      socket.write(JSON.stringify({
        type: "drain_ack",
        id: msg.id,
        draining: true,
        active_operations: 0,
        active_model_invokes: 0,
      }) + "\\n");
      return;
    }
    if (msg.type === "shutdown") {
      logEvent({ event: "shutdown_received", reason: msg.reason || "", version: ${JSON.stringify(options.appVersion)} });
      if (${JSON.stringify(Boolean(options.ignoreShutdown))}) {
        // Keep serving desktop-bridge.sock and holding the lease while ignoring shutdown.
        return;
      }
      // Reproduce an unpatched old daemon: close socket & unlink desktop-bridge.sock
      // IMMEDIATELY while still holding the instance lease during teardown!
      try { socket.end(); } catch {}
      server.close(() => {
        try { unlinkSync(tokenPath); } catch {}
        try { unlinkSync(sockPath); } catch {}
        logEvent({ event: "bridge_removed", version: ${JSON.stringify(options.appVersion)} });
        if (${JSON.stringify(Boolean(options.hangAfterBridgeClose))}) {
          setInterval(() => {}, 1000);
          return;
        }
        setTimeout(() => {
          releaseLease();
          logEvent({ event: "lease_released_and_exit", version: ${JSON.stringify(options.appVersion)} });
          process.exit(0);
        }, ${String(options.shutdownHoldMs)});
      });
    }
  });
});

process.on("SIGTERM", () => {
  if (${JSON.stringify(Boolean(options.hangAfterBridgeClose || options.ignoreShutdown))}) {
    logEvent({ event: "sigterm_ignored", version: ${JSON.stringify(options.appVersion)} });
    return;
  }
  logEvent({ event: "sigterm_received", version: ${JSON.stringify(options.appVersion)} });
  releaseLease();
  try { unlinkSync(tokenPath); } catch {}
  try { unlinkSync(sockPath); } catch {}
  process.exit(0);
});

server.listen(sockPath, () => {
  chmodSync(sockPath, 0o600);
  writeFileSync(tokenPath, expectedToken + "\\n", { mode: 0o600 });
  chmodSync(tokenPath, 0o600);
  logEvent({ event: "listening", version: ${JSON.stringify(options.appVersion)} });
});
`;
}

async function until(
  check: () => boolean,
  timeoutMs: number,
  what: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killQuietly(pid: number | undefined): void {
  if (!pid || pid <= 1) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already exited.
  }
}

function readEvents(
  eventsFile: string,
): Array<{ event: string; version?: string; reason?: string; pid?: number }> {
  if (!existsSync(eventsFile)) return [];
  return readFileSync(eventsFile, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map(
      (line) =>
        JSON.parse(line) as {
          event: string;
          version?: string;
          reason?: string;
          pid?: number;
        },
    );
}

describe.skipIf(process.platform === "win32")(
  "Desktop managed-attach desktop_binary_rotation lease race (#3091)",
  () => {
    const cleanups: (() => void)[] = [];

    afterEach(() => {
      for (const fn of cleanups.splice(0)) fn();
    });

    function createFixture(options: {
      readonly oldDaemon: Parameters<typeof buildLockingSocketDaemonScript>[0];
      readonly newDaemon: Parameters<typeof buildLockingSocketDaemonScript>[0];
      readonly stopGraceMs?: number;
      readonly killFallbackMs?: number;
    }) {
      const root = mkdtempSync(path.join("/tmp", "lx-rot-3091-"));
      cleanups.push(() => rmSync(root, { recursive: true, force: true }));
      const daemonDir = path.join(root, "computer");
      const stateDir = path.join(daemonDir, "state");
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      const sockPath = path.join(stateDir, "desktop-bridge.sock");
      const tokenPath = path.join(stateDir, "desktop-bridge.token");
      const eventsFile = path.join(stateDir, "daemon-events.jsonl");

      const oldBin = path.join(root, "daemon-old.mjs");
      const newBin = path.join(root, "daemon-new.mjs");
      writeFileSync(oldBin, buildLockingSocketDaemonScript(options.oldDaemon));
      chmodSync(oldBin, 0o755);
      writeFileSync(newBin, buildLockingSocketDaemonScript(options.newDaemon));
      chmodSync(newBin, 0o755);

      const config = new ConfigStore(path.join(root, "config.json"), {
        computerId: "comp-rot-1",
        tenantId: "tenant-1",
        displayName: "Rotation Machine",
      });
      const credentials = new CredentialStore(path.join(root, "cred.json"));
      credentials.write({
        computerId: "comp-rot-1",
        gatewayUrl: "wss://linger.example/v1/runner-gateway",
        token: TOKEN,
      });
      const bus = new EventBus();
      const logEvents: Array<{
        level: string;
        event: string;
        fields?: object;
      }> = [];
      const log = {
        info: vi.fn((event: string, fields?: object) => {
          logEvents.push({ level: "info", event, fields });
        }),
        warn: vi.fn((event: string, fields?: object) => {
          logEvents.push({ level: "warn", event, fields });
        }),
        error: vi.fn((event: string, fields?: object) => {
          logEvents.push({ level: "error", event, fields });
        }),
      };

      const daemon = new ComputerDaemonModule({
        directory: daemonDir,
        credentials,
        env: { HOME: root, PATH: process.env.PATH ?? "/usr/bin:/bin" },
        detachedSocket: true,
        desktopSocketPath: sockPath,
        expectedDaemonExecutable: newBin,
        expectedAppVersion: options.newDaemon.appVersion,
        deferBinaryRotationToCoordinator: true,
        stopGraceMs: options.stopGraceMs ?? 4_000,
        killFallbackMs: options.killFallbackMs ?? 1_000,
        attachSocket: attachDesktopBridgeSocket,
        spawn: spawnDaemon(newBin, path.join(root, "daemon.log")),
      });

      const commitSeed = vi.fn(async () => {});
      const coordinator = new DeferredBackgroundUpgradeCoordinator({
        idleDebounceMs: 25,
        drainSettleMs: 10,
        rotateDaemonBinary: async () => {
          await daemon.rotateToExpectedBinaryNow();
        },
        commitDeferredSeed: commitSeed,
      });
      const modules = new Map<string, Module>([["ComputerDaemon", daemon]]);
      const ctx: ModuleContext = {
        config,
        bus,
        log,
        get: <T extends Module>(name: string) => modules.get(name) as T,
      };

      return {
        root,
        stateDir,
        sockPath,
        tokenPath,
        eventsFile,
        oldBin,
        newBin,
        daemon,
        coordinator,
        commitSeed,
        ctx,
        logEvents,
      };
    }

    it("waits for verified OS process exit of an attached managed daemon before spawning the rotated binary and logs deferred_upgrade.completed only after the replacement is ready", async () => {
      const f = createFixture({
        oldDaemon: { appVersion: "0.16.1", shutdownHoldMs: 450 },
        newDaemon: { appVersion: "0.16.3", shutdownHoldMs: 0 },
      });

      const oldProc = spawn(f.oldBin, [], {
        cwd: f.root,
        env: { ...process.env, TEST_DESKTOP_SOCKET: f.sockPath },
        stdio: "ignore",
        detached: true,
      });
      cleanups.push(() => killQuietly(oldProc.pid));
      await until(
        () => existsSync(f.sockPath) && existsSync(f.tokenPath),
        5_000,
        "old daemon bridge to listen",
      );

      await f.daemon.start(f.ctx);
      await until(
        () => f.daemon.pendingBinaryRotation(),
        5_000,
        "pending binary rotation on attached old daemon",
      );
      await f.coordinator.start(f.ctx);
      f.coordinator.registerPending({
        component: "seed",
        runningVersion: "0.16.1",
        targetVersion: "0.16.3",
      });

      const switchOk = await f.coordinator.forceSwitchNow();
      expect(switchOk).toBe(true);

      // Zero lease collisions or startup exits on the replacement daemon.
      expect(
        f.logEvents.filter((entry) => entry.event === "computer_daemon.exited"),
      ).toEqual([]);
      const daemonEvents = readEvents(f.eventsFile);
      expect(
        daemonEvents.filter((entry) => entry.event === "lease_collision"),
      ).toEqual([]);

      // Old daemon released its lease cleanly without premature SIGTERM.
      expect(
        daemonEvents.some(
          (entry) =>
            entry.event === "lease_released_and_exit" &&
            entry.version === "0.16.1",
        ),
      ).toBe(true);
      expect(
        daemonEvents.some(
          (entry) =>
            entry.event === "sigterm_received" && entry.version === "0.16.1",
        ),
      ).toBe(false);

      // New daemon is already live & ready when deferred_upgrade.completed is logged.
      expect(f.daemon.state()).toBe("ready");
      expect(f.daemon.attachedAppVersion()).toBe("0.16.3");
      expect(f.commitSeed).toHaveBeenCalledTimes(1);
      expect(
        f.logEvents.some(
          (entry) => entry.event === "deferred_upgrade.completed",
        ),
      ).toBe(true);

      await f.coordinator.stop();
      await f.daemon.stop("quit");
    }, 20_000);

    it("escalates cleanly via SIGTERM -> SIGKILL when an attached managed daemon hangs after closing its bridge socket", async () => {
      const f = createFixture({
        oldDaemon: {
          appVersion: "0.16.1",
          shutdownHoldMs: 0,
          hangAfterBridgeClose: true,
        },
        newDaemon: { appVersion: "0.16.3", shutdownHoldMs: 0 },
        stopGraceMs: 300,
        killFallbackMs: 500,
      });

      const oldProc = spawn(f.oldBin, [], {
        cwd: f.root,
        env: { ...process.env, TEST_DESKTOP_SOCKET: f.sockPath },
        stdio: "ignore",
        detached: true,
      });
      const oldPid = oldProc.pid!;
      cleanups.push(() => killQuietly(oldPid));
      await until(
        () => existsSync(f.sockPath) && existsSync(f.tokenPath),
        5_000,
        "hung old daemon bridge to listen",
      );

      await f.daemon.start(f.ctx);
      await until(
        () => f.daemon.pendingBinaryRotation(),
        5_000,
        "pending binary rotation on hung daemon",
      );
      await f.coordinator.start(f.ctx);

      // Remove the simulated file-based lease lock only once the hung process
      // is actually killed by SIGKILL (a real OS flock is auto-released by the
      // kernel immediately on SIGKILL).
      oldProc.once("exit", () => {
        try {
          rmSync(path.join(f.stateDir, "test-instance.lease"), { force: true });
        } catch {
          // Already removed.
        }
      });

      const switchOk = await f.coordinator.forceSwitchNow();
      expect(switchOk).toBe(true);
      expect(isPidAlive(oldPid)).toBe(false);

      const daemonEvents = readEvents(f.eventsFile);
      expect(
        daemonEvents.some(
          (entry) =>
            entry.event === "sigterm_ignored" && entry.version === "0.16.1",
        ),
      ).toBe(true);
      expect(
        f.logEvents.some((entry) => entry.event === "computer_daemon.kill"),
      ).toBe(true);
      expect(f.daemon.state()).toBe("ready");
      expect(f.daemon.attachedAppVersion()).toBe("0.16.3");

      await f.coordinator.stop();
      await f.daemon.stop("quit");
    }, 20_000);

    it("fails rotateToExpectedBinaryNow and does NOT log deferred_upgrade.completed when the replacement daemon exits before becoming ready", async () => {
      const f = createFixture({
        oldDaemon: { appVersion: "0.16.1", shutdownHoldMs: 50 },
        newDaemon: {
          appVersion: "0.16.3",
          shutdownHoldMs: 0,
          failStartupWithError: "Local Computer Daemon is already running",
        },
      });

      const oldProc = spawn(f.oldBin, [], {
        cwd: f.root,
        env: { ...process.env, TEST_DESKTOP_SOCKET: f.sockPath },
        stdio: "ignore",
        detached: true,
      });
      cleanups.push(() => killQuietly(oldProc.pid));
      await until(
        () => existsSync(f.sockPath) && existsSync(f.tokenPath),
        5_000,
        "old daemon bridge to listen",
      );

      await f.daemon.start(f.ctx);
      await until(
        () => f.daemon.pendingBinaryRotation(),
        5_000,
        "pending binary rotation",
      );
      await f.coordinator.start(f.ctx);
      f.coordinator.registerPending({
        component: "seed",
        runningVersion: "0.16.1",
        targetVersion: "0.16.3",
      });

      const switchOk = await f.coordinator.forceSwitchNow();
      expect(switchOk).toBe(false);
      expect(f.coordinator.state().phase).toBe("failed");
      expect(f.coordinator.state().error).toContain(
        "Local Computer Daemon is already running",
      );
      expect(f.commitSeed).not.toHaveBeenCalled();
      expect(
        f.logEvents.some(
          (entry) => entry.event === "deferred_upgrade.completed",
        ),
      ).toBe(false);
      expect(
        f.logEvents.some((entry) => entry.event === "deferred_upgrade.failed"),
      ).toBe(true);

      await f.coordinator.stop();
      await f.daemon.stop("quit");
    }, 20_000);

    it("falls back gracefully without hanging when an attached managed daemon omits pid from status", async () => {
      const f = createFixture({
        oldDaemon: {
          appVersion: "0.16.1",
          shutdownHoldMs: 0,
          omitStatusPid: true,
        },
        newDaemon: { appVersion: "0.16.3", shutdownHoldMs: 0 },
      });

      const oldProc = spawn(f.oldBin, [], {
        cwd: f.root,
        env: { ...process.env, TEST_DESKTOP_SOCKET: f.sockPath },
        stdio: "ignore",
        detached: true,
      });
      cleanups.push(() => killQuietly(oldProc.pid));
      await until(
        () => existsSync(f.sockPath) && existsSync(f.tokenPath),
        5_000,
        "pidless old daemon bridge to listen",
      );

      await f.daemon.start(f.ctx);
      await until(
        () => f.daemon.pendingBinaryRotation(),
        5_000,
        "pending binary rotation on pidless daemon",
      );
      await f.coordinator.start(f.ctx);

      const switchOk = await f.coordinator.forceSwitchNow();
      expect(switchOk).toBe(true);
      expect(f.daemon.state()).toBe("ready");
      expect(f.daemon.attachedAppVersion()).toBe("0.16.3");

      await f.coordinator.stop();
      await f.daemon.stop("quit");
    }, 20_000);

    it("fails closed across 3 consecutive retries without logging deferred_upgrade.completed when old daemon ignores shutdown under signal EPERM (R1-P1-1, R2-P1-1)", async () => {
      const f = createFixture({
        oldDaemon: {
          appVersion: "0.16.1",
          shutdownHoldMs: 0,
          ignoreShutdown: true,
        },
        newDaemon: { appVersion: "0.16.3", shutdownHoldMs: 0 },
        stopGraceMs: 150,
        killFallbackMs: 150,
      });

      const oldProc = spawn(f.oldBin, [], {
        cwd: f.root,
        env: { ...process.env, TEST_DESKTOP_SOCKET: f.sockPath },
        stdio: "ignore",
        detached: true,
      });
      const oldPid = oldProc.pid!;
      cleanups.push(() => killQuietly(oldPid));
      await until(
        () => existsSync(f.sockPath) && existsSync(f.tokenPath),
        5_000,
        "ignoring old daemon bridge to listen",
      );

      await f.daemon.start(f.ctx);
      await until(
        () => f.daemon.pendingBinaryRotation(),
        5_000,
        "pending binary rotation",
      );
      await f.coordinator.start(f.ctx);
      f.coordinator.registerPending({
        component: "seed",
        runningVersion: "0.16.1",
        targetVersion: "0.16.3",
      });

      const realKill = process.kill.bind(process);
      let epermSignalAttempts = 0;
      const killSpy = vi
        .spyOn(process, "kill")
        .mockImplementation((pid: number, signal?: string | number) => {
          if (
            pid === oldPid &&
            (signal === "SIGTERM" || signal === "SIGKILL")
          ) {
            epermSignalAttempts += 1;
            const err = new Error("kill EPERM") as NodeJS.ErrnoException;
            err.code = "EPERM";
            throw err;
          }
          return realKill(pid, signal);
        });
      cleanups.push(() => killSpy.mockRestore());

      // All 3 consecutive forceSwitchNow() retries MUST fail closed with 0 lease collisions.
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        const switchOk = await f.coordinator.forceSwitchNow();
        expect(switchOk).toBe(false);
        expect(f.coordinator.state().phase).toBe("failed");
        expect(f.commitSeed).not.toHaveBeenCalled();
        expect(f.daemon.state()).not.toBe("ready");
        expect(
          f.logEvents.some(
            (entry) => entry.event === "deferred_upgrade.completed",
          ),
        ).toBe(false);
        expect(
          readEvents(f.eventsFile).filter(
            (entry) => entry.event === "lease_collision",
          ),
        ).toEqual([]);
      }
      expect(epermSignalAttempts).toBeGreaterThan(0);
      expect(
        f.logEvents.some((entry) => entry.event === "deferred_upgrade.failed"),
      ).toBe(true);

      killSpy.mockRestore();
      await f.coordinator.stop();
      await f.daemon.stop("quit");
    }, 20_000);

    it("fails closed across 3 consecutive retries without logging deferred_upgrade.completed when a pidless old daemon ignores shutdown (R1-P1-1, R2-P1-1)", async () => {
      const f = createFixture({
        oldDaemon: {
          appVersion: "0.16.1",
          shutdownHoldMs: 0,
          omitStatusPid: true,
          ignoreShutdown: true,
        },
        newDaemon: { appVersion: "0.16.3", shutdownHoldMs: 0 },
        stopGraceMs: 150,
        killFallbackMs: 150,
      });

      const oldProc = spawn(f.oldBin, [], {
        cwd: f.root,
        env: { ...process.env, TEST_DESKTOP_SOCKET: f.sockPath },
        stdio: "ignore",
        detached: true,
      });
      cleanups.push(() => killQuietly(oldProc.pid));
      await until(
        () => existsSync(f.sockPath) && existsSync(f.tokenPath),
        5_000,
        "pidless ignoring old daemon bridge to listen",
      );

      await f.daemon.start(f.ctx);
      await until(
        () => f.daemon.pendingBinaryRotation(),
        5_000,
        "pending binary rotation on pidless ignoring daemon",
      );
      await f.coordinator.start(f.ctx);
      f.coordinator.registerPending({
        component: "seed",
        runningVersion: "0.16.1",
        targetVersion: "0.16.3",
      });

      // All 3 consecutive forceSwitchNow() retries MUST fail closed with 0 lease collisions.
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        const switchOk = await f.coordinator.forceSwitchNow();
        expect(switchOk).toBe(false);
        expect(f.coordinator.state().phase).toBe("failed");
        expect(f.commitSeed).not.toHaveBeenCalled();
        expect(f.daemon.state()).not.toBe("ready");
        expect(
          f.logEvents.some(
            (entry) => entry.event === "deferred_upgrade.completed",
          ),
        ).toBe(false);
        expect(
          readEvents(f.eventsFile).filter(
            (entry) => entry.event === "lease_collision",
          ),
        ).toEqual([]);
      }

      await f.coordinator.stop();
      await f.daemon.stop("quit");
    }, 20_000);

    it("rejects mismatched-PID and stale-token pidless status frames from a still-running old daemon when spawning a replacement (R1-P1-1, R2-P1-1)", async () => {
      for (const omitStatusPid of [false, true]) {
        const f = createFixture({
          oldDaemon: {
            appVersion: "0.16.1",
            shutdownHoldMs: 0,
            ignoreShutdown: true,
            omitStatusPid,
          },
          newDaemon: { appVersion: "0.16.3", shutdownHoldMs: 0 },
        });

        const oldProc = spawn(f.oldBin, [], {
          cwd: f.root,
          env: { ...process.env, TEST_DESKTOP_SOCKET: f.sockPath },
          stdio: "ignore",
          detached: true,
        });
        cleanups.push(() => killQuietly(oldProc.pid));
        await until(
          () => existsSync(f.sockPath) && existsSync(f.tokenPath),
          5_000,
          "old daemon listening on shared socket",
        );

        const child = spawnDaemon(f.newBin, path.join(f.root, "collision.log"))(
          path.join(f.root, "config.json"),
          { HOME: f.root, PATH: process.env.PATH ?? "/usr/bin:/bin" },
          {
            desktopSocket: f.sockPath,
            desktopTokenPath: f.tokenPath,
            ...(omitStatusPid ? { requireFreshBridgePeer: true } : {}),
          },
        );
        const receivedLines: string[] = [];
        child.onLine((line) => receivedLines.push(line));
        const exitResult = await new Promise<{
          code: number | null;
          reason?: string;
        }>((resolve) => {
          child.onExit((code, reason) => resolve({ code, reason }));
        });
        expect(exitResult.code).toBe(1);
        expect(exitResult.reason).toContain(
          "Local Computer Daemon is already running",
        );
        expect(receivedLines).toEqual([]);
      }
    }, 20_000);

    it("honors the full stopGraceMs window without premature SIGTERM for a 1300ms graceful exit inside a 2000ms grace window (R1-P2-5)", async () => {
      const f = createFixture({
        oldDaemon: { appVersion: "0.16.1", shutdownHoldMs: 1_300 },
        newDaemon: { appVersion: "0.16.3", shutdownHoldMs: 0 },
        stopGraceMs: 2_000,
        killFallbackMs: 1_000,
      });

      const oldProc = spawn(f.oldBin, [], {
        cwd: f.root,
        env: { ...process.env, TEST_DESKTOP_SOCKET: f.sockPath },
        stdio: "ignore",
        detached: true,
      });
      cleanups.push(() => killQuietly(oldProc.pid));
      await until(
        () => existsSync(f.sockPath) && existsSync(f.tokenPath),
        5_000,
        "slow-graceful old daemon listening",
      );

      await f.daemon.start(f.ctx);
      await until(
        () => f.daemon.pendingBinaryRotation(),
        5_000,
        "pending binary rotation",
      );
      await f.coordinator.start(f.ctx);

      const switchOk = await f.coordinator.forceSwitchNow();
      expect(switchOk).toBe(true);
      expect(f.daemon.state()).toBe("ready");
      expect(f.daemon.attachedAppVersion()).toBe("0.16.3");

      const daemonEvents = readEvents(f.eventsFile);
      expect(
        daemonEvents.filter((entry) => entry.event === "sigterm_received"),
      ).toEqual([]);
      expect(
        daemonEvents.filter((entry) => entry.event === "lease_collision"),
      ).toEqual([]);
      expect(
        daemonEvents.some(
          (entry) =>
            entry.event === "lease_released_and_exit" &&
            entry.version === "0.16.1",
        ),
      ).toBe(true);
      expect(
        f.logEvents.some((entry) => entry.event === "computer_daemon.kill"),
      ).toBe(false);

      await f.coordinator.stop();
      await f.daemon.stop("quit");
    }, 20_000);
  },
);
