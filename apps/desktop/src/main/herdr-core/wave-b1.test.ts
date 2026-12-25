import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";

import {
  detectHerdrCore,
  parseHerdrCoreConfigToml,
  resolveHerdrCoreSession,
  resolveHerdrCoreSocketPath,
} from "./detector.js";
import { HerdrCoreLocalBridge } from "./local-bridge.js";
import {
  applyPaneHealthToTerminal,
  FEATURE_HERDR_CORE_PANE_HEALTH_V1,
  PaneHealthEvaluator,
} from "./pane-health.js";
import {
  encodeFrame,
  FrameDecoder,
  FrameKind,
  HerdrCoreRpcError,
} from "./protocol.js";
import {
  computePtyReserve,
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
    let nowMs = 1_700_000_000_000;
    let hostIsGui = false;
    let coreIsGui = false;
    let restarts = 0;
    let handoffs = 0;
    let releaseRestart: (() => void) | undefined;

    const repairer = new HerdrCoreSessionRepairer({
      platform: "darwin",
      now: () => nowMs,
      cooldownMs: 60_000,
      detect: async () => ({
        status: {
          gui: coreIsGui,
          manager_name: coreIsGui ? "Aqua" : "Background",
          retired_ssh_holders: coreIsGui ? 0 : 2,
        },
        hostManagerName: hostIsGui ? "Aqua" : "Background",
        hostIsGui,
        retiredHolderPids: coreIsGui ? [] : [3001, 3002],
      }),
      restart: async () => {
        restarts += 1;
        await new Promise<void>((resolve) => {
          releaseRestart = resolve;
        });
        coreIsGui = true;
      },
      handoff: async (pids) => {
        handoffs += 1;
        return pids.length;
      },
    });

    // Headless Background host refuses fail-closed without restarting.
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

    // Within 60s cooldown -> 429 refusal.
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
          retiredHolderPids: [],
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
      isPtyExhaustedError(Object.assign(new Error("fail"), { code: "ENOSPC" })),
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
