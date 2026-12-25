import { EventEmitter } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";

import {
  detectHerdrCore,
  parseHerdrCoreConfigToml,
  probeHerdrCoreFast,
  probeHerdrCoreFastAsync,
  resolveHerdrCoreSession,
  resolveHerdrCoreSocketPath,
} from "./detector.js";
import { handleHerdrCoreEventsSse, mapRpcError } from "./events-sse.js";
import { HerdrCoreLocalBridge } from "./local-bridge.js";
import {
  applyPaneHealthToTerminal,
  classifyPaneHealthText,
  evaluateTerminalsBounded,
  FEATURE_HERDR_CORE_PANE_HEALTH_V1,
  PaneHealthEvaluator,
  redactHealthMessage,
} from "./pane-health.js";
import {
  encodeFrame,
  FrameDecoder,
  FrameKind,
  HerdrCoreRpcError,
} from "./protocol.js";
import {
  computePtyReserve,
  handoffRetiredHoldersVerified,
  HerdrCoreSessionRepairer,
  isPtyExhaustedError,
  PTY_EXHAUSTED_CODE,
  readHostPtyUsage,
  SessionRepairError,
} from "./session-pty.js";
import type { HerdrCoreTerminal } from "./types.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Wave B1 Deliverable 1: Desktop login-shell env & config.toml", () => {
  it("parses config.toml and resolves session/socket with env precedence", () => {
    const parsed = parseHerdrCoreConfigToml(`
# top-level
session = "top-session"
[server]
socket = "~/custom/hc.sock"
`);
    expect(parsed.session).toBe("top-session");
    expect(parsed.socket).toBe("~/custom/hc.sock");

    const env = { HOME: "/Users/alice" };
    const readFile = (p: string) =>
      p === "/Users/alice/.config/herdr-core/config.toml"
        ? `session = "work"\n[server]\nsocket = "~/run/work.sock"\n`
        : null;

    expect(
      resolveHerdrCoreSocketPath({
        platform: "darwin",
        env,
        homeDir: "/Users/alice",
        readFile,
        isSocket: () => false,
      }),
    ).toBe("/Users/alice/run/work.sock");

    expect(resolveHerdrCoreSession({ HC_SESSION: "override" }, parsed)).toBe(
      "override",
    );
  });

  it("reads bounded macOS login-shell env without blocking on hanging shell", async () => {
    const detected = await detectHerdrCore({
      platform: "darwin",
      env: { PATH: "/usr/bin:/bin" },
      homeDir: "/Users/alice",
      loginShellEnv: Promise.resolve({
        PATH: "/Users/alice/custom-bin:/opt/homebrew/bin",
        HC_SOCKET: "/Users/alice/shell/default.sock",
        HC_SESSION: "shell-sess",
      }),
      isExecutable: (p) => p === "/Users/alice/custom-bin/hc",
      isSocket: (p) => p === "/Users/alice/shell/default.sock",
      readFile: () => null,
      runCommand: async () => ({ stdout: "hc 0.1.21\n", stderr: "" }),
    });
    expect(detected.installed).toBe(true);
    expect(detected.running).toBe(true);
    expect(detected.binaryPath).toBe("/Users/alice/custom-bin/hc");
    expect(detected.socketPath).toBe("/Users/alice/shell/default.sock");
    expect(detected.session).toBe("shell-sess");

    // Hanging login shell times out within loginShellTimeoutMs cleanly.
    const started = Date.now();
    const timedOut = await detectHerdrCore({
      platform: "darwin",
      env: { PATH: "/usr/bin:/bin" },
      homeDir: "/Users/alice",
      loginShellEnv: new Promise(() => undefined),
      loginShellTimeoutMs: 40,
      isExecutable: () => false,
      isSocket: () => false,
      readFile: () => null,
    });
    expect(Date.now() - started).toBeLessThan(500);
    expect(timedOut.installed).toBe(false);
  });
});

