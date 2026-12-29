import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { CredentialStore } from "./computer-credential.js";
import { ComputerDaemonModule } from "./computer-daemon.js";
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
});
