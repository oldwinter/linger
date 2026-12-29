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
import os from "node:os";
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

const TOKEN = "sr1.test-rotation-readiness-0123456789abcdef";

describe("ComputerDaemonModule binary rotation readiness guards", () => {
  const cleanups: (() => void)[] = [];

  afterEach(() => {
    for (const fn of cleanups.splice(0)) fn();
  });

  function makeFixture() {
    const root = mkdtempSync(path.join(os.tmpdir(), "lx-rot-ready-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const config = new ConfigStore(path.join(root, "config.json"), {
      computerId: "comp-rot-ready-1",
      tenantId: "tenant-1",
    });
    const credentials = new CredentialStore(path.join(root, "cred.json"));
    credentials.write({
      computerId: "comp-rot-ready-1",
      gatewayUrl: "wss://linger.example/v1/runner-gateway",
      token: TOKEN,
    });
    const makeCtx = (
      daemon: ComputerDaemonModule,
      logEvents: Array<{ event: string }>,
    ): ModuleContext => ({
      config,
      bus: new EventBus(),
      log: {
        info: vi.fn((event: string) => logEvents.push({ event })),
        warn: vi.fn((event: string) => logEvents.push({ event })),
        error: vi.fn((event: string) => logEvents.push({ event })),
      },
      get: <T extends Module>() => daemon as unknown as T,
    });
    return { root, credentials, makeCtx };
  }

  it("rejects synchronous child exit 1 during binary rotation and never logs deferred_upgrade.completed (R1-P2-4)", async () => {
    const { root, credentials, makeCtx } = makeFixture();
    let spawnCall = 0;
    const logEvents: Array<{ event: string }> = [];
    const daemon = new ComputerDaemonModule({
      directory: path.join(root, "sync-daemon"),
      credentials,
      env: { HOME: root },
      spawn: () => {
        spawnCall += 1;
        const exits: Array<(code: number | null, reason?: string) => void> = [];
        const processExits: Array<(code: number | null) => void> = [];
        const isSecond = spawnCall > 1;
        return {
          pid: 70000 + spawnCall,
          mode: "socket",
          onExit: (listener) => {
            if (isSecond) {
              listener(1, "Local Computer Daemon is already running");
              return;
            }
            exits.push(listener);
          },
          onProcessExit: (listener) => {
            if (isSecond) {
              listener(1);
              return;
            }
            processExits.push(listener);
          },
          onLine: () => {},
          write: () => {},
          stop: () => {
            for (const fn of exits.splice(0)) fn(0);
            for (const fn of processExits.splice(0)) fn(0);
          },
          kill: () => {
            for (const fn of exits.splice(0)) fn(null);
            for (const fn of processExits.splice(0)) fn(null);
          },
        };
      },
    });
    const ctx = makeCtx(daemon, logEvents);
    await daemon.start(ctx);
    const commitSeed = vi.fn(async () => {});
    const coordinator = new DeferredBackgroundUpgradeCoordinator({
      idleDebounceMs: 25,
      rotateDaemonBinary: async () => {
        await daemon.rotateToExpectedBinaryNow();
      },
      commitDeferredSeed: commitSeed,
    });
    await coordinator.start(ctx);
    coordinator.registerPending({
      component: "daemon",
      runningVersion: "0.16.1",
      targetVersion: "0.16.3",
    });
    coordinator.registerPending({
      component: "seed",
      runningVersion: "0.16.1",
      targetVersion: "0.16.3",
    });

    const switchOk = await coordinator.forceSwitchNow();
    expect(switchOk).toBe(false);
    expect(spawnCall).toBe(2);
    expect(coordinator.state().phase).toBe("failed");
    expect(coordinator.state().error).toContain(
      "Local Computer Daemon is already running",
    );
    expect(commitSeed).not.toHaveBeenCalled();
    expect(
      logEvents.some((entry) => entry.event === "deferred_upgrade.completed"),
    ).toBe(false);

    // Direct rotateToExpectedBinaryNow() call must also reject on synchronous exit 1.
    await expect(daemon.rotateToExpectedBinaryNow()).rejects.toThrow(
      /Local Computer Daemon is already running/,
    );

    await coordinator.stop();
    await daemon.stop("quit");
  });

  it("retains zero duplicate exit listeners on rotated children after readiness or timeout (R1-Nit-1)", async () => {
    const { root, credentials, makeCtx } = makeFixture();
    let spawnCall = 0;
    const onExitRegistrations: number[] = [];

    const daemon = new ComputerDaemonModule({
      directory: path.join(root, "nit-daemon"),
      credentials,
      env: { HOME: root },
      rotationReadyTimeoutMs: 60,
      spawn: () => {
        spawnCall += 1;
        const idx = spawnCall - 1;
        const childPid = 71000 + spawnCall;
        const emitReady = spawnCall <= 2;
        const exits: Array<(code: number | null, reason?: string) => void> = [];
        const processExits: Array<(code: number | null) => void> = [];
        onExitRegistrations[idx] = 0;
        return {
          pid: childPid,
          mode: "socket",
          onExit: (listener) => {
            onExitRegistrations[idx] = (onExitRegistrations[idx] ?? 0) + 1;
            exits.push(listener);
          },
          onProcessExit: (listener) => {
            processExits.push(listener);
          },
          onLine: (listener) => {
            if (emitReady) {
              setTimeout(() => {
                listener(
                  JSON.stringify({
                    type: "status",
                    gateway_state: "connected",
                    active_operations: 0,
                    pid: childPid,
                  }),
                );
              }, 10);
            }
          },
          write: () => {},
          stop: () => {
            for (const fn of exits.splice(0)) fn(0);
            for (const fn of processExits.splice(0)) fn(0);
          },
          kill: () => {
            for (const fn of exits.splice(0)) fn(null);
            for (const fn of processExits.splice(0)) fn(null);
          },
        };
      },
    });

    await daemon.start(makeCtx(daemon, []));

    // Rotation 1 becomes ready: child #2 must have only #wireChildExit's single onExit listener.
    await daemon.rotateToExpectedBinaryNow();
    expect(onExitRegistrations[1]).toBe(1);

    // Rotation 2 times out waiting for ready: child #3 must also have only 1 onExit listener.
    await expect(daemon.rotateToExpectedBinaryNow()).rejects.toThrow(
      /Timed out waiting for rotated Local Computer Daemon to become ready/i,
    );
    expect(onExitRegistrations[2]).toBe(1);

    await daemon.stop("quit");
  });

  it.skipIf(process.platform === "win32")(
    "waits for lease release on a pidless daemon that unlinks desktop-bridge.sock early while holding lease 1300ms inside 2000ms grace (R2-P2-1)",
    async () => {
      const root = mkdtempSync(path.join("/tmp", "lx-pidless-lease-"));
      cleanups.push(() => rmSync(root, { recursive: true, force: true }));
      const daemonDir = path.join(root, "computer");
      const stateDir = path.join(daemonDir, "state");
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      const sockPath = path.join(stateDir, "desktop-bridge.sock");
      const tokenPath = path.join(stateDir, "desktop-bridge.token");
      const eventsFile = path.join(stateDir, "events.jsonl");

      const makeScript = (opts: {
        readonly appVersion: string;
        readonly omitPid: boolean;
        readonly leaseHoldMs: number;
      }) => `#!${process.execPath}
import { execFileSync } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
const args = process.argv.slice(2);
const sock = process.env.TEST_DESKTOP_SOCKET || args[args.indexOf("--desktop-socket") + 1];
const state = path.dirname(sock);
const tok = path.join(state, "desktop-bridge.token");
const lease = path.join(state, "test-instance.lease");
const ownerDir = path.join(state, "daemon.lock");
const events = ${JSON.stringify(eventsFile)};
const log = (ev) => writeFileSync(events, JSON.stringify({ ...ev, pid: process.pid, at: Date.now() }) + "\\n", { flag: "a" });
const readSelfStartTime = () => {
  if (process.platform === "linux") {
    try {
      const raw = readFileSync("/proc/self/stat", "utf8");
      const fields = raw.slice(raw.lastIndexOf(")") + 1).trim().split(/\\s+/);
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
mkdirSync(state, { recursive: true, mode: 0o700 });
try {
  const fd = openSync(lease, "wx", 0o600);
  writeFileSync(fd, String(process.pid));
  closeSync(fd);
} catch {
  log({ event: "lease_collision", version: ${JSON.stringify(opts.appVersion)} });
  process.stderr.write("Local Computer Daemon is already running\\n");
  process.exit(1);
}
mkdirSync(ownerDir, { recursive: true, mode: 0o700 });
writeFileSync(path.join(ownerDir, "owner.json"), JSON.stringify({
  pid: process.pid, processGroupId: process.pid, startTime: readSelfStartTime(), nonce: randomBytes(8).toString("hex")
}), { mode: 0o600 });
const expectedToken = randomBytes(32).toString("hex");
const server = createServer((socket) => {
  let authed = false;
  createInterface({ input: socket }).on("line", (line) => {
    const msg = JSON.parse(line);
    if (!authed) {
      const p = typeof msg.auth_token === "string" ? msg.auth_token : "";
      if (msg.type !== "hello" || p.length !== expectedToken.length || !timingSafeEqual(Buffer.from(p), Buffer.from(expectedToken))) {
        socket.destroy(); return;
      }
      authed = true;
      const status = { type: "status", gateway_state: "connected", active_operations: 0, app_version: ${JSON.stringify(opts.appVersion)}, computer_id: "comp-pidless-1", bridge_protocol_version: 1 };
      if (!${JSON.stringify(opts.omitPid)}) status.pid = process.pid;
      socket.write(JSON.stringify(status) + "\\n");
      return;
    }
    if (msg.type === "shutdown") {
      try { socket.end(); } catch {}
      server.close(() => {
        try { unlinkSync(tok); } catch {}
        try { unlinkSync(sock); } catch {}
        log({ event: "socket_removed", version: ${JSON.stringify(opts.appVersion)} });
        setTimeout(() => {
          try { rmSync(ownerDir, { recursive: true, force: true }); } catch {}
          try { unlinkSync(lease); } catch {}
          log({ event: "lease_released", version: ${JSON.stringify(opts.appVersion)} });
          process.exit(0);
        }, ${String(opts.leaseHoldMs)});
      });
    }
  });
});
server.listen(sock, () => {
  chmodSync(sock, 0o600);
  writeFileSync(tok, expectedToken + "\\n", { mode: 0o600 });
  chmodSync(tok, 0o600);
});
`;

      const oldBin = path.join(root, "old-pidless.mjs");
      const newBin = path.join(root, "new-daemon.mjs");
      writeFileSync(
        oldBin,
        makeScript({ appVersion: "0.16.1", omitPid: true, leaseHoldMs: 1_300 }),
      );
      chmodSync(oldBin, 0o755);
      writeFileSync(
        newBin,
        makeScript({ appVersion: "0.16.3", omitPid: false, leaseHoldMs: 0 }),
      );
      chmodSync(newBin, 0o755);

      const oldProc = spawn(oldBin, [], {
        cwd: root,
        env: { ...process.env, TEST_DESKTOP_SOCKET: sockPath },
        stdio: "ignore",
        detached: true,
      });
      cleanups.push(() => {
        try {
          if (oldProc.pid) process.kill(oldProc.pid, "SIGKILL");
        } catch {
          // Already exited.
        }
      });

      const waitUntil = async (fn: () => boolean, ms = 5_000) => {
        const deadline = Date.now() + ms;
        while (!fn()) {
          if (Date.now() > deadline) throw new Error("timed out waiting");
          await new Promise((r) => setTimeout(r, 20));
        }
      };
      await waitUntil(() => existsSync(sockPath) && existsSync(tokenPath));

      const config = new ConfigStore(path.join(root, "config.json"), {
        computerId: "comp-pidless-1",
        tenantId: "tenant-1",
      });
      const credentials = new CredentialStore(path.join(root, "cred.json"));
      credentials.write({
        computerId: "comp-pidless-1",
        gatewayUrl: "wss://linger.example/v1/runner-gateway",
        token: TOKEN,
      });
      const logEvents: Array<{ event: string }> = [];
      const daemon = new ComputerDaemonModule({
        directory: daemonDir,
        credentials,
        env: { HOME: root, PATH: process.env.PATH ?? "/usr/bin:/bin" },
        detachedSocket: true,
        desktopSocketPath: sockPath,
        expectedDaemonExecutable: newBin,
        expectedAppVersion: "0.16.3",
        deferBinaryRotationToCoordinator: true,
        stopGraceMs: 2_000,
        killFallbackMs: 500,
        attachSocket: attachDesktopBridgeSocket,
        spawn: spawnDaemon(newBin, path.join(root, "daemon.log")),
      });
      const coordinator = new DeferredBackgroundUpgradeCoordinator({
        idleDebounceMs: 25,
        drainSettleMs: 10,
        rotateDaemonBinary: async () => {
          await daemon.rotateToExpectedBinaryNow();
        },
        commitDeferredSeed: vi.fn(async () => {}),
      });
      const ctx: ModuleContext = {
        config,
        bus: new EventBus(),
        log: {
          info: vi.fn((event: string) => logEvents.push({ event })),
          warn: vi.fn((event: string) => logEvents.push({ event })),
          error: vi.fn((event: string) => logEvents.push({ event })),
        },
        get: <T extends Module>() => daemon as unknown as T,
      };

      await daemon.start(ctx);
      await waitUntil(() => daemon.pendingBinaryRotation());
      await coordinator.start(ctx);

      const switchOk = await coordinator.forceSwitchNow();
      expect(switchOk).toBe(true);
      expect(daemon.state()).toBe("ready");
      expect(daemon.attachedAppVersion()).toBe("0.16.3");

      const events = readFileSync(eventsFile, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { event: string; version?: string });
      expect(events.filter((e) => e.event === "lease_collision")).toEqual([]);
      expect(
        events.some(
          (e) => e.event === "lease_released" && e.version === "0.16.1",
        ),
      ).toBe(true);
      expect(
        logEvents.some((e) => e.event === "deferred_upgrade.completed"),
      ).toBe(true);

      await coordinator.stop();
      await daemon.stop("quit");
    },
    20_000,
  );

  it.skipIf(process.platform === "win32")(
    "fails closed and stays blocked on retry when a pidless daemon holds its lease past stopGraceMs (R2-P2-1, R2-P1-1)",
    async () => {
      const root = mkdtempSync(path.join("/tmp", "lx-pidless-lease-to-"));
      cleanups.push(() => rmSync(root, { recursive: true, force: true }));
      const daemonDir = path.join(root, "computer");
      const stateDir = path.join(daemonDir, "state");
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      const sockPath = path.join(stateDir, "desktop-bridge.sock");
      const tokenPath = path.join(stateDir, "desktop-bridge.token");
      const eventsFile = path.join(stateDir, "events.jsonl");

      const oldScript = `#!${process.execPath}
import { execFileSync } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
const args = process.argv.slice(2);
const sock = process.env.TEST_DESKTOP_SOCKET || args[args.indexOf("--desktop-socket") + 1];
const state = path.dirname(sock);
const tok = path.join(state, "desktop-bridge.token");
const lease = path.join(state, "test-instance.lease");
const ownerDir = path.join(state, "daemon.lock");
const readSelfStartTime = () => {
  if (process.platform === "linux") {
    try {
      const raw = readFileSync("/proc/self/stat", "utf8");
      const fields = raw.slice(raw.lastIndexOf(")") + 1).trim().split(/\\s+/);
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
mkdirSync(state, { recursive: true, mode: 0o700 });
const fd = openSync(lease, "wx", 0o600);
writeFileSync(fd, String(process.pid));
closeSync(fd);
mkdirSync(ownerDir, { recursive: true, mode: 0o700 });
writeFileSync(path.join(ownerDir, "owner.json"), JSON.stringify({
  pid: process.pid, processGroupId: process.pid, startTime: readSelfStartTime(), nonce: randomBytes(8).toString("hex")
}), { mode: 0o600 });
const expectedToken = randomBytes(32).toString("hex");
const server = createServer((socket) => {
  let authed = false;
  createInterface({ input: socket }).on("line", (line) => {
    const msg = JSON.parse(line);
    if (!authed) {
      const p = typeof msg.auth_token === "string" ? msg.auth_token : "";
      if (msg.type !== "hello" || p.length !== expectedToken.length || !timingSafeEqual(Buffer.from(p), Buffer.from(expectedToken))) {
        socket.destroy(); return;
      }
      authed = true;
      socket.write(JSON.stringify({ type: "status", gateway_state: "connected", active_operations: 0, app_version: "0.16.1", computer_id: "comp-pidless-2", bridge_protocol_version: 1 }) + "\\n");
      return;
    }
    if (msg.type === "shutdown") {
      try { socket.end(); } catch {}
      server.close(() => {
        try { unlinkSync(tok); } catch {}
        try { unlinkSync(sock); } catch {}
        // Hold lease indefinitely past stopGraceMs.
        setInterval(() => {}, 1000);
      });
    }
  });
});
server.listen(sock, () => {
  chmodSync(sock, 0o600);
  writeFileSync(tok, expectedToken + "\\n", { mode: 0o600 });
  chmodSync(tok, 0o600);
});
`;
      const newScript = `#!${process.execPath}
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(eventsFile)}, JSON.stringify({ event: "lease_collision" }) + "\\n", { flag: "a" });
process.stderr.write("Local Computer Daemon is already running\\n");
process.exit(1);
`;
      const oldBin = path.join(root, "old-hold.mjs");
      const newBin = path.join(root, "new-collide.mjs");
      writeFileSync(oldBin, oldScript);
      chmodSync(oldBin, 0o755);
      writeFileSync(newBin, newScript);
      chmodSync(newBin, 0o755);

      const oldProc = spawn(oldBin, [], {
        cwd: root,
        env: { ...process.env, TEST_DESKTOP_SOCKET: sockPath },
        stdio: "ignore",
        detached: true,
      });
      cleanups.push(() => {
        try {
          if (oldProc.pid) process.kill(oldProc.pid, "SIGKILL");
        } catch {
          // Already exited.
        }
      });

      const waitUntil = async (fn: () => boolean, ms = 5_000) => {
        const deadline = Date.now() + ms;
        while (!fn()) {
          if (Date.now() > deadline) throw new Error("timed out waiting");
          await new Promise((r) => setTimeout(r, 20));
        }
      };
      await waitUntil(() => existsSync(sockPath) && existsSync(tokenPath));

      const config = new ConfigStore(path.join(root, "config.json"), {
        computerId: "comp-pidless-2",
        tenantId: "tenant-1",
      });
      const credentials = new CredentialStore(path.join(root, "cred.json"));
      credentials.write({
        computerId: "comp-pidless-2",
        gatewayUrl: "wss://linger.example/v1/runner-gateway",
        token: TOKEN,
      });
      const logEvents: Array<{ event: string }> = [];
      const commitSeed = vi.fn(async () => {});
      const daemon = new ComputerDaemonModule({
        directory: daemonDir,
        credentials,
        env: { HOME: root, PATH: process.env.PATH ?? "/usr/bin:/bin" },
        detachedSocket: true,
        desktopSocketPath: sockPath,
        expectedDaemonExecutable: newBin,
        expectedAppVersion: "0.16.3",
        deferBinaryRotationToCoordinator: true,
        stopGraceMs: 250,
        killFallbackMs: 150,
        attachSocket: attachDesktopBridgeSocket,
        spawn: spawnDaemon(newBin, path.join(root, "daemon.log")),
      });
      const coordinator = new DeferredBackgroundUpgradeCoordinator({
        idleDebounceMs: 25,
        drainSettleMs: 10,
        rotateDaemonBinary: async () => {
          await daemon.rotateToExpectedBinaryNow();
        },
        commitDeferredSeed: commitSeed,
      });
      const ctx: ModuleContext = {
        config,
        bus: new EventBus(),
        log: {
          info: vi.fn((event: string) => logEvents.push({ event })),
          warn: vi.fn((event: string) => logEvents.push({ event })),
          error: vi.fn((event: string) => logEvents.push({ event })),
        },
        get: <T extends Module>() => daemon as unknown as T,
      };

      await daemon.start(ctx);
      await waitUntil(() => daemon.pendingBinaryRotation());
      await coordinator.start(ctx);
      coordinator.registerPending({
        component: "seed",
        runningVersion: "0.16.1",
        targetVersion: "0.16.3",
      });

      // Both call 1 and retry call 2 MUST fail closed while lease stays held, with 0 spawns/collisions.
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        const ok = await coordinator.forceSwitchNow();
        expect(ok).toBe(false);
        expect(commitSeed).not.toHaveBeenCalled();
        expect(existsSync(eventsFile)).toBe(false);
        expect(
          logEvents.some((e) => e.event === "deferred_upgrade.completed"),
        ).toBe(false);
      }

      await coordinator.stop();
      await daemon.stop("quit");
    },
    15_000,
  );

  it.skipIf(process.platform === "win32")(
    "waits on real OS flock with missing owner.json and recovers immediately after flock release despite stale 1970 owner.json pointing at live child (R3-P2-1, R3-P2-2)",
    async () => {
      const root = mkdtempSync(path.join("/tmp", "lx-flock-e2e-"));
      cleanups.push(() => rmSync(root, { recursive: true, force: true }));
      const daemonDir = path.join(root, "computer");
      const stateDir = path.join(daemonDir, "state");
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      const sockPath = path.join(stateDir, "desktop-bridge.sock");
      const tokenPath = path.join(stateDir, "desktop-bridge.token");
      const lockPath = path.join(stateDir, "daemon-instance.lock");
      const eventsFile = path.join(stateDir, "events.jsonl");

      // Spawn an unrelated live process that stays alive for the entire test;
      // a stale 1970 owner.json pointing to this PID MUST NOT block recovery!
      const unrelatedLive = spawn(
        process.execPath,
        ["-e", "setInterval(() => {}, 1000)"],
        { stdio: "ignore" },
      );
      const unrelatedPid = unrelatedLive.pid!;
      cleanups.push(() => {
        try {
          unrelatedLive.kill("SIGKILL");
        } catch {
          // Already exited.
        }
      });

      const oldScript = `#!${process.execPath}
import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
const args = process.argv.slice(2);
const sock = process.env.TEST_DESKTOP_SOCKET || args[args.indexOf("--desktop-socket") + 1];
const state = path.dirname(sock);
const tok = path.join(state, "desktop-bridge.token");
const lockFile = path.join(state, "daemon-instance.lock");
const events = ${JSON.stringify(eventsFile)};
const log = (ev) => writeFileSync(events, JSON.stringify({ ...ev, pid: process.pid, at: Date.now() }) + "\\n", { flag: "a" });
mkdirSync(state, { recursive: true, mode: 0o700 });
writeFileSync(lockFile, "", { mode: 0o600 });
// Hold a real OS flock on daemon-instance.lock with NO owner.json!
const flockHolder = spawn("perl", [
  "-e",
  "use Fcntl ':flock'; open(my $fh, '+<', $ARGV[0]) or exit 2; flock($fh, LOCK_EX | LOCK_NB) or exit 1; $| = 1; print \\"LOCKED\\\\n\\"; sleep 30;",
  lockFile,
], { stdio: ["ignore", "pipe", "ignore"] });
flockHolder.stdout.once("data", () => {
  const expectedToken = randomBytes(32).toString("hex");
  const server = createServer((socket) => {
    let authed = false;
    createInterface({ input: socket }).on("line", (line) => {
      const msg = JSON.parse(line);
      if (!authed) {
        const p = typeof msg.auth_token === "string" ? msg.auth_token : "";
        if (msg.type !== "hello" || p.length !== expectedToken.length || !timingSafeEqual(Buffer.from(p), Buffer.from(expectedToken))) {
          socket.destroy(); return;
        }
        authed = true;
        socket.write(JSON.stringify({ type: "status", gateway_state: "connected", active_operations: 0, app_version: "0.16.1", computer_id: "comp-flock-1", bridge_protocol_version: 1 }) + "\\n");
        return;
      }
      if (msg.type === "shutdown") {
        try { socket.end(); } catch {}
        server.close(() => {
          try { unlinkSync(tok); } catch {}
          try { unlinkSync(sock); } catch {}
          log({ event: "socket_removed" });
          setTimeout(() => {
            // Write a stale 1970 owner.json pointing to the unrelated live process right as flock unlocks!
            const ownerDir = path.join(state, "daemon.lock");
            mkdirSync(ownerDir, { recursive: true, mode: 0o700 });
            writeFileSync(path.join(ownerDir, "owner.json"), JSON.stringify({
              pid: ${String(unrelatedPid)}, processGroupId: ${String(unrelatedPid)}, startTime: "1970-01-01T00:00:00Z", nonce: "stale-1970"
            }), { mode: 0o600 });
            flockHolder.kill("SIGKILL");
            flockHolder.once("exit", () => {
              log({ event: "flock_released" });
              process.exit(0);
            });
          }, 500);
        });
      }
    });
  });
  server.listen(sock, () => {
    chmodSync(sock, 0o600);
    writeFileSync(tok, expectedToken + "\\n", { mode: 0o600 });
    chmodSync(tok, 0o600);
  });
});
`;
      const newScript = `#!${process.execPath}
import { execFileSync } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
const args = process.argv.slice(2);
const sock = process.env.TEST_DESKTOP_SOCKET || args[args.indexOf("--desktop-socket") + 1];
const state = path.dirname(sock);
const tok = path.join(state, "desktop-bridge.token");
const lockFile = path.join(state, "daemon-instance.lock");
const events = ${JSON.stringify(eventsFile)};
try {
  execFileSync("perl", ["-e", "use Fcntl ':flock'; open(my $fh, '+<', $ARGV[0]) or exit 2; exit(flock($fh, LOCK_EX | LOCK_NB) ? 0 : 1);", lockFile]);
} catch {
  writeFileSync(events, JSON.stringify({ event: "lease_collision" }) + "\\n", { flag: "a" });
  process.stderr.write("Local Computer Daemon is already running\\n");
  process.exit(1);
}
const expectedToken = randomBytes(32).toString("hex");
const server = createServer((socket) => {
  let authed = false;
  createInterface({ input: socket }).on("line", (line) => {
    const msg = JSON.parse(line);
    if (!authed) {
      const p = typeof msg.auth_token === "string" ? msg.auth_token : "";
      if (msg.type !== "hello" || p.length !== expectedToken.length || !timingSafeEqual(Buffer.from(p), Buffer.from(expectedToken))) {
        socket.destroy(); return;
      }
      authed = true;
      socket.write(JSON.stringify({ type: "status", gateway_state: "connected", active_operations: 0, pid: process.pid, app_version: "0.16.3", computer_id: "comp-flock-1", bridge_protocol_version: 1 }) + "\\n");
      return;
    }
    if (msg.type === "shutdown") {
      try { socket.end(); } catch {}
      server.close(() => process.exit(0));
    }
  });
});
server.listen(sock, () => {
  chmodSync(sock, 0o600);
  writeFileSync(tok, expectedToken + "\\n", { mode: 0o600 });
  chmodSync(tok, 0o600);
});
`;
      const oldBin = path.join(root, "old-flock.mjs");
      const newBin = path.join(root, "new-flock.mjs");
      writeFileSync(oldBin, oldScript);
      chmodSync(oldBin, 0o755);
      writeFileSync(newBin, newScript);
      chmodSync(newBin, 0o755);

      const oldProc = spawn(oldBin, [], {
        cwd: root,
        env: { ...process.env, TEST_DESKTOP_SOCKET: sockPath },
        stdio: "ignore",
        detached: true,
      });
      cleanups.push(() => {
        try {
          if (oldProc.pid) process.kill(oldProc.pid, "SIGKILL");
        } catch {
          // Already exited.
        }
      });

      const waitUntil = async (fn: () => boolean, ms = 5_000) => {
        const deadline = Date.now() + ms;
        while (!fn()) {
          if (Date.now() > deadline) throw new Error("timed out waiting");
          await new Promise((r) => setTimeout(r, 20));
        }
      };
      await waitUntil(
        () =>
          existsSync(sockPath) && existsSync(tokenPath) && existsSync(lockPath),
      );

      const config = new ConfigStore(path.join(root, "config.json"), {
        computerId: "comp-flock-1",
        tenantId: "tenant-1",
      });
      const credentials = new CredentialStore(path.join(root, "cred.json"));
      credentials.write({
        computerId: "comp-flock-1",
        gatewayUrl: "wss://linger.example/v1/runner-gateway",
        token: TOKEN,
      });
      const daemon = new ComputerDaemonModule({
        directory: daemonDir,
        credentials,
        env: { HOME: root, PATH: process.env.PATH ?? "/usr/bin:/bin" },
        detachedSocket: true,
        desktopSocketPath: sockPath,
        expectedDaemonExecutable: newBin,
        expectedAppVersion: "0.16.3",
        deferBinaryRotationToCoordinator: true,
        stopGraceMs: 2_000,
        killFallbackMs: 500,
        attachSocket: attachDesktopBridgeSocket,
        spawn: spawnDaemon(newBin, path.join(root, "daemon.log")),
      });
      const coordinator = new DeferredBackgroundUpgradeCoordinator({
        idleDebounceMs: 25,
        drainSettleMs: 10,
        rotateDaemonBinary: async () => {
          await daemon.rotateToExpectedBinaryNow();
        },
        commitDeferredSeed: vi.fn(async () => {}),
      });
      const ctx: ModuleContext = {
        config,
        bus: new EventBus(),
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        get: <T extends Module>() => daemon as unknown as T,
      };

      await daemon.start(ctx);
      await waitUntil(() => daemon.pendingBinaryRotation());
      await coordinator.start(ctx);

      const switchOk = await coordinator.forceSwitchNow();
      expect(switchOk).toBe(true);
      expect(daemon.state()).toBe("ready");
      expect(daemon.attachedAppVersion()).toBe("0.16.3");

      const events = readFileSync(eventsFile, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { event: string });
      expect(events.filter((e) => e.event === "lease_collision")).toEqual([]);
      expect(events.some((e) => e.event === "flock_released")).toBe(true);

      await coordinator.stop();
      await daemon.stop("quit");
    },
    20_000,
  );
});
