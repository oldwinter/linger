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
import * as daemonLeaseProbe from "./daemon-lease-probe.js";
import { DeferredBackgroundUpgradeCoordinator } from "./deferred-background-upgrade.js";
import { EventBus, type Module, type ModuleContext } from "./modules.js";

vi.mock("./daemon-lease-probe.js", { spy: true });

const TOKEN = "sr1.test-rotation-lease-probe-0123456789ab";

function buildPidlessLockingDaemonScript(options: {
  readonly appVersion: string;
  readonly leaseHoldMsAfterSocketRemove: number;
}): string {
  return `#!${process.execPath}
import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  closeSync,
  mkdirSync,
  openSync,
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
const instanceLockPath = path.join(stateDir, "daemon-instance.lock");
const eventsFile = path.join(stateDir, "daemon-events.jsonl");

const logEvent = (event) => {
  try {
    writeFileSync(eventsFile, JSON.stringify({ ...event, pid: process.pid }) + "\\n", { flag: "a" });
  } catch {}
};

mkdirSync(stateDir, { recursive: true, mode: 0o700 });
try {
  const fd = openSync(leaseLockPath, "wx", 0o600);
  writeFileSync(fd, String(process.pid));
  closeSync(fd);
} catch {
  logEvent({ event: "lease_collision", version: ${JSON.stringify(options.appVersion)} });
  process.stderr.write("Local Computer Daemon is already running\\n");
  process.exit(1);
}
writeFileSync(instanceLockPath, "", { mode: 0o600 });

const expectedToken = randomBytes(32).toString("hex");
let activeClient = null;
const server = createServer((socket) => {
  let authed = false;
  const rl = createInterface({ input: socket });
  rl.on("line", (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { socket.destroy(); return; }
    if (!authed) {
      const provided = typeof msg.auth_token === "string" ? msg.auth_token : "";
      const valid =
        msg.type === "hello" &&
        provided.length === expectedToken.length &&
        timingSafeEqual(Buffer.from(provided, "utf8"), Buffer.from(expectedToken, "utf8"));
      if (!valid) { socket.destroy(); return; }
      authed = true;
      activeClient = socket;
      socket.write(JSON.stringify({
        type: "status",
        state: "connected",
        computer_id: "comp-r4-probe",
        app_version: ${JSON.stringify(options.appVersion)},
        active_operations: 0,
      }) + "\\n");
      return;
    }
    if (msg.type === "shutdown") {
      try { activeClient?.end(); } catch {}
      server.close();
      try { unlinkSync(sockPath); } catch {}
      try { unlinkSync(tokenPath); } catch {}
      setTimeout(() => {
        try { unlinkSync(leaseLockPath); } catch {}
        try { unlinkSync(instanceLockPath); } catch {}
        process.exit(0);
      }, ${String(options.leaseHoldMsAfterSocketRemove)});
    }
  });
});

try { unlinkSync(sockPath); } catch {}
writeFileSync(tokenPath, expectedToken, { mode: 0o600 });
chmodSync(tokenPath, 0o600);
server.listen(sockPath, () => {
  chmodSync(sockPath, 0o600);
  logEvent({ event: "started", version: ${JSON.stringify(options.appVersion)} });
});
process.on("SIGTERM", () => {
  try { unlinkSync(leaseLockPath); } catch {}
  try { unlinkSync(instanceLockPath); } catch {}
  process.exit(0);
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
      throw new Error(`Timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe.skipIf(process.platform === "win32")(
  "ComputerDaemonModule binary rotation unknown lease-probe fail-closed (R4-P2-1)",
  () => {
    const cleanups: (() => void)[] = [];

    afterEach(() => {
      vi.restoreAllMocks();
      for (const fn of cleanups.splice(0)) fn();
    });

    function makeScenario(options: {
      readonly leaseHoldMsAfterSocketRemove: number;
      readonly stopGraceMs: number;
    }) {
      const root = mkdtempSync(path.join("/tmp", "lx-r4-probe-"));
      const daemonDir = path.join(root, "computer");
      const stateDir = path.join(daemonDir, "state");
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      const oldBin = path.join(root, "daemon-old.mjs");
      const newBin = path.join(root, "daemon-new.mjs");
      writeFileSync(
        oldBin,
        buildPidlessLockingDaemonScript({
          appVersion: "0.16.1",
          leaseHoldMsAfterSocketRemove: options.leaseHoldMsAfterSocketRemove,
        }),
      );
      chmodSync(oldBin, 0o755);
      writeFileSync(
        newBin,
        buildPidlessLockingDaemonScript({
          appVersion: "0.16.3",
          leaseHoldMsAfterSocketRemove: 0,
        }),
      );
      chmodSync(newBin, 0o755);

      const sockPath = path.join(stateDir, "desktop-bridge.sock");
      const oldChild = spawn(oldBin, [], {
        env: { ...process.env, TEST_DESKTOP_SOCKET: sockPath },
        stdio: "ignore",
      });
      cleanups.push(() => {
        try {
          oldChild.kill("SIGKILL");
        } catch {
          // Already exited.
        }
        rmSync(root, { recursive: true, force: true });
      });

      const config = new ConfigStore(path.join(root, "config.json"), {
        computerId: "comp-r4-probe",
        tenantId: "tenant-1",
        displayName: "Probe Rotation Machine",
      });
      const credentials = new CredentialStore(path.join(root, "cred.json"));
      credentials.write({
        computerId: "comp-r4-probe",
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
        stopGraceMs: options.stopGraceMs,
        killFallbackMs: 300,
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
        bus: new EventBus(),
        log: {
          info: vi.fn((event: string) => logEvents.push({ event })),
          warn: vi.fn((event: string) => logEvents.push({ event })),
          error: vi.fn((event: string) => logEvents.push({ event })),
        },
        get: <T extends Module>(name: string) => modules.get(name) as T,
      };
      return {
        stateDir,
        sockPath,
        tokenPath: path.join(stateDir, "desktop-bridge.token"),
        eventsFile: path.join(stateDir, "daemon-events.jsonl"),
        daemon,
        coordinator,
        commitSeed,
        ctx,
        logEvents,
      };
    }

    it("keeps polling on transient unknown probe until lease releases and completes with zero collisions", async () => {
      const {
        stateDir,
        sockPath,
        tokenPath,
        eventsFile,
        daemon,
        coordinator,
        commitSeed,
        ctx,
        logEvents,
      } = makeScenario({
        leaseHoldMsAfterSocketRemove: 350,
        stopGraceMs: 2_500,
      });
      await until(
        () => existsSync(sockPath) && existsSync(tokenPath),
        4_000,
        "old socket and token",
      );

      const lockPath = path.join(stateDir, "daemon-instance.lock");
      let probeCalls = 0;
      vi.spyOn(
        daemonLeaseProbe,
        "probeDaemonInstanceLeaseState",
      ).mockImplementation(() => {
        probeCalls += 1;
        if (probeCalls === 1) return "unknown";
        if (probeCalls === 2) return "held";
        return existsSync(lockPath) ? "held" : "free";
      });

      await daemon.start(ctx);
      cleanups.push(() => {
        void daemon.stop();
      });
      await until(
        () => daemon.pendingBinaryRotation(),
        4_000,
        "pending binary rotation on attached old daemon",
      );

      await coordinator.start(ctx);
      coordinator.registerPending({
        component: "seed",
        runningVersion: "0.16.1",
        targetVersion: "0.16.3",
      });

      const switched = await coordinator.forceSwitchNow();
      expect(switched).toBe(true);
      expect(probeCalls).toBeGreaterThanOrEqual(3);
      expect(commitSeed).toHaveBeenCalledTimes(1);
      expect(
        logEvents.some((e) => e.event === "deferred_upgrade.completed"),
      ).toBe(true);

      const daemonEvents = readFileSync(eventsFile, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { event: string; version?: string });
      expect(
        daemonEvents.filter((e) => e.event === "lease_collision"),
      ).toHaveLength(0);
      expect(
        daemonEvents.filter(
          (e) => e.event === "started" && e.version === "0.16.3",
        ),
      ).toHaveLength(1);
      await daemon.stop();
    }, 10_000);

    it("fails closed and arms barrier when lease probe stays unknown past stopGraceMs", async () => {
      const {
        sockPath,
        tokenPath,
        eventsFile,
        daemon,
        coordinator,
        commitSeed,
        ctx,
        logEvents,
      } = makeScenario({
        leaseHoldMsAfterSocketRemove: 2_000,
        stopGraceMs: 250,
      });
      await until(
        () => existsSync(sockPath) && existsSync(tokenPath),
        4_000,
        "old socket and token",
      );

      vi.spyOn(
        daemonLeaseProbe,
        "probeDaemonInstanceLeaseState",
      ).mockReturnValue("unknown");

      await daemon.start(ctx);
      cleanups.push(() => {
        void daemon.stop();
      });
      await until(
        () => daemon.pendingBinaryRotation(),
        4_000,
        "pending binary rotation on attached old daemon",
      );

      await coordinator.start(ctx);
      coordinator.registerPending({
        component: "seed",
        runningVersion: "0.16.1",
        targetVersion: "0.16.3",
      });

      // Both call 1 and retry call 2 MUST fail closed while lease probe remains "unknown".
      expect(await coordinator.forceSwitchNow()).toBe(false);
      expect(await coordinator.forceSwitchNow()).toBe(false);
      expect(commitSeed).not.toHaveBeenCalled();
      expect(
        logEvents.some((e) => e.event === "deferred_upgrade.completed"),
      ).toBe(false);

      const daemonEvents = readFileSync(eventsFile, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { event: string; version?: string });
      expect(
        daemonEvents.filter((e) => e.event === "lease_collision"),
      ).toHaveLength(0);
      expect(
        daemonEvents.filter(
          (e) => e.event === "started" && e.version === "0.16.3",
        ),
      ).toHaveLength(0);
      await daemon.stop();
    }, 10_000);
  },
);
