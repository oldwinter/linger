import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { CredentialStore } from "./computer-credential.js";
import {
  canonicalPathForComparison,
  ComputerDaemonModule,
  DESKTOP_BRIDGE_TOKEN_NAME,
  DESKTOP_BRIDGE_WINDOWS_PIPE_PREFIX,
  desktopBridgeSocketPath,
  desktopBridgeTokenPath,
  isWindowsNamedPipePath,
  spawnDaemon,
  validatePrivateSocketPath,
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

  emitRawLine(line: string): void {
    for (const listener of [...this.#onLine]) listener(line);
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

      // Case 4 (P1-2): rotateToExpectedBinaryNow() called during slow loginShell env resolution
      // must await envReady before terminating the attached daemon so the new daemon spawns.
      {
        const { ctx, credentials } = makeCtx();
        const attached = new FakeSocketChild("attached-slow-env", {});
        const spawned: FakeSocketChild[] = [];
        let resolveEnv!: (env: Record<string, string>) => void;
        const slowEnv = new Promise<Record<string, string>>((resolve) => {
          resolveEnv = resolve;
        });
        const daemon = new ComputerDaemonModule({
          spawn: (configFile, env, launchOptions) => {
            const child = new FakeSocketChild(configFile, env, launchOptions);
            spawned.push(child);
            return child;
          },
          credentials,
          directory: path.join(directory, "case4"),
          env: slowEnv,
          detachedSocket: true,
          platform: "darwin",
          expectedAppVersion: "0.6.0",
          deferBinaryRotationToCoordinator: true,
          attachSocket: async () => {
            setImmediate(() =>
              attached.status("connected", 0, 0, {
                pid: 6004,
                computer_id: "computer-1",
                app_version: "0.5.9",
                bridge_protocol_version: 1,
              }),
            );
            return attached;
          },
        });
        await daemon.start(ctx);
        await vi.waitFor(() =>
          expect(daemon.pendingBinaryRotation()).toBe(true),
        );

        // Trigger rotation BEFORE slowEnv resolves.
        const rotatePromise = daemon.rotateToExpectedBinaryNow();
        await new Promise((r) => setTimeout(r, 20));
        expect(attached.stopped).toBe(false);
        expect(spawned).toHaveLength(0);

        resolveEnv({ HOME: "/Users/me", PATH: "/usr/bin:/bin" });
        await rotatePromise;
        await vi.waitFor(() => expect(spawned).toHaveLength(1));
        expect(attached.stopped).toBe(true);
        await daemon.stop("quit");
      }

      // Case 5 (P1-3 / P1-4): prepareHostRestartTermination() forces stop("update") to terminate
      // cleanly instead of detaching (for breaking updates & macOS TCC permission relaunch).
      {
        const { ctx, credentials } = makeCtx();
        const spawned: FakeSocketChild[] = [];
        const daemon = new ComputerDaemonModule({
          spawn: (configFile, env, launchOptions) => {
            const child = new FakeSocketChild(configFile, env, launchOptions);
            spawned.push(child);
            return child;
          },
          credentials,
          directory: path.join(directory, "case5"),
          env: { HOME: "/Users/me" },
          detachedSocket: true,
          platform: "darwin",
        });
        await daemon.start(ctx);
        await vi.waitFor(() => expect(spawned).toHaveLength(1));
        daemon.prepareHostRestartTermination();
        await daemon.stop("update");
        expect(spawned[0]!.detachCalls).toBe(0);
        expect(spawned[0]!.stopped).toBe(true);
      }

      // Case 6 (P1-6 & P1-1): Spawned child status parses bridge_protocol_version (defaulting to 0)
      // and enterUpdateDrainConfirmed() resolves from drain_ack while updating live counts.
      {
        const { ctx, credentials } = makeCtx();
        const spawned: FakeSocketChild[] = [];
        const daemon = new ComputerDaemonModule({
          spawn: (configFile, env, launchOptions) => {
            const child = new FakeSocketChild(configFile, env, launchOptions);
            spawned.push(child);
            return child;
          },
          credentials,
          directory: path.join(directory, "case6"),
          env: { HOME: "/Users/me" },
          detachedSocket: true,
          platform: "darwin",
        });
        await daemon.start(ctx);
        await vi.waitFor(() => expect(spawned).toHaveLength(1));
        expect(daemon.observedBridgeProtocolVersion()).toBeUndefined();

        // Pre-protocol-versioned status frame without bridge_protocol_version -> Fail-Closed 0.
        spawned[0]!.status("connected", 0, 0);
        expect(daemon.observedBridgeProtocolVersion()).toBe(0);

        // Protocol-1 status frame -> 1.
        spawned[0]!.status("connected", 0, 0, { bridge_protocol_version: 1 });
        expect(daemon.observedBridgeProtocolVersion()).toBe(1);

        // enterUpdateDrainConfirmed sends drain_enter with id and resolves on matching drain_ack.
        const drainPromise = daemon.enterUpdateDrainConfirmed("update_install");
        const sent = spawned[0]!.written.at(-1) as {
          type?: string;
          id?: string;
          reason?: string;
        };
        expect(sent).toMatchObject({
          type: "drain_enter",
          reason: "update_install",
        });
        expect(typeof sent.id).toBe("string");
        // Emit drain_ack directly through the child's status/line channel.
        const ackLine = JSON.stringify({
          type: "drain_ack",
          id: sent.id,
          draining: true,
          active_operations: 1,
          active_model_invokes: 2,
        });
        // Reuse FakeSocketChild line delivery via a small helper call.
        spawned[0]!.emitRawLine(ackLine);
        const ack = await drainPromise;
        expect(ack).toEqual({
          confirmed: true,
          draining: true,
          activeOperations: 1,
          activeModelInvokes: 2,
        });
        // drain_ack counts include transient prepared/unacknowledged work and
        // must not overwrite status-driven running/modelInvokes counters.
        expect(daemon.running()).toBe(0);
        expect(daemon.modelInvokes()).toBe(0);

        // Round-2 Polish #3: #terminate() via stop() synchronously resolves any
        // pending enterUpdateDrainConfirmed() without waiting for the 1.5s timeout.
        const pendingAck = daemon.enterUpdateDrainConfirmed(
          "update_install",
          1_500,
        );
        const stopStarted = Date.now();
        await daemon.stop("quit");
        const unconfirmed = await pendingAck;
        expect(Date.now() - stopStarted).toBeLessThan(400);
        expect(unconfirmed.confirmed).toBe(false);
      }

      // Case 7 (P2-1): Slow expectedBinarySha256 hash does NOT delay waitForInitialAttach().
      {
        const { ctx, credentials } = makeCtx();
        const attached = new FakeSocketChild("attached-slow-hash", {});
        let resolveHash!: (hash: string) => void;
        const daemon = new ComputerDaemonModule({
          spawn: (configFile, env, launchOptions) =>
            new FakeSocketChild(configFile, env, launchOptions),
          credentials,
          directory: path.join(directory, "case7"),
          env: { HOME: "/Users/me" },
          detachedSocket: true,
          platform: "darwin",
          expectedAppVersion: "0.7.0",
          deferBinaryRotationToCoordinator: true,
          expectedBinarySha256: () =>
            new Promise<string>((resolve) => {
              resolveHash = resolve;
            }),
          attachSocket: async () => {
            setImmediate(() =>
              attached.status("connected", 2, 1, {
                pid: 6007,
                computer_id: "computer-1",
                app_version: "0.7.0",
                binary_sha256: "a".repeat(64),
                bridge_protocol_version: 1,
              }),
            );
            return attached;
          },
        });
        await daemon.start(ctx);
        const started = Date.now();
        const attachedFast = await daemon.waitForInitialAttach(2_000);
        const elapsedMs = Date.now() - started;
        expect(attachedFast.attached).toBe(true);
        expect(attachedFast.keptActiveOperations).toBe(2);
        expect(elapsedMs).toBeLessThan(300);
        expect(daemon.running()).toBe(2);
        expect(daemon.modelInvokes()).toBe(1);
        // Full settle still awaits hash completion before allowing old-bundle cleanup.
        expect(daemon.initialAttachSettled()).toBe(false);
        resolveHash("b".repeat(64));
        await vi.waitFor(() =>
          expect(daemon.initialAttachSettled()).toBe(true),
        );
        expect(daemon.pendingBinaryRotation()).toBe(true);
        await daemon.stop("quit");
      }

      // Case 8 (Phase 1B + P1-3 + P2-1 + P2-3): Windows Named Pipe symmetry
      // (including trailing backslash), token path resolution, zero-fs pipe
      // validation, detached log capture, and case/prefix-insensitive binary match.
      {
        const winState = "C:\\Users\\Alice\\AppData\\Roaming\\Linger\\state";
        const winPipe = desktopBridgeSocketPath(winState, {
          platform: "win32",
        });
        const wantDigest = createHash("sha256")
          .update("c:/users/alice/appdata/roaming/linger/state")
          .digest("hex")
          .slice(0, 32);
        expect(winPipe).toBe(
          `${DESKTOP_BRIDGE_WINDOWS_PIPE_PREFIX}${wantDigest}`,
        );
        // P2-3: trailing backslashes match Go filepath.Abs byte-for-byte.
        expect(
          desktopBridgeSocketPath(`${winState}\\`, { platform: "win32" }),
        ).toBe(winPipe);
        expect(
          desktopBridgeSocketPath(`${winState}\\\\`, { platform: "win32" }),
        ).toBe(winPipe);
        // Drive root remains valid and stable.
        expect(desktopBridgeSocketPath("C:\\", { platform: "win32" })).toBe(
          `${DESKTOP_BRIDGE_WINDOWS_PIPE_PREFIX}${createHash("sha256")
            .update("c:/")
            .digest("hex")
            .slice(0, 32)}`,
        );

        expect(isWindowsNamedPipePath(winPipe!)).toBe(true);
        expect(isWindowsNamedPipePath("/tmp/linger/desktop-bridge.sock")).toBe(
          false,
        );
        expect(desktopBridgeTokenPath(winPipe!, winState)).toBe(
          path.win32.join(winState, DESKTOP_BRIDGE_TOKEN_NAME),
        );
        expect(validatePrivateSocketPath(winPipe!)).toEqual({
          ok: true,
          parentDir: "",
        });

        // P1-3: canonicalPathForComparison normalizes \\?\ prefixes, slashes, and case on win32.
        expect(
          canonicalPathForComparison(
            "\\\\?\\c:\\Users\\Alice\\.linger\\store\\runtime\\daemon\\abc\\linger-computer-daemon.exe",
            "win32",
          ),
        ).toBe(
          canonicalPathForComparison(
            "C:/USERS/ALICE/.linger/store/runtime/daemon/abc/linger-computer-daemon.exe",
            "win32",
          ),
        );

        // P2-1: Windows detached spawn redirects stdout/stderr to computer-daemon.log
        // (outside installDir) with detached:true + windowsHide:true and surfaces exit reason.
        const winStateDir = path.join(directory, "win-spawn", "state");
        const winLogFile = path.join(directory, "win-spawn.log");
        const pipePath = desktopBridgeSocketPath(winStateDir, {
          platform: "win32",
        });
        expect(desktopBridgeTokenPath(pipePath!, winStateDir)).toBe(
          path.join(path.resolve(winStateDir), DESKTOP_BRIDGE_TOKEN_NAME),
        );
        let captured:
          | {
              command: string;
              args: readonly string[];
              options: Record<string, unknown>;
            }
          | undefined;
        let fakeProc!: EventEmitter & {
          pid: number;
          exitCode: number | null;
          signalCode: NodeJS.Signals | null;
          kill: () => boolean;
          unref: () => void;
        };
        const winChild = spawnDaemon(
          "C:\\Users\\me\\.linger\\store\\runtime\\daemon\\abc\\linger-computer-daemon.exe",
          winLogFile,
          {
            platform: "win32",
            connectTimeoutMs: 50,
            spawnProcess: ((
              command: string,
              args: readonly string[],
              options: Record<string, unknown>,
            ) => {
              captured = { command, args, options };
              fakeProc = Object.assign(new EventEmitter(), {
                pid: 4242,
                exitCode: null,
                signalCode: null,
                kill: () => true,
                unref: () => {},
              });
              return fakeProc;
            }) as never,
          },
        )(
          path.join(directory, "win-spawn", "config.json"),
          { TEST_ENV: "1" },
          {
            desktopSocket: pipePath!,
            desktopTokenPath: path.join(winStateDir, DESKTOP_BRIDGE_TOKEN_NAME),
          },
        );
        expect(captured).toMatchObject({
          command:
            "C:\\Users\\me\\.linger\\store\\runtime\\daemon\\abc\\linger-computer-daemon.exe",
          args: [
            "--config",
            path.join(directory, "win-spawn", "config.json"),
            "--desktop-socket",
            pipePath!,
          ],
          options: {
            cwd: path.join(directory, "win-spawn"),
            env: { TEST_ENV: "1" },
            stdio: ["ignore", expect.any(Number), expect.any(Number)],
            detached: true,
            windowsHide: true,
          },
        });
        expect(existsSync(winLogFile)).toBe(true);
        // Simulate daemon writing a startup error to computer-daemon.log and exiting.
        writeFileSync(
          winLogFile,
          "2026-12-13 fatal: bundled computer-tools missing\n",
          "utf8",
        );
        const exitPromise = new Promise<{
          code: number | null;
          reason?: string;
        }>((resolve) => {
          winChild.onExit((code, reason) => resolve({ code, reason }));
        });
        fakeProc.exitCode = 1;
        fakeProc.emit("exit", 1, null);
        const exitInfo = await exitPromise;
        expect(exitInfo.code).toBe(1);
        expect(exitInfo.reason).toContain("bundled computer-tools missing");

        // P1-3: #isAttachedBinaryOutdated on win32 ignores \\?\ prefix and case differences
        // while still flagging genuinely outdated binaries.
        for (const [reportedExe, expectOutdated] of [
          [
            "\\\\?\\c:\\USERS\\alice\\.linger\\store\\runtime\\daemon\\0123456789abcdef\\linger-computer-daemon.exe",
            false,
          ],
          [
            "C:\\Users\\Alice\\.linger\\store\\runtime\\daemon\\fedcba9876543210\\linger-computer-daemon.exe",
            true,
          ],
        ] as const) {
          const { ctx: winCtx, credentials: winCreds } = makeCtx();
          const attachedWin = new FakeSocketChild("attached-win-case", {});
          const winDaemon = new ComputerDaemonModule({
            spawn: (configFile, env, launchOptions) =>
              new FakeSocketChild(configFile, env, launchOptions),
            credentials: winCreds,
            directory: path.join(
              directory,
              `case8-win-binary-${String(expectOutdated)}`,
            ),
            env: { USERPROFILE: "C:\\Users\\Alice" },
            detachedSocket: true,
            platform: "win32",
            expectedDaemonExecutable:
              "C:\\Users\\Alice\\.linger\\store\\runtime\\daemon\\0123456789abcdef\\linger-computer-daemon.exe",
            expectedAppVersion: "0.25.0",
            deferBinaryRotationToCoordinator: true,
            attachSocket: async () => {
              setImmediate(() =>
                attachedWin.status("connected", 0, 0, {
                  pid: 8080,
                  computer_id: "computer-1",
                  app_version: "0.25.0",
                  executable_path: reportedExe,
                  bridge_protocol_version: 1,
                }),
              );
              return attachedWin;
            },
          });
          await winDaemon.start(winCtx);
          await winDaemon.waitForInitialAttach(2_000);
          await vi.waitFor(() =>
            expect(winDaemon.initialAttachSettled()).toBe(true),
          );
          expect(winDaemon.pendingBinaryRotation()).toBe(expectOutdated);
          await winDaemon.stop("quit");
        }
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