describe("Wave B1 Deliverable 2: macOS Aqua login_session & POST /session/repair", () => {
  it("enforces fail-closed non-Aqua refusal, healthy no-op, singleflight, handoff, and 60s cooldown", async () => {
    let nowMs = 0; // Explicitly verify monotonic clock starting at 0 works.
    let hostIsGui = false;
    let phase = 0; // 0=Background+2 holders, 1=Aqua+2 still retired, 2=Aqua+0 holders
    let restarts = 0;
    let handoffs = 0;
    let releaseRestart: (() => void) | undefined;

    const repairer = new HerdrCoreSessionRepairer({
      platform: "darwin",
      now: () => nowMs,
      cooldownMs: 60_000,
      verifyAttempts: 2,
      detect: async () => {
        if (phase === 2) {
          return {
            status: { gui: true, manager_name: "Aqua", retired_ssh_holders: 0 },
            hostManagerName: hostIsGui ? "Aqua" : "Background",
            hostIsGui,
            coreConfirmed: true,
            retiredHolders: [],
          };
        }
        if (phase === 1) {
          return {
            status: { gui: true, manager_name: "Aqua", retired_ssh_holders: 2 },
            hostManagerName: hostIsGui ? "Aqua" : "Background",
            hostIsGui,
            coreConfirmed: true,
            retiredHolders: [
              {
                pid: 3001,
                instance: "inst-1",
                terminals: 1,
                startTime: "Fri Dec 25 00:00:00 2026",
              },
              {
                pid: 3002,
                instance: "inst-2",
                terminals: 1,
                startTime: "Fri Dec 25 00:00:00 2026",
              },
            ],
          };
        }
        return {
          status: {
            gui: false,
            manager_name: "Background",
            retired_ssh_holders: 2,
          },
          hostManagerName: hostIsGui ? "Aqua" : "Background",
          hostIsGui,
          coreConfirmed: true,
          retiredHolders: [
            {
              pid: 3001,
              instance: "inst-1",
              terminals: 1,
              startTime: "Fri Dec 25 00:00:00 2026",
            },
            {
              pid: 3002,
              instance: "inst-2",
              terminals: 1,
              startTime: "Fri Dec 25 00:00:00 2026",
            },
          ],
        };
      },
      restart: async () => {
        restarts += 1;
        await new Promise<void>((resolve) => {
          releaseRestart = resolve;
        });
        phase = 1;
      },
      handoff: async (targets) => {
        handoffs += 1;
        phase = 2;
        return targets.length;
      },
    });

    // Headless Background host refuses fail-closed without restarting or arming cooldown.
    await expect(repairer.repair({})).rejects.toMatchObject({
      status: 409,
      code: "HERDR_CORE_NON_GUI_SESSION",
    });
    expect(restarts).toBe(0);

    // Aqua host + Background core: concurrent calls share singleflight.
    hostIsGui = true;
    const p1 = repairer.repair({});
    const p2 = repairer.repair({});
    await new Promise((r) => setTimeout(r, 15));
    releaseRestart?.();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(restarts).toBe(1);
    expect(handoffs).toBe(1);
    expect(r1).toMatchObject({
      repaired: true,
      handed_off_holders: 2,
      login_session: {
        gui: true,
        manager_name: "Aqua",
        retired_ssh_holders: 0,
      },
    });
    expect(r2).toEqual(r1);

    // Within 60s cooldown (even when first repair ran at monotonic t=0) -> 429 refusal.
    nowMs += 30_000;
    await expect(repairer.repair({})).rejects.toBeInstanceOf(
      SessionRepairError,
    );
    await expect(repairer.repair({})).rejects.toMatchObject({
      status: 429,
      code: "HERDR_CORE_REPAIR_COOLDOWN",
    });

    // After 60s cooldown when already healthy -> no-op cleanly.
    nowMs += 31_000;
    const healthy = await repairer.repair({});
    expect(healthy.repaired).toBe(false);
    expect(healthy.already_healthy).toBe(true);
    expect(restarts).toBe(1);
  });

  it("verifies holder identity before SIGHUP, refuses unconfirmed recovery, arms cooldown on partial failure, and omits login_session on non-macOS", async () => {
    // P1-1: PID bounds, UID, comm, and start-time verification.
    const signaled: number[] = [];
    const handedOff = await handoffRetiredHoldersVerified(
      [
        { pid: 0, terminals: 1 },
        { pid: 1, terminals: 1 },
        { pid: 9999, terminals: 1 }, // self
        { pid: 0x80000000, terminals: 1 }, // overflow
        { pid: 1001, terminals: 1, startTime: "Fri Dec 25 00:00:00 2026" }, // valid
        { pid: 1002, terminals: 1, startTime: "Fri Dec 25 00:00:00 2026" }, // wrong UID
        { pid: 1003, terminals: 1, startTime: "Fri Dec 25 00:00:00 2026" }, // wrong comm
        { pid: 1004, terminals: 1, startTime: "Fri Dec 25 00:00:00 2026" }, // reused PID (new start time)
      ],
      {
        selfPid: 9999,
        selfUid: 501,
        inspectProcess: async (pid) => {
          if (pid === 1001)
            return {
              uid: 501,
              startTime: "Fri Dec 25 00:00:00 2026",
              comm: "/usr/local/bin/herdr-core",
            };
          if (pid === 1002)
            return {
              uid: 502,
              startTime: "Fri Dec 25 00:00:00 2026",
              comm: "herdr-core",
            };
          if (pid === 1003)
            return {
              uid: 501,
              startTime: "Fri Dec 25 00:00:00 2026",
              comm: "bash",
            };
          if (pid === 1004)
            return {
              uid: 501,
              startTime: "Fri Dec 25 01:00:00 2026",
              comm: "herdr-core",
            };
          return null;
        },
        signalHup: (pid) => {
          signaled.push(pid);
        },
      },
    );
    expect(handedOff).toBe(1);
    expect(signaled).toEqual([1001]);

    // P1-2 + P1-3: Partial repair (restart ok, handoff fails) must immediately arm cooldown
    // so an immediate retry cannot restart a second time; failed verification never fabricates Aqua.
    const nowMs = 100;
    let restarts = 0;
    let restarted = false;
    const partialRepairer = new HerdrCoreSessionRepairer({
      platform: "darwin",
      now: () => nowMs,
      cooldownMs: 60_000,
      verifyAttempts: 2,
      detect: async () =>
        restarted
          ? {
              status: {
                gui: true,
                manager_name: "Aqua",
                retired_ssh_holders: 1,
              },
              hostManagerName: "Aqua",
              hostIsGui: true,
              coreConfirmed: true,
              retiredHolders: [
                {
                  pid: 4001,
                  instance: "old",
                  terminals: 1,
                  startTime: "Fri Dec 25 00:00:00 2026",
                },
              ],
            }
          : {
              status: {
                gui: false,
                manager_name: "Background",
                retired_ssh_holders: 1,
              },
              hostManagerName: "Aqua",
              hostIsGui: true,
              coreConfirmed: true,
              retiredHolders: [
                {
                  pid: 4001,
                  instance: "old",
                  terminals: 1,
                  startTime: "Fri Dec 25 00:00:00 2026",
                },
              ],
            },
      restart: async () => {
        restarts += 1;
        restarted = true;
      },
      handoff: async () => {
        throw new Error("EPERM");
      },
    });
    await expect(partialRepairer.repair({})).rejects.toThrow("EPERM");
    await expect(partialRepairer.repair({})).rejects.toMatchObject({
      status: 429,
      code: "HERDR_CORE_REPAIR_COOLDOWN",
    });
    expect(restarts).toBe(1);

    // P1-2: Unconfirmed post-restart probe returns repaired: false without fabricating Aqua.
    let unconfirmedRestarted = false;
    const unconfirmedRepairer = new HerdrCoreSessionRepairer({
      platform: "darwin",
      now: () => nowMs,
      verifyAttempts: 2,
      detect: async () =>
        unconfirmedRestarted
          ? {
              status: {
                gui: false,
                manager_name: "unknown",
                retired_ssh_holders: 0,
              },
              hostManagerName: "Aqua",
              hostIsGui: true,
              coreConfirmed: false,
              retiredHolders: [],
            }
          : {
              status: {
                gui: false,
                manager_name: "Background",
                retired_ssh_holders: 0,
              },
              hostManagerName: "Aqua",
              hostIsGui: true,
              coreConfirmed: true,
              retiredHolders: [],
            },
      restart: async () => {
        unconfirmedRestarted = true;
      },
    });
    const unconfirmedRes = await unconfirmedRepairer.repair({});
    expect(unconfirmedRes.repaired).toBe(false);
    expect(unconfirmedRes.reason).toBe("verification_failed");
    expect(unconfirmedRes.login_session).toBeUndefined();

    // P2-10: Non-macOS omits login_session and refuses repair with 501.
    const linuxRepairer = new HerdrCoreSessionRepairer({ platform: "linux" });
    expect(await linuxRepairer.detect({})).toBeUndefined();
    await expect(linuxRepairer.repair({})).rejects.toMatchObject({
      status: 501,
      code: "HERDR_CORE_SESSION_REPAIR_UNSUPPORTED",
    });
  });
});

describe("Wave B1 Deliverable 3: PaneHealthEvaluator", () => {
  it("evaluates bounded 64 KiB transcript tail, 4s screen rate limit, stale blocked clearing, and LRU cache", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "hc-pane-health-"));
    tempDirs.push(home);
    const cwd = path.join(home, "workspace");
    const sid = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const claudeProj = cwd.replace(/[^a-zA-Z0-9]/gu, "-");
    const projDir = path.join(home, ".claude", "projects", claudeProj);
    mkdirSync(projDir, { recursive: true });
    writeFileSync(
      path.join(projDir, `${sid}.jsonl`),
      `${'{"type":"info","text":"padding"}\n'.repeat(3000)}{"type":"error","text":"Weekly usage limit reached; resets at 2026-12-26T00:00:00Z"}\n`,
    );

    let nowMs = 1_000_000;
    const evaluator = new PaneHealthEvaluator({
      now: () => nowMs,
      homeDir: home,
      screenIntervalMs: 4_000,
      maxCacheEntries: 2,
    });

    let reads = 0;
    const readScreen = async () => {
      reads += 1;
      return "working...\n";
    };

    const t1: HerdrCoreTerminal = {
      address: "t1",
      state: "live",
      cwd,
      argv: ["claude", "--session-id", sid],
      labels: {},
      cols: 100,
      rows: 30,
      created_ms: 100,
    };

    const eval1 = await evaluator.evaluate(t1, readScreen);
    expect(eval1.health).toMatchObject({
      kind: "usage_limit",
      window_kind: "weekly",
      reset_at: "2026-12-26T00:00:00Z",
      resume_cmd: `claude --resume ${sid}`,
    });
    expect(reads).toBe(1);

    // Rate-limited within 4s.
    nowMs += 2_000;
    await evaluator.evaluate(t1, readScreen);
    expect(reads).toBe(1);

    // Refreshes after 4s.
    nowMs += 2_500;
    await evaluator.evaluate(t1, readScreen);
    expect(reads).toBe(2);

    // Stale blocked cleared when bare interactive shell confirmed.
    const staleBlocked: HerdrCoreTerminal = {
      address: "t2",
      state: "live",
      cwd,
      argv: ["zsh"],
      labels: {},
      cols: 100,
      rows: 30,
      created_ms: 200,
      status: { state: "blocked", msg: "stale" },
      foreground: { name: "zsh", cwd, pid: 123 },
    };
    const eval2 = await evaluator.evaluate(
      staleBlocked,
      async () => "Done.\nuser@mac workspace % \n",
    );
    expect(eval2.clearedBlocked).toBe(true);
    const patched = applyPaneHealthToTerminal(staleBlocked, eval2);
    expect(patched.status?.state).toBe("idle");
    expect(patched.health?.kind).toBe("ok");

    // LRU evicts only 1 oldest entry at maxCacheEntries=2 (no cliff-clear).
    nowMs += 5_000;
    await evaluator.evaluate(
      { ...staleBlocked, address: "t3", created_ms: 300 },
      readScreen,
    );
    expect(evaluator.cacheSize).toBe(2);

    evaluator.prune(new Set(["t3"]));
    expect(evaluator.cacheSize).toBe(1);
  });
});

