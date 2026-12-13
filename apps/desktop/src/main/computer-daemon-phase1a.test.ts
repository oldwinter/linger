import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { CredentialStore } from "./computer-credential.js";
import {
  ComputerDaemonModule,
  type DaemonChild,
  type SpawnDaemonLaunchOptions,
} from "./computer-daemon.js";
import { ConfigStore } from "./config.js";
import { EventBus, type ModuleContext } from "./modules.js";

const TOKEN = "tok_test_phase1a_secret_0123456789abcdef";

class FakeSocketChild implements DaemonChild {
  readonly mode = "socket" as const;
  readonly written: unknown[] = [];
  stopped = false;
  killed = false;
  detached = false;
  detachCalls = 0;
  readonly #onLine: ((line: string) => void)[] = [];
  readonly #onExit: ((code: number | null, reason?: string) => void)[] = [];

  constructor(
    readonly configFile: string,
    readonly env: Record<string, string>,
    readonly launchOptions?: SpawnDaemonLaunchOptions,
  ) {}

  onExit(listener: (code: number | null, reason?: string) => void): void {
    this.#onExit.push(listener);
  }

  onLine(listener: (line: string) => void): void {
    this.#onLine.push(listener);
  }

  write(line: string): void {
    this.written.push(JSON.parse(line));
  }

  stop(): void {
    this.stopped = true;
    for (const listener of [...this.#onExit]) listener(0);
  }

  kill(): void {
    this.killed = true;
    for (const listener of [...this.#onExit]) listener(null);
  }

  detach(): void {
    this.detachCalls += 1;
    this.detached = true;
    this.written.push({ type: "detach" });
  }

  status(
    gateway_state: string,
    active_operations: number,
    active_model_invokes: number,
    extra: Record<string, unknown> = {},
  ): void {
    const line = JSON.stringify({
      type: "status",
      gateway_state,
      active_operations,
      active_model_invokes,
      ...extra,
    });
    for (const listener of [...this.#onLine]) listener(line);
  }
}

describe("ComputerDaemonModule Phase 1A rotation, protocol gate, and CUA hosting", () => {
  it("waits for both running and modelInvokes before rotating binary, supports coordinator-deferred rotation, enforces minBridgeProtocolVersion, and writes cua_daemon_hosted", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "daemon-phase1a-"));
    try {
      const makeCtx = () => {
        const config = new ConfigStore(
          path.join(directory, `config-${Math.random()}.json`),
        );
        config.update({
          computerId: "computer-1",
          tenantId: "tenant-1",
          displayName: "Studio Mac",
          workspaceGrants: [],
        });
        const credentials = new CredentialStore(
          path.join(directory, `cred-${Math.random()}.json`),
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
        return { ctx, credentials };
      };

      // Case 1: Binary rotation must wait on active modelInvokes even when running === 0.
      {
        const { ctx, credentials } = makeCtx();
        const attached = new FakeSocketChild("attached-model-busy", {});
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
          platform: "darwin",
          expectedAppVersion: "0.4.0",
          attachSocket: async () => {
            setImmediate(() =>
              attached.status("connected", 0, 2, {
                pid: 6001,
                computer_id: "computer-1",
                app_version: "0.3.9",
                bridge_protocol_version: 1,
                executable_path:
                  "/Users/me/.linger/store/runtime/daemon/old/linger-computer-daemon",
              }),
            );
            return attached;
          },
        });
        await daemon.start(ctx);
        await vi.waitFor(() => expect(daemon.modelInvokes()).toBe(2));
        expect(daemon.pendingBinaryRotation()).toBe(true);
        expect(spawned).toHaveLength(0);
        expect(attached.stopped).toBe(false);

        // Clearing modelInvokes lets the binary rotation proceed.
        attached.status("connected", 0, 0, {
          computer_id: "computer-1",
          app_version: "0.3.9",
          bridge_protocol_version: 1,
        });
        await vi.waitFor(() => expect(spawned).toHaveLength(1));
        expect(attached.stopped).toBe(true);
        await daemon.stop("quit");
      }

      // Case 2: Coordinator-deferred rotation emits computer.binary_rotation_pending
      // and waits for explicit rotateToExpectedBinaryNow() even when idle.
      {
        const { ctx, credentials } = makeCtx();
        const attached = new FakeSocketChild("attached-coord", {});
        const spawned: FakeSocketChild[] = [];
        const pendingEvents: number[] = [];
        ctx.bus.on("computer.binary_rotation_pending", () =>
          pendingEvents.push(Date.now()),
        );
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
          platform: "darwin",
          expectedAppVersion: "0.5.0",
          deferBinaryRotationToCoordinator: true,
          cuaDaemonHosted: true,
          attachSocket: async () => {
            setImmediate(() =>
              attached.status("connected", 0, 0, {
                pid: 6002,
                computer_id: "computer-1",
                app_version: "0.4.9",
                bridge_protocol_version: 1,
                executable_path:
                  "/Users/me/.linger/store/runtime/daemon/old/linger-computer-daemon",
              }),
            );
            return attached;
          },
        });
        await daemon.start(ctx);
        await vi.waitFor(() => expect(pendingEvents).toHaveLength(1));
        expect(daemon.attachedAppVersion()).toBe("0.4.9");
        expect(daemon.attachedBridgeProtocolVersion()).toBe(1);
        expect(daemon.pendingBinaryRotation()).toBe(true);
        expect(spawned).toHaveLength(0);
        expect(daemon.currentExecutablePath()).toBe(
          "/Users/me/.linger/store/runtime/daemon/old/linger-computer-daemon",
        );

        // Explicit rotation replaces the daemon and writes desktop.cua_daemon_hosted: true.
        await daemon.rotateToExpectedBinaryNow();
        await vi.waitFor(() => expect(spawned).toHaveLength(1));
        expect(attached.stopped).toBe(true);
        const writtenConfig = JSON.parse(
          readFileSync(spawned[0]!.configFile, "utf8"),
        ) as { desktop?: { cua_daemon_hosted?: boolean } };
        expect(writtenConfig.desktop?.cua_daemon_hosted).toBe(true);
        await daemon.stop("quit");
      }

      // Case 3: Incompatible bridge protocol version fails closed on attach and falls back to spawn.
      {
        const { ctx, credentials } = makeCtx();
        const oldProtocol = new FakeSocketChild("attached-old-proto", {});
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
          platform: "darwin",
          minBridgeProtocolVersion: 2,
          attachSocket: async () => {
            setImmediate(() =>
              oldProtocol.status("connected", 0, 0, {
                pid: 6003,
                computer_id: "computer-1",
                app_version: "0.4.0",
                bridge_protocol_version: 1,
              }),
            );
            return oldProtocol;
          },
        });
        await daemon.start(ctx);
        await vi.waitFor(() => expect(spawned).toHaveLength(1));
        expect(oldProtocol.detachCalls).toBe(1);
        expect(oldProtocol.killed).toBe(false);
        await daemon.stop("quit");
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