describe("Wave B1 Deliverable 4A & 5 & 4B: Bridge resume, PTY quota, and >512 KiB flow control", () => {
  it("subscribes to powerMonitor resume, resets active SSE streams, and unsubscribes on stop()", async () => {
    const pm = new EventEmitter();
    const onResumeSpy = vi.fn();
    const bridge = new HerdrCoreLocalBridge({
      powerMonitor: pm,
      onResume: onResumeSpy,
      ptyUsageDeps: {
        platform: "darwin",
        readDarwinMax: async () => 511,
        readDevNames: () =>
          Array.from(
            { length: 430 },
            (_, i) => `ttys${String(i).padStart(3, "0")}`,
          ),
      },
      sessionRepairerDeps: {
        platform: "darwin",
        detect: async () => ({
          status: { gui: true, manager_name: "Aqua", retired_ssh_holders: 0 },
          hostManagerName: "Aqua",
          hostIsGui: true,
          coreConfirmed: true,
          retiredHolders: [],
        }),
      },
      detectorDeps: {
        platform: "darwin",
        env: {},
        isExecutable: () => false,
        isSocket: () => false,
        readFile: () => null,
      },
    });

    const port = await bridge.start();
    expect(pm.listenerCount("resume")).toBe(1);

    // Check status advertises features + pty_usage.
    const statusResp = await fetch(
      `http://127.0.0.1:${port}/herdr-core/status`,
      {
        headers: { authorization: `Bearer ${bridge.token()}` },
      },
    );
    const statusJson = (await statusResp.json()) as {
      features?: string[];
      pty_usage?: { used: number; max: number; reserve: number };
    };
    expect(statusJson.features).toContain("herdr_core_v1");
    expect(statusJson.features).toContain("herdr_core_viewer_v1");
    expect(statusJson.features).toContain(FEATURE_HERDR_CORE_PANE_HEALTH_V1);
    expect(statusJson.pty_usage).toEqual({ used: 430, max: 511, reserve: 102 });

    // Emit OS resume -> invokes hook.
    pm.emit("resume");
    expect(onResumeSpy).toHaveBeenCalledTimes(1);

    // Stop unsubscribes listener cleanly.
    await bridge.stop();
    expect(pm.listenerCount("resume")).toBe(0);
    pm.emit("resume");
    expect(onResumeSpy).toHaveBeenCalledTimes(1);
  });

  it("computes PTY reserve and translates ENXIO/ENOSPC/os error 6 into pty_exhausted", async () => {
    expect(computePtyReserve(511)).toBe(102);
    expect(computePtyReserve(200)).toBe(96);
    expect(computePtyReserve(48)).toBe(48);

    const linuxUsage = await readHostPtyUsage({
      platform: "linux",
      readFileText: (p) => (p.endsWith("/nr") ? "128\n" : "4096\n"),
    });
    expect(linuxUsage).toEqual({ used: 128, max: 4096, reserve: 819 });

    expect(
      isPtyExhaustedError(
        new HerdrCoreRpcError({
          code: -32000,
          kind: "spawn_failed",
          message: "openpty failed: Device not configured (os error 6)",
        }),
      ),
    ).toBe(true);
    expect(
      isPtyExhaustedError(Object.assign(new Error("fail"), { code: "ENXIO" })),
    ).toBe(true);
    expect(
      isPtyExhaustedError(
        Object.assign(new Error("openpty failed: ENOSPC"), { code: "ENOSPC" }),
      ),
    ).toBe(true);
    expect(PTY_EXHAUSTED_CODE).toBe("pty_exhausted");
  });

  it("enforces PM-457 >512 KiB FrameCredit flow control end-to-end through HerdrCoreLocalBridge", async () => {
    const WINDOW_BYTES = 512 * 1024;
    const CHUNK_SIZE = 8 * 1024;
    const CHUNK_COUNT = 80; // 640 KiB > 512 KiB
    const chunks: Buffer[] = [];
    for (let i = 0; i < CHUNK_COUNT; i += 1) {
      const prefix = `DESKTOP-CHUNK-${String(i).padStart(4, "0")} `;
      chunks.push(
        Buffer.from(
          `${prefix}${"z".repeat(CHUNK_SIZE - prefix.length - 2)}\r\n`,
          "utf8",
        ),
      );
    }
    chunks.push(
      Buffer.from("\r\n\r\n\x1b[2J\x1b[HFINAL-REDRAW-LINE\r\n", "utf8"),
    );
    const expected = Buffer.concat(chunks);

    const runCase = async (
      sendCredits: boolean,
    ): Promise<{ readonly data: Buffer; readonly hitWindow: boolean }> => {
      let hitWindow = false;
      const bridge = new HerdrCoreLocalBridge({
        dialTargetOverride: () => ({
          connectTransport: async () => {
            const clientToServer = new PassThrough();
            const serverToClient = new PassThrough();
            const decoder = new FrameDecoder();
            let framed = false;
            let handshake = Buffer.alloc(0);
            let available = WINDOW_BYTES;
            let nextIdx = 0;
            let closed = false;

            const pump = (): void => {
              if (closed) return;
              while (nextIdx < chunks.length) {
                const payload = chunks[nextIdx]!;
                if (available < payload.length) {
                  hitWindow = true;
                  return;
                }
                if (nextIdx === chunks.length - 1) {
                  // Delay final redraw by >15ms to lock against silence truncation.
                  const finalPayload = payload;
                  available -= finalPayload.length;
                  nextIdx += 1;
                  setTimeout(() => {
                    if (closed) return;
                    serverToClient.write(
                      encodeFrame(11, FrameKind.DATA, finalPayload),
                    );
                    serverToClient.write(encodeFrame(11, FrameKind.CLOSE));
                  }, 25);
                  return;
                }
                available -= payload.length;
                nextIdx += 1;
                serverToClient.write(encodeFrame(11, FrameKind.DATA, payload));
              }
            };

            const handleFrame = (frame: {
              channel: number;
              kind: number;
              payload: Buffer;
            }): void => {
              if (frame.channel === 0 && frame.kind === FrameKind.DATA) {
                const req = JSON.parse(frame.payload.toString("utf8")) as {
                  id: number;
                  method: string;
                };
                if (req.method === "terminal.attach") {
                  const reply = Buffer.from(
                    JSON.stringify({
                      jsonrpc: "2.0",
                      id: req.id,
                      result: {
                        channel: 11,
                        terminal: {
                          address: "t1",
                          state: "live",
                          cols: 120,
                          rows: 36,
                        },
                      },
                    }),
                    "utf8",
                  );
                  serverToClient.write(encodeFrame(0, FrameKind.DATA, reply));
                  pump();
                }
              } else if (
                frame.channel === 11 &&
                frame.kind === FrameKind.CREDIT
              ) {
                available += frame.payload.readUInt32LE(0);
                pump();
              }
            };

            clientToServer.on("data", (chunk: Buffer) => {
              if (!framed) {
                handshake = Buffer.concat([handshake, chunk]);
                const nl = handshake.indexOf(0x0a);
                if (nl === -1) return;
                const req = JSON.parse(
                  handshake.subarray(0, nl).toString("utf8"),
                ) as { id: number };
                const rest = handshake.subarray(nl + 1);
                framed = true;
                serverToClient.write(
                  `${JSON.stringify({
                    jsonrpc: "2.0",
                    id: req.id,
                    result: { framed: true, generation: 1, features: [] },
                  })}\n`,
                );
                if (rest.length > 0) {
                  for (const frame of decoder.push(rest)) handleFrame(frame);
                }
                return;
              }
              for (const frame of decoder.push(chunk)) handleFrame(frame);
            });

            return {
              readable: serverToClient,
              writable: clientToServer,
              close: () => {
                closed = true;
                clientToServer.end();
                serverToClient.end();
              },
            };
          },
        }),
      });

      const port = await bridge.start();
      try {
        const ws = new WebSocket(
          `ws://127.0.0.1:${port}/herdr-core/attach?address=t1&cols=120&rows=36&observe=true&client_credit=true&token=${encodeURIComponent(bridge.token())}`,
        );
        const received: Buffer[] = [];
        let receivedLen = 0;
        let epoch = 0;

        await new Promise<void>((resolve, reject) => {
          let stallTimer: ReturnType<typeof setTimeout> | undefined;
          ws.on("error", reject);
          ws.on("message", (raw, isBinary) => {
            if (!isBinary) {
              const text = Buffer.isBuffer(raw)
                ? raw.toString("utf8")
                : Array.isArray(raw)
                  ? Buffer.concat(raw).toString("utf8")
                  : Buffer.from(raw).toString("utf8");
              const msg = JSON.parse(text) as {
                type?: string;
                credit_epoch?: number;
              };
              if (
                msg.type === "attached" &&
                typeof msg.credit_epoch === "number"
              ) {
                epoch = msg.credit_epoch;
              } else if (msg.type === "closed") {
                if (stallTimer) clearTimeout(stallTimer);
                resolve();
              }
              return;
            }
            const buf = Buffer.isBuffer(raw)
              ? raw
              : Buffer.from(raw as ArrayBuffer);
            received.push(buf);
            receivedLen += buf.length;
            if (sendCredits && epoch > 0) {
              ws.send(
                JSON.stringify({ type: "credit", epoch, bytes: buf.length }),
              );
            } else if (
              !sendCredits &&
              receivedLen >= WINDOW_BYTES &&
              !stallTimer
            ) {
              stallTimer = setTimeout(() => resolve(), 80);
            }
          });
        });
        ws.close();
        return { data: Buffer.concat(received), hitWindow };
      } finally {
        await bridge.stop();
      }
    };

    const stalled = await runCase(false);
    expect(stalled.hitWindow).toBe(true);
    expect(stalled.data.length).toBe(WINDOW_BYTES);

    const full = await runCase(true);
    expect(full.data.length).toBeGreaterThan(WINDOW_BYTES);
    expect(full.data.equals(expected)).toBe(true);
  });
});

describe("Wave B1 Round 1 Blind Review Regression Locks", () => {
  it("P1-4 & P2-9: previous idle prompt never clears a new blocked approval; outer log timestamp is not reset_at; secrets are redacted", async () => {
    let nowMs = 10_000;
    const evaluator = new PaneHealthEvaluator({
      now: () => nowMs,
      homeDir: "/nonexistent",
      screenIntervalMs: 4_000,
    });

    const idlePane: HerdrCoreTerminal = {
      address: "t-turn",
      state: "live",
      cwd: "/repo",
      argv: ["zsh"],
      labels: {},
      cols: 100,
      rows: 30,
      created_ms: 500,
      turn: 1,
      status_ms: 1000,
      status: { state: "idle" },
      foreground: { name: "zsh", pid: 400 },
    };
    await evaluator.evaluate(idlePane, async () => "user@mac repo % \n");

    // 100ms later, new blocked turn starts -> must NOT reuse idle shell prompt.
    nowMs += 100;
    const approvalPane: HerdrCoreTerminal = {
      ...idlePane,
      turn: 2,
      status_ms: 1100,
      status: { state: "blocked", msg: "Approve bash?" },
    };
    let readCount = 0;
    const evalApproval = await evaluator.evaluate(approvalPane, async () => {
      readCount += 1;
      return "Do you want to proceed?\n1. Allow once\n> ";
    });
    expect(readCount).toBe(1);
    expect(evalApproval.clearedBlocked).toBe(false);

    // Failed screen refresh on a new blocked turn must NEVER fall back to stale prompt.
    const approvalPane3: HerdrCoreTerminal = {
      ...approvalPane,
      turn: 3,
      status_ms: 1200,
    };
    const evalFailed = await evaluator.evaluate(approvalPane3, async () => {
      throw new Error("timeout");
    });
    expect(evalFailed.clearedBlocked).toBe(false);

    // P2-9: Outer log timestamp is not reset_at, and API secrets in message are redacted.
    const classified = classifyPaneHealthText(
      '{"timestamp":"2026-12-25T10:00:00Z","error":"usage limit reached for Bearer sk-ant-secret1234567890abcd"}',
    );
    expect(classified.kind).toBe("usage_limit");
    expect(classified.reset_at).toBeUndefined();
    expect(classified.message).not.toContain("sk-ant-secret1234567890abcd");
    expect(classified.message).toContain("[REDACTED]");
  });

  it("P1-6 & P2-1 & P2-2: Desktop SSE drains final event arriving with CLOSE, aborts in-flight handshake on OS resume, and enriches created/status events", async () => {
    // Part A: final event + CLOSE in the same chunk must both be delivered cleanly.
    const bridgeClose = new HerdrCoreLocalBridge({
      dialTargetOverride: () => ({
        connectTransport: async () => {
          const clientToServer = new PassThrough();
          const serverToClient = new PassThrough();
          const decoder = new FrameDecoder();
          let framed = false;
          let handshake = Buffer.alloc(0);
          clientToServer.on("data", (chunk: Buffer) => {
            if (!framed) {
              handshake = Buffer.concat([handshake, chunk]);
              const nl = handshake.indexOf(0x0a);
              if (nl === -1) return;
              const req = JSON.parse(
                handshake.subarray(0, nl).toString("utf8"),
              ) as { id: number };
              framed = true;
              serverToClient.write(
                `${JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { framed: true } })}\n`,
              );
              const trailing = handshake.subarray(nl + 1);
              handshake = Buffer.alloc(0);
              if (trailing.length > 0) clientToServer.emit("data", trailing);
              return;
            }
            for (const frame of decoder.push(chunk)) {
              if (frame.channel === 0 && frame.kind === FrameKind.DATA) {
                const rpc = JSON.parse(frame.payload.toString("utf8")) as {
                  id: number;
                  method: string;
                };
                if (rpc.method === "events.subscribe") {
                  const reply = Buffer.from(
                    JSON.stringify({
                      jsonrpc: "2.0",
                      id: rpc.id,
                      result: { channel: 9, seq: 1, terminals: [] },
                    }),
                  );
                  serverToClient.write(encodeFrame(0, FrameKind.DATA, reply));
                  setTimeout(() => {
                    const evLine = `${JSON.stringify({
                      jsonrpc: "2.0",
                      method: "event",
                      params: {
                        seq: 2,
                        type: "created",
                        terminal: "t-final",
                        data: {
                          address: "t-final",
                          state: "live",
                          cwd: "/tmp",
                          argv: ["zsh"],
                          labels: {},
                          cols: 80,
                          rows: 24,
                          created_ms: 100,
                        },
                      },
                    })}\n`;
                    // Deliver DATA + CLOSE together in one write.
                    serverToClient.write(
                      Buffer.concat([
                        encodeFrame(
                          9,
                          FrameKind.DATA,
                          Buffer.from(evLine, "utf8"),
                        ),
                        encodeFrame(9, FrameKind.CLOSE),
                      ]),
                    );
                  }, 15);
                } else if (rpc.method === "terminal.read") {
                  const reply = Buffer.from(
                    JSON.stringify({
                      jsonrpc: "2.0",
                      id: rpc.id,
                      result: {
                        text: "5-hour usage limit reached; resets at 2026-12-25T18:00:00Z\n",
                      },
                    }),
                  );
                  serverToClient.write(encodeFrame(0, FrameKind.DATA, reply));
                }
              }
            }
          });
          return {
            readable: serverToClient,
            writable: clientToServer,
            close: () => {
              clientToServer.destroy();
              serverToClient.destroy();
            },
          };
        },
      }),
    });
    const portClose = await bridgeClose.start();
    try {
      const resp = await fetch(
        `http://127.0.0.1:${portClose}/herdr-core/events`,
        {
          headers: { authorization: `Bearer ${bridgeClose.token()}` },
        },
      );
      const body = await resp.text();
      expect(resp.status).toBe(200);
      expect(body).toContain("t-final");
      expect(body).toContain('"usage_limit"');
    } finally {
      await bridgeClose.stop();
    }

    // Part B (P2-1): OS resume during in-flight hello handshake must terminate pending HTTP request cleanly.
    const pm = new EventEmitter();
    let transportClosed = false;
    const bridgeHang = new HerdrCoreLocalBridge({
      powerMonitor: pm,
      dialTargetOverride: () => ({
        connectTransport: async () => {
          const clientToServer = new PassThrough();
          const serverToClient = new PassThrough();
          // Intentionally never reply to hello handshake.
          return {
            readable: serverToClient,
            writable: clientToServer,
            close: () => {
              transportClosed = true;
              clientToServer.destroy();
              serverToClient.destroy();
            },
          };
        },
      }),
    });
    const portHang = await bridgeHang.start();
    try {
      const fetchPromise = fetch(
        `http://127.0.0.1:${portHang}/herdr-core/events`,
        {
          headers: { authorization: `Bearer ${bridgeHang.token()}` },
        },
      );
      await new Promise((r) => setTimeout(r, 30));
      pm.emit("resume");
      const resp = await fetchPromise;
      expect(resp.status).toBe(503);
      expect(transportClosed).toBe(true);
    } finally {
      await bridgeHang.stop();
    }
  });

  it("P1-7: evaluateTerminalsBounded caps total wall time for many slow panes", async () => {
    const evaluator = new PaneHealthEvaluator({ homeDir: "/nonexistent" });
    const terminals: HerdrCoreTerminal[] = Array.from(
      { length: 11 },
      (_, i) => ({
        address: `t-${i}`,
        state: "live",
        cwd: "/tmp",
        argv: ["zsh"],
        labels: {},
        cols: 80,
        rows: 24,
        created_ms: 100 + i,
      }),
    );
    const start = Date.now();
    const enriched = await evaluateTerminalsBounded({
      terminals,
      paneHealth: evaluator,
      readScreen: async () => {
        await new Promise((r) => setTimeout(r, 400));
        return "ok\n";
      },
      totalBudgetMs: 120,
      maxConcurrency: 4,
    });
    expect(enriched).toHaveLength(11);
    expect(Date.now() - start).toBeLessThan(600);
  });

  it("P2-5, P2-7 & P2-8: exact errno boundaries, non-PTY ENOSPC isolation, fast discovery login env, and strict TOML rejection", async () => {
    // P2-5: connection refused (os error 61) must NOT match os error 6.
    expect(
      isPtyExhaustedError(
        new HerdrCoreRpcError({
          code: -32000,
          kind: "io",
          message: "connection refused (os error 61)",
        }),
      ),
    ).toBe(false);
    // Ordinary disk ENOSPC on non-PTY route maps to HERDR_CORE_UNAVAILABLE, not pty_exhausted.
    const nonPtyMapped = mapRpcError(
      Object.assign(new Error("write failed: no space left on device"), {
        code: "ENOSPC",
      }),
    );
    expect(nonPtyMapped.code).not.toBe(PTY_EXHAUSTED_CODE);
    const ptyMapped = mapRpcError(
      new HerdrCoreRpcError({
        code: -32000,
        kind: "spawn_failed",
        message: "openpty failed (os error 6)",
      }),
      {
        allowPtyExhausted: true,
        ptyUsage: { used: 430, max: 511, reserve: 102 },
      },
    );
    expect(ptyMapped.status).toBe(503);
    expect(ptyMapped.code).toBe(PTY_EXHAUSTED_CODE);

    // P2-7: probeHerdrCoreFast inherits injected loginShellEnv once settled.
    const loginPromise = Promise.resolve({
      HC_SOCKET: "/Users/alice/custom-login/default.sock",
      HC_SESSION: "login-sess",
    });
    const bridge = new HerdrCoreLocalBridge({
      detectorDeps: {
        platform: "darwin",
        env: { HOME: "/Users/alice" },
        homeDir: "/Users/alice",
        loginShellEnv: loginPromise,
        isSocket: (p) => p === "/Users/alice/custom-login/default.sock",
        readFile: () => null,
      },
    });
    await loginPromise;
    await new Promise((r) => setTimeout(r, 10));
    const fast = probeHerdrCoreFast({
      platform: "darwin",
      env: { HOME: "/Users/alice" },
      homeDir: "/Users/alice",
      loginShellEnv: loginPromise,
      isSocket: (p) => p === "/Users/alice/custom-login/default.sock",
      readFile: () => null,
    });
    expect(fast.socketPath).toBe("/Users/alice/custom-login/default.sock");
    expect(fast.session).toBe("login-sess");
    expect(fast.running).toBe(true);
    await bridge.stop();

    // P2-8: Oversized (>64 KiB) and malformed TOML both return {} cleanly,
    // including invalid arrays (`x = [,]`) and duplicate `[client]` headers.
    const oversized = `session = "huge"\n# ${"a".repeat(64 * 1024 + 10)}`;
    expect(parseHerdrCoreConfigToml(oversized)).toEqual({});
    expect(parseHerdrCoreConfigToml('session = "ok"\n[broken\n')).toEqual({});
    expect(parseHerdrCoreConfigToml("session = unquoted_bad\n")).toEqual({});
    expect(parseHerdrCoreConfigToml('session = "a"\nsession = "b"\n')).toEqual(
      {},
    );
    expect(parseHerdrCoreConfigToml('session = "a"\nx = [,]\n')).toEqual({});
    expect(parseHerdrCoreConfigToml('session = "a"\nx = [1,,2]\n')).toEqual({});
    expect(
      parseHerdrCoreConfigToml(
        '[client]\nsession = "a"\n[client]\nsocket = "/tmp/a.sock"\n',
      ),
    ).toEqual({});

    // P2-8: Async fast discovery reads config.toml without sync main-thread I/O.
    const cfgHome = mkdtempSync(path.join(os.tmpdir(), "hc-fast-async-"));
    tempDirs.push(cfgHome);
    const cfgDir = path.join(cfgHome, ".config", "herdr-core");
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(
      path.join(cfgDir, "config.toml"),
      '[client]\nsession = "async-fast"\n',
    );
    const fastAsync = await probeHerdrCoreFastAsync({
      platform: "darwin",
      env: { HOME: cfgHome },
      homeDir: cfgHome,
      isSocket: () => false,
    });
    expect(fastAsync.session).toBe("async-fast");

    // P2-7: Typed disk ENOSPC on POST /terminals must NOT map to pty_exhausted.
    const diskEnospc = Object.assign(
      new Error("ENOSPC: no space left on device, write 'test.log'"),
      { code: "ENOSPC", path: "test.log" },
    );
    expect(isPtyExhaustedError(diskEnospc)).toBe(false);
    expect(mapRpcError(diskEnospc, { allowPtyExhausted: true }).code).not.toBe(
      PTY_EXHAUSTED_CODE,
    );
    const ptmxEnospc = Object.assign(
      new Error("ENOSPC: no space left on device, open '/dev/ptmx'"),
      { code: "ENOSPC", path: "/dev/ptmx" },
    );
    expect(isPtyExhaustedError(ptmxEnospc)).toBe(true);
  });

  it("R2 P1-1, P1-2, P1-3: rejects uncertain/post-restart-only holders, incomplete status, and restarts 0-holder core into Aqua", async () => {
    // P1-1: Missing startTime continuity fingerprint is NEVER signaled.
    const signaled: number[] = [];
    const missingFingerprintCount = await handoffRetiredHoldersVerified(
      [{ pid: 1001, terminals: 1 }],
      {
        selfPid: 9999,
        selfUid: 501,
        inspectProcess: async () => ({
          uid: 501,
          startTime: "Fri Dec 25 00:00:00 2026",
          comm: "herdr-core",
        }),
        signalHup: (pid) => signaled.push(pid),
      },
    );
    expect(missingFingerprintCount).toBe(0);
    expect(signaled).toEqual([]);

    // P1-1: Post-restart-only PID or holder missing pre-restart fingerprint gets 0 handoffs.
    let restarted1 = false;
    let handoffCalls1 = 0;
    const p11Repairer = new HerdrCoreSessionRepairer({
      platform: "darwin",
      verifyAttempts: 2,
      detect: async () =>
        restarted1
          ? {
              status: {
                gui: true,
                manager_name: "Aqua",
                retired_ssh_holders: 2,
              },
              hostManagerName: "Aqua",
              hostIsGui: true,
              coreConfirmed: true,
              retiredHolders: [
                {
                  pid: 6101,
                  instance: "inst-a",
                  terminals: 1,
                  startTime: "Fri Dec 25 00:00:00 2026",
                }, // lacked pre-restart fingerprint
                {
                  pid: 6102,
                  instance: "inst-b",
                  terminals: 1,
                  startTime: "Fri Dec 25 00:00:01 2026",
                }, // appeared only AFTER restart
              ],
            }
          : {
              status: {
                gui: false,
                manager_name: "Background",
                retired_ssh_holders: 1,
              },
              hostManagerName: "Aqua",
              hostIsGui: true,
              coreConfirmed: true,
              retiredHolders: [{ pid: 6101, instance: "inst-a", terminals: 1 }],
            },
      restart: async () => {
        restarted1 = true;
      },
      handoff: async (targets) => {
        handoffCalls1 += 1;
        return targets.length;
      },
    });
    const p11Res = await p11Repairer.repair({});
    expect(handoffCalls1).toBe(0);
    expect(p11Res.repaired).toBe(false);
    expect(p11Res.reason).toBe("holders_remaining");

    // P1-1 tail: Background holder with active terminal lacking continuity fingerprint
    // -> restart -> authoritative post-restart status returns gui=true and holders=[] (0 retired):
    // MUST still send 0 SIGHUPs and return repaired: false (never claim full recovery).
    let restarted1b = false;
    let handoffCalls1b = 0;
    const p11TailRepairer = new HerdrCoreSessionRepairer({
      platform: "darwin",
      verifyAttempts: 2,
      detect: async () =>
        restarted1b
          ? {
              status: {
                gui: true,
                manager_name: "Aqua",
                retired_ssh_holders: 0,
              },
              hostManagerName: "Aqua",
              hostIsGui: true,
              coreConfirmed: true,
              holdersUnconfirmed: false,
              retiredHolders: [],
            }
          : {
              status: {
                gui: false,
                manager_name: "Background",
                retired_ssh_holders: 1,
              },
              hostManagerName: "Aqua",
              hostIsGui: true,
              coreConfirmed: true,
              holdersUnconfirmed: false,
              liveTerminals: 1,
              retiredHolders: [
                { pid: 6201, instance: "bg-unverified", terminals: 1 },
              ],
            },
      restart: async () => {
        restarted1b = true;
      },
      handoff: async (targets) => {
        handoffCalls1b += 1;
        return targets.length;
      },
    });
    const p11TailRes = await p11TailRepairer.repair({});
    expect(handoffCalls1b).toBe(0);
    expect(p11TailRes.repaired).toBe(false);
    expect(p11TailRes.reason).toBe("unverified_holders_skipped");
    expect(p11TailRes.login_session).toEqual({
      gui: true,
      manager_name: "Aqua",
      retired_ssh_holders: 0,
    });

    // P1-2: Incomplete post-restart status omitting holders (`{"live": 1}`) never produces repaired: true.
    let restarted2 = false;
    const p12Repairer = new HerdrCoreSessionRepairer({
      platform: "darwin",
      verifyAttempts: 2,
      detect: async () =>
        restarted2
          ? {
              status: {
                gui: true,
                manager_name: "Aqua",
                retired_ssh_holders: 0,
              },
              hostManagerName: "Aqua",
              hostIsGui: true,
              coreConfirmed: true,
              holdersUnconfirmed: true,
              liveTerminals: 1,
              retiredHolders: [],
            }
          : {
              status: {
                gui: false,
                manager_name: "Background",
                retired_ssh_holders: 1,
              },
              hostManagerName: "Aqua",
              hostIsGui: true,
              coreConfirmed: true,
              liveTerminals: 1,
              retiredHolders: [
                {
                  pid: 7101,
                  instance: "bg-1",
                  terminals: 1,
                  startTime: "Fri Dec 25 00:00:00 2026",
                },
              ],
            },
      restart: async () => {
        restarted2 = true;
      },
    });
    const p12Res = await p12Repairer.repair({});
    expect(p12Res.repaired).toBe(false);
    expect(p12Res.reason).toBe("verification_failed");
    expect(p12Res.login_session).toBeUndefined();

    // P1-3: Zero-holder core stopped by server.restart is explicitly started in Aqua
    // via startServer (`hc server start`) and confirmed over delayed polls.
    let phase3 = 0; // 0=Background(0 holders), 1=stopped(ENOENT), 2=Aqua(0 holders)
    let startCalls = 0;
    let pollCount = 0;
    const makeZeroHolderTransport = () => {
      const c2s = new PassThrough();
      const s2c = new PassThrough();
      let buf = "";
      c2s.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        let nl = buf.indexOf("\n");
        while (nl !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line) {
            const req = JSON.parse(line) as { id: number; method: string };
            if (req.method === "hello") {
              s2c.write(
                `${JSON.stringify({
                  jsonrpc: "2.0",
                  id: req.id,
                  result: { login_session: { gui: phase3 === 2 } },
                })}\n`,
              );
            } else if (req.method === "server.status") {
              s2c.write(
                `${JSON.stringify({
                  jsonrpc: "2.0",
                  id: req.id,
                  result: { live: 0, holders: [] },
                })}\n`,
              );
            } else if (req.method === "server.restart") {
              phase3 = 1; // Real hc 0.1.21 stops 0-holder core and unlinks socket!
              s2c.write(
                `${JSON.stringify({
                  jsonrpc: "2.0",
                  id: req.id,
                  result: { stopped: true },
                })}\n`,
              );
            }
          }
          nl = buf.indexOf("\n");
        }
      });
      return {
        readable: s2c,
        writable: c2s,
        close: () => {
          c2s.end();
          s2c.end();
        },
      };
    };

    const p13Repairer = new HerdrCoreSessionRepairer({
      platform: "darwin",
      verifyAttempts: 12,
      verifyIntervalMs: 5,
      queryManagerName: async () => "Aqua",
      socketExists: () => phase3 !== 1,
      startServer: async () => {
        startCalls += 1;
        // Simulate delayed core startup (~3 polls of ENOENT before Aqua socket binds).
        setTimeout(() => {
          phase3 = 2;
        }, 15);
      },
    });
    const p13Res = await p13Repairer.repair({
      binaryPath: "/usr/local/bin/hc",
      socketPath: "/tmp/fake-zero-holder.sock",
      connectTransport: async () => {
        pollCount += 1;
        if (phase3 === 1) {
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        }
        return makeZeroHolderTransport();
      },
    });
    expect(startCalls).toBe(1);
    expect(pollCount).toBeGreaterThan(2);
    expect(p13Res.repaired).toBe(true);
    expect(p13Res.login_session).toEqual({
      gui: true,
      manager_name: "Aqua",
      retired_ssh_holders: 0,
    });
  });

  it("R2 P1-4: Desktop SSE orders snapshot before live events even when CLOSE arrives during slow snapshot, and never credits partial lines", async () => {
    const clientToServer = new PassThrough();
    const serverToClient = new PassThrough();
    const decoder = new FrameDecoder();
    const receivedCredits: number[] = [];
    let framed = false;
    let handshakeBuf = Buffer.alloc(0);

    const ev11 = `${JSON.stringify({
      jsonrpc: "2.0",
      method: "event",
      params: {
        seq: 11,
        terminal: "t2",
        type: "created",
        data: {
          address: "t2",
          state: "live",
          cwd: "/tmp",
          argv: ["zsh"],
          labels: {},
          cols: 80,
          rows: 24,
          created_ms: 2,
        },
      },
    })}\n`;
    const ev12 = `${JSON.stringify({
      jsonrpc: "2.0",
      method: "event",
      params: {
        seq: 12,
        terminal: "t2",
        type: "turn",
        data: { turn: 1, state: "working" },
      },
    })}\n`;
    const ev13 = `${JSON.stringify({
      jsonrpc: "2.0",
      method: "event",
      params: {
        seq: 13,
        terminal: "t2",
        type: "status",
        data: { status: { state: "idle" } },
      },
    })}\n`;

    clientToServer.on("data", (chunk: Buffer) => {
      if (!framed) {
        handshakeBuf = Buffer.concat([handshakeBuf, chunk]);
        const nl = handshakeBuf.indexOf(0x0a);
        if (nl === -1) return;
        const req = JSON.parse(
          handshakeBuf.subarray(0, nl).toString("utf8"),
        ) as { id: number };
        framed = true;
        serverToClient.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: req.id,
            result: { framed: true, generation: 1 },
          })}\n`,
        );
        const rest = handshakeBuf.subarray(nl + 1);
        for (const f of decoder.push(rest)) handleFrame(f);
        return;
      }
      for (const f of decoder.push(chunk)) handleFrame(f);
    });

    function handleFrame(frame: {
      channel: number;
      kind: number;
      payload: Buffer;
    }) {
      if (frame.channel === 0 && frame.kind === FrameKind.DATA) {
        const req = JSON.parse(frame.payload.toString("utf8")) as {
          id: number;
          method: string;
        };
        if (req.method === "events.subscribe") {
          const reply = Buffer.from(
            JSON.stringify({
              jsonrpc: "2.0",
              id: req.id,
              result: {
                channel: 9,
                seq: 10,
                terminals: [
                  {
                    address: "t1",
                    state: "live",
                    cwd: "/tmp",
                    argv: ["zsh"],
                    labels: {},
                    cols: 80,
                    rows: 24,
                    created_ms: 1,
                  },
                ],
              },
            }),
            "utf8",
          );
          serverToClient.write(encodeFrame(0, FrameKind.DATA, reply));
          // Send live events + CLOSE while snapshot readScreen is still delayed (120ms)!
          setTimeout(() => {
            serverToClient.write(
              encodeFrame(9, FrameKind.DATA, Buffer.from(ev11 + ev12, "utf8")),
            );
          }, 10);
          setTimeout(() => {
            serverToClient.write(
              encodeFrame(9, FrameKind.DATA, Buffer.from(ev13, "utf8")),
            );
            serverToClient.write(
              encodeFrame(9, FrameKind.CLOSE, Buffer.alloc(0)),
            );
          }, 40);
        }
      } else if (frame.channel === 9 && frame.kind === FrameKind.CREDIT) {
        receivedCredits.push(frame.payload.readUInt32LE(0));
      }
    }

    const writtenChunks: string[] = [];
    const req = Object.assign(new EventEmitter(), { setTimeout: vi.fn() });
    const res = Object.assign(new EventEmitter(), {
      setTimeout: vi.fn(),
      writeHead: vi.fn(),
      flushHeaders: vi.fn(),
      write: vi.fn((chunk: string) => {
        writtenChunks.push(chunk);
        return true;
      }),
      end: vi.fn(),
      writableLength: 0,
      writableEnded: false,
      destroyed: false,
      headersSent: false,
    });
    const evaluator = new PaneHealthEvaluator({ homeDir: "/nonexistent" });
    await handleHerdrCoreEventsSse({
      req: req as never,
      res: res as never,
      target: {
        connectTransport: async () => ({
          readable: serverToClient,
          writable: clientToServer,
          close: () => {
            clientToServer.end();
            serverToClient.end();
          },
        }),
      },
      query: new URLSearchParams(),
      extraHeaders: {},
      activeSessions: new Set(),
      paneHealth: evaluator,
      readScreen: async (addr) => {
        if (addr === "t1") {
          await new Promise((r) => setTimeout(r, 120));
        }
        return "ok\n";
      },
      validateIdentifier: (raw) => (typeof raw === "string" ? raw : null),
      writeError: vi.fn(),
    });
    await new Promise((r) => setTimeout(r, 60));

    const combined = writtenChunks.join("");
    const ids = [...combined.matchAll(/^id: (\d+)$/gmu)].map((m) =>
      Number(m[1]),
    );
    expect(ids).toEqual([10, 11, 12, 13]);

    // Second check: split 126-byte line -> first 30 bytes MUST issue 0 credit.
    const c2s2 = new PassThrough();
    const s2c2 = new PassThrough();
    const dec2 = new FrameDecoder();
    const splitCredits: number[] = [];
    let framed2 = false;
    let hs2 = Buffer.alloc(0);
    const fullLine = Buffer.from(
      `${JSON.stringify({
        jsonrpc: "2.0",
        method: "event",
        params: {
          seq: 20,
          terminal: "t9",
          type: "title",
          data: { title: "split-line-credit-check-padding-1234567890" },
        },
      })}\n`,
      "utf8",
    );
    let sendSecondHalf: (() => void) | undefined;

    c2s2.on("data", (chunk: Buffer) => {
      if (!framed2) {
        hs2 = Buffer.concat([hs2, chunk]);
        const nl = hs2.indexOf(0x0a);
        if (nl === -1) return;
        const req2 = JSON.parse(hs2.subarray(0, nl).toString("utf8")) as {
          id: number;
        };
        framed2 = true;
        s2c2.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: req2.id,
            result: { framed: true, generation: 1 },
          })}\n`,
        );
        for (const f of dec2.push(hs2.subarray(nl + 1))) handle2(f);
        return;
      }
      for (const f of dec2.push(chunk)) handle2(f);
    });
    function handle2(frame: {
      channel: number;
      kind: number;
      payload: Buffer;
    }) {
      if (frame.channel === 0 && frame.kind === FrameKind.DATA) {
        const req2 = JSON.parse(frame.payload.toString("utf8")) as {
          id: number;
          method: string;
        };
        if (req2.method === "events.subscribe") {
          s2c2.write(
            encodeFrame(
              0,
              FrameKind.DATA,
              Buffer.from(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: req2.id,
                  result: { channel: 4, seq: 19, terminals: [] },
                }),
                "utf8",
              ),
            ),
          );
          setTimeout(() => {
            s2c2.write(
              encodeFrame(4, FrameKind.DATA, fullLine.subarray(0, 30)),
            );
            sendSecondHalf = () => {
              s2c2.write(encodeFrame(4, FrameKind.DATA, fullLine.subarray(30)));
              s2c2.write(encodeFrame(4, FrameKind.CLOSE, Buffer.alloc(0)));
            };
          }, 10);
        }
      } else if (frame.channel === 4 && frame.kind === FrameKind.CREDIT) {
        splitCredits.push(frame.payload.readUInt32LE(0));
      }
    }

    const req2 = Object.assign(new EventEmitter(), { setTimeout: vi.fn() });
    const res2 = Object.assign(new EventEmitter(), {
      setTimeout: vi.fn(),
      writeHead: vi.fn(),
      flushHeaders: vi.fn(),
      write: vi.fn(() => true),
      end: vi.fn(),
      writableLength: 0,
      writableEnded: false,
      destroyed: false,
      headersSent: false,
    });
    await handleHerdrCoreEventsSse({
      req: req2 as never,
      res: res2 as never,
      target: {
        connectTransport: async () => ({
          readable: s2c2,
          writable: c2s2,
          close: () => {
            c2s2.end();
            s2c2.end();
          },
        }),
      },
      query: new URLSearchParams(),
      extraHeaders: {},
      activeSessions: new Set(),
      validateIdentifier: (raw) => (typeof raw === "string" ? raw : null),
      writeError: vi.fn(),
    });
    await new Promise((r) => setTimeout(r, 35));
    // Partial 30-byte prefix MUST NOT have been credited yet!
    expect(splitCredits).toEqual([]);
    sendSecondHalf?.();
    await new Promise((r) => setTimeout(r, 35));
    expect(splitCredits).toEqual([fullLine.length]);
  });

  it("R2 P2-3, P2-6, P2-9: rejects symlinked transcripts asynchronously, redacts JSON secret fields, and keeps /machines blocked_count in parity", async () => {
    // P2-3: Symlinked transcript must NOT be followed.
    const home = mkdtempSync(path.join(os.tmpdir(), "hc-symlink-transcript-"));
    tempDirs.push(home);
    const cwd = path.join(home, "repo");
    const sid = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
    const secretFile = path.join(home, "target.jsonl");
    writeFileSync(
      secretFile,
      '{"type":"error","message":"Weekly usage limit reached; resets at 2026-12-26T00:00:00Z"}\n',
    );
    const projDir = path.join(
      home,
      ".claude",
      "projects",
      cwd.replace(/[^a-zA-Z0-9]/gu, "-"),
    );
    mkdirSync(projDir, { recursive: true });
    symlinkSync(secretFile, path.join(projDir, `${sid}.jsonl`));

    const evaluator = new PaneHealthEvaluator({ homeDir: home });
    const evalRes = await evaluator.evaluate({
      address: "t-sym",
      state: "live",
      cwd,
      argv: ["claude", "--session-id", sid],
      labels: {},
      cols: 80,
      rows: 24,
      created_ms: 100,
    });
    expect(evalRes.health.kind).toBe("ok");

    // P2-9: Structured JSON secret fields must NEVER leak into health.message.
    const jsonLine =
      '{"password":"sampleMarker","api_key":"secretVal99","message":"usage limit reached"}';
    const redacted = redactHealthMessage(jsonLine);
    expect(redacted).not.toContain("sampleMarker");
    expect(redacted).not.toContain("secretVal99");
    expect(redacted).toContain("usage limit reached");
    const classified = classifyPaneHealthText(jsonLine);
    expect(classified.kind).toBe("usage_limit");
    expect(classified.message).not.toContain("sampleMarker");
    expect(classified.message).not.toContain("secretVal99");

    // P2-6: Standalone GET /machines counts cleared stale blocked pane as 0 without extra screen reads.
    let readCalls = 0;
    const staleTerm: HerdrCoreTerminal = {
      address: "t-stale",
      state: "live",
      cwd: "/tmp",
      argv: ["zsh"],
      labels: {},
      cols: 80,
      rows: 24,
      created_ms: 500,
      turn: 1,
      status_ms: 1000,
      status: { state: "blocked", msg: "stale" },
      foreground: { pid: 100, name: "zsh" },
    };
    const bridge = new HerdrCoreLocalBridge({
      dialTargetOverride: () => ({
        connectTransport: async () => {
          const c2s = new PassThrough();
          const s2c = new PassThrough();
          let buf = "";
          c2s.on("data", (chunk: Buffer) => {
            buf += chunk.toString("utf8");
            let nl = buf.indexOf("\n");
            while (nl !== -1) {
              const line = buf.slice(0, nl).trim();
              buf = buf.slice(nl + 1);
              if (line) {
                const req = JSON.parse(line) as { id: number; method: string };
                let result: unknown = {};
                if (req.method === "terminal.list") {
                  result = {
                    terminals: [staleTerm],
                    machines: [{ name: "local", state: "connected" }],
                    hidden_finished: 0,
                  };
                } else if (req.method === "terminal.read") {
                  readCalls += 1;
                  result = { text: "user@mac repo % \n", complete: true };
                } else if (req.method === "machine.list") {
                  result = {
                    machines: [{ name: "local", state: "connected" }],
                  };
                }
                s2c.write(
                  `${JSON.stringify({ jsonrpc: "2.0", id: req.id, result })}\n`,
                );
              }
              nl = buf.indexOf("\n");
            }
          });
          return {
            readable: s2c,
            writable: c2s,
            close: () => {
              c2s.end();
              s2c.end();
            },
          };
        },
      }),
    });
    const port = await bridge.start();
    try {
      const headers = { authorization: `Bearer ${bridge.token()}` };
      // First populate cache via GET /terminals (clears stale blocked -> idle).
      const listRes = await fetch(
        `http://127.0.0.1:${port}/herdr-core/terminals`,
        { headers },
      );
      expect(listRes.status).toBe(200);
      const listBody = (await listRes.json()) as {
        terminals: HerdrCoreTerminal[];
      };
      expect(listBody.terminals[0]?.status?.state).toBe("idle");
      expect(readCalls).toBe(1);

      // GET /machines must report blocked_count: 0 with ZERO extra screen reads.
      const machRes = await fetch(
        `http://127.0.0.1:${port}/herdr-core/machines`,
        { headers },
      );
      expect(machRes.status).toBe(200);
      const machBody = (await machRes.json()) as {
        machines: Array<{ name: string; blocked_count?: number }>;
      };
      expect(machBody.machines[0]?.blocked_count).toBe(0);
      expect(readCalls).toBe(1);
    } finally {
      await bridge.stop();
    }
  });
});
