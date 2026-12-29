import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { afterEach, describe, expect, it, vi } from "vitest";

import * as detectorModule from "./detector.js";
import { HerdrCoreLocalBridge } from "./local-bridge.js";
import type { HerdrCoreDialTarget } from "./protocol.js";
import type { HerdrCoreTerminal } from "./types.js";

const bridges: HerdrCoreLocalBridge[] = [];
const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createFakeRpcTarget(options: {
  readonly getTerminal: () => HerdrCoreTerminal;
  readonly onSend?: (terminal: string, text: string) => void;
  readonly onList?: () => void;
}): () => HerdrCoreDialTarget {
  return () => ({
    connectTransport: async () => {
      const c2s = new PassThrough();
      const s2c = new PassThrough();
      let buf = "";
      c2s.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        for (;;) {
          const idx = buf.indexOf("\n");
          if (idx === -1) break;
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line) as {
            id: number;
            method: string;
            params?: Record<string, unknown>;
          };
          if (msg.method === "hello") {
            s2c.write(
              `${JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  core: { id: "c1", name: "fake" },
                  features: [],
                  framed: false,
                  generation: 1,
                  version: "0.1.21",
                },
              })}\n`,
            );
          } else if (msg.method === "terminal.get") {
            s2c.write(
              `${JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: options.getTerminal(),
              })}\n`,
            );
          } else if (msg.method === "terminal.list") {
            options.onList?.();
            s2c.write(
              `${JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: { terminals: [options.getTerminal()] },
              })}\n`,
            );
          } else if (msg.method === "terminal.send") {
            options.onSend?.(
              typeof msg.params?.terminal === "string"
                ? msg.params.terminal
                : "",
              typeof msg.params?.text === "string" ? msg.params.text : "",
            );
            s2c.write(
              `${JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: { ok: true },
              })}\n`,
            );
          }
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
  });
}

const realSetTimeout = globalThis.setTimeout;
const realDateNow = Date.now;

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = realDateNow() + timeoutMs;
  while (!predicate()) {
    if (realDateNow() >= deadline) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise<void>((resolve) => realSetTimeout(resolve, 5));
  }
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const bridge of bridges.splice(0)) {
    await bridge.stop().catch(() => undefined);
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("HerdrCoreLocalBridge idle UX v3 tick short-circuit (#2817)", () => {
  it("runs zero background timers, zero FS probes, zero config reads, and zero env merges while idle over 24 hours", async () => {
    vi.useFakeTimers();
    const stateDir = createTempDir("linger-idle-tick-state-");
    const homeDir = createTempDir("linger-idle-tick-home-");

    const isSocket = vi.fn(() => false);
    const exists = vi.fn(() => false);
    const readFile = vi.fn(() => null);
    const readFileAsync = vi.fn(async () => null);
    const probeSpy = vi.spyOn(detectorModule, "probeHerdrCoreFastAsync");
    const mergeEnvSpy = vi.spyOn(detectorModule, "mergeHerdrCoreLoginShellEnv");

    const bridge = new HerdrCoreLocalBridge({
      uxStateDir: stateDir,
      uxHomeDir: homeDir,
      uxTickIntervalMs: 3_000,
      detectorDeps: {
        platform: process.platform,
        homeDir,
        env: { HOME: homeDir, XDG_CONFIG_HOME: homeDir },
        resolvedLoginShellEnv: { PATH: "/custom/herdr/bin" },
        isSocket,
        exists,
        readFile,
        readFileAsync,
      },
    });
    bridges.push(bridge);

    await bridge.start();
    expect(vi.getTimerCount()).toBe(0);

    // Simulate a full 24 hours (28,800 x 3s intervals) with no active UX v3 work.
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1_000);

    expect(vi.getTimerCount()).toBe(0);
    expect(probeSpy).not.toHaveBeenCalled();
    expect(mergeEnvSpy).not.toHaveBeenCalled();
    expect(isSocket).not.toHaveBeenCalled();
    expect(exists).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
    expect(readFileAsync).not.toHaveBeenCalled();
  });

  it("stays idle with zero timers when persisted state contains only completed sends/resumes and sleep disabled", async () => {
    vi.useFakeTimers();
    const stateDir = createTempDir("linger-idle-completed-state-");
    const homeDir = createTempDir("linger-idle-completed-home-");

    writeFileSync(
      path.join(stateDir, "sleep-settings.json"),
      JSON.stringify({
        auto_sleep_enabled: false,
        pty_emergency_archive_enabled: false,
        idle_timeout_seconds: 1800,
        rest_shell_timeout_seconds: 3600,
      }),
    );
    writeFileSync(
      path.join(stateDir, "scheduled-sends.json"),
      JSON.stringify([
        {
          id: "ss-done-1",
          address: "t1",
          text: "already delivered",
          scheduled_for: "2026-12-27T00:00:00.000Z",
          next_check_at: "2026-12-27T00:00:00.000Z",
          status: "sent",
          attempts: 1,
          created_at: "2026-12-27T00:00:00.000Z",
          last_checked_at: "2026-12-27T00:00:03.000Z",
        },
      ]),
    );
    writeFileSync(
      path.join(stateDir, "scheduled-resumes.json"),
      JSON.stringify([
        {
          address: "t1",
          resume_cmd: "continue",
          resume_at: "2026-12-27T00:05:00.000Z",
          status: "resumed",
          created_at: "2026-12-27T00:00:00.000Z",
          last_fired_at: "2026-12-27T00:05:00.000Z",
        },
      ]),
    );

    const isSocket = vi.fn(() => false);
    const readFileAsync = vi.fn(async () => null);
    const probeSpy = vi.spyOn(detectorModule, "probeHerdrCoreFastAsync");

    const bridge = new HerdrCoreLocalBridge({
      uxStateDir: stateDir,
      uxHomeDir: homeDir,
      uxTickIntervalMs: 3_000,
      detectorDeps: {
        platform: process.platform,
        homeDir,
        env: { HOME: homeDir, XDG_CONFIG_HOME: homeDir },
        isSocket,
        readFileAsync,
      },
    });
    bridges.push(bridge);

    await bridge.start();
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(60 * 60 * 1_000);
    expect(probeSpy).not.toHaveBeenCalled();
    expect(isSocket).not.toHaveBeenCalled();
    expect(readFileAsync).not.toHaveBeenCalled();
  });

  it("short-circuits future scheduled sends until due, dispatches on time, then returns cleanly to zero timers and zero FS I/O", async () => {
    vi.useFakeTimers();
    const stateDir = createTempDir("linger-sched-send-cycle-");
    let fakeNowMs = Date.parse("2026-12-28T00:00:00.000Z");
    const sent: { terminal: string; text: string }[] = [];
    const dialCalls = vi.fn();

    const baseTarget = createFakeRpcTarget({
      getTerminal: () => ({
        address: "t1",
        state: "live",
        argv: ["claude"],
        cols: 80,
        rows: 24,
        cwd: stateDir,
        title: "Idle Cycle",
        created_ms: fakeNowMs - 60_000,
        status_ms: fakeNowMs - 60_000,
        labels: {},
        status: { state: "idle", app: "claude" },
      }),
      onSend: (terminal, text) => sent.push({ terminal, text }),
    });

    const bridge = new HerdrCoreLocalBridge({
      uxStateDir: stateDir,
      uxHomeDir: stateDir,
      uxTickIntervalMs: 3_000,
      uxNow: () => fakeNowMs,
      dialTargetOverride: () => {
        dialCalls();
        return baseTarget();
      },
    });
    bridges.push(bridge);

    await bridge.start();
    expect(vi.getTimerCount()).toBe(0);

    // Schedule a send 60s in the future -> timer arms, but ticks before scheduled_for perform 0 dial/FS probes.
    await bridge.uxV3().putScheduledSend({
      id: "future-1",
      address: "t1",
      text: "run tests",
      scheduled_for: new Date(fakeNowMs + 60_000).toISOString(),
    });
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(dialCalls).not.toHaveBeenCalled();
    expect(sent).toHaveLength(0);

    // Advance logical clock past scheduled_for -> next tick dispatches and auto-disarms timer.
    fakeNowMs += 60_000;
    await vi.advanceTimersByTimeAsync(3_000);
    await waitUntil(() => sent.length === 1 && vi.getTimerCount() === 0);

    expect(sent).toEqual([{ terminal: "t1", text: "run tests" }]);
    expect(dialCalls).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    // Further time elapses with zero dial/FS activity.
    fakeNowMs += 600_000;
    await vi.advanceTimersByTimeAsync(600_000);
    expect(dialCalls).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears the timer immediately when pending scheduled sends or resumes are deleted", async () => {
    vi.useFakeTimers();
    const stateDir = createTempDir("linger-sched-delete-");
    const fakeNowMs = Date.parse("2026-12-28T00:00:00.000Z");
    const probeSpy = vi.spyOn(detectorModule, "probeHerdrCoreFastAsync");

    const bridge = new HerdrCoreLocalBridge({
      uxStateDir: stateDir,
      uxHomeDir: stateDir,
      uxTickIntervalMs: 3_000,
      uxNow: () => fakeNowMs,
      detectorDeps: {
        platform: process.platform,
        homeDir: stateDir,
        env: { HOME: stateDir, XDG_CONFIG_HOME: stateDir },
        isSocket: () => false,
        readFileAsync: async () => null,
      },
    });
    bridges.push(bridge);

    await bridge.start();
    expect(vi.getTimerCount()).toBe(0);

    await bridge.uxV3().putScheduledSend({
      id: "cancel-me",
      address: "t1",
      text: "never send",
      scheduled_for: new Date(fakeNowMs + 60_000).toISOString(),
    });
    expect(vi.getTimerCount()).toBe(1);

    await bridge.uxV3().deleteScheduledSend("cancel-me");
    expect(vi.getTimerCount()).toBe(0);

    await bridge.uxV3().scheduleResume({
      address: "t1",
      resume_cmd: "continue",
      reset_at: new Date(fakeNowMs + 60_000).toISOString(),
    });
    expect(vi.getTimerCount()).toBe(1);

    await bridge.uxV3().deleteScheduledResume("t1");
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(probeSpy).not.toHaveBeenCalled();
  });

  it("activates ticks for auto_sleep and pty_emergency_archive guards and returns cleanly to zero FS I/O when disabled", async () => {
    vi.useFakeTimers();
    const stateDir = createTempDir("linger-sleep-toggle-");
    let fakeNowMs = Date.parse("2026-12-28T00:00:00.000Z");
    const sent: { terminal: string; text: string }[] = [];
    const listCalls = vi.fn();
    const dialCalls = vi.fn();

    const baseTarget = createFakeRpcTarget({
      getTerminal: () => ({
        address: "t1",
        state: "live",
        argv: ["claude"],
        cols: 80,
        rows: 24,
        cwd: stateDir,
        title: "Sleep Guard Test",
        created_ms: fakeNowMs - 2 * 3600_000,
        status_ms: fakeNowMs - 2 * 3600_000,
        labels: { "herdr.space": "ws-1" },
        status: { state: "idle", app: "claude" },
      }),
      onSend: (terminal, text) => sent.push({ terminal, text }),
      onList: () => listCalls(),
    });

    const bridge = new HerdrCoreLocalBridge({
      uxStateDir: stateDir,
      uxHomeDir: stateDir,
      uxTickIntervalMs: 3_000,
      uxNow: () => fakeNowMs,
      dialTargetOverride: () => {
        dialCalls();
        return baseTarget();
      },
      ptyUsageDeps: {
        platform: "linux",
        readFileText: (filePath) =>
          filePath.endsWith("/max") ? "4096\n" : "10\n",
      },
    });
    bridges.push(bridge);

    await bridge.start();
    expect(vi.getTimerCount()).toBe(0);

    // Enable auto_sleep -> timer activates and puts the idle pane to sleep on the next tick.
    await bridge.uxV3().updateSleepSettings({
      auto_sleep_enabled: true,
      idle_timeout_seconds: 300,
    });
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(3_000);
    await waitUntil(() => bridge.uxV3().isSleeping("t1") && sent.length === 1);
    expect(bridge.uxV3().isSleeping("t1")).toBe(true);
    expect(sent).toEqual([{ terminal: "t1", text: "/exit" }]);
    const callsAfterAutoSleep = dialCalls.mock.calls.length;
    expect(callsAfterAutoSleep).toBeGreaterThanOrEqual(1);

    // Disable auto_sleep -> timer immediately stops and further time triggers 0 calls.
    await bridge.uxV3().updateSleepSettings({ auto_sleep_enabled: false });
    expect(vi.getTimerCount()).toBe(0);

    fakeNowMs += 300_000;
    await vi.advanceTimersByTimeAsync(300_000);
    expect(dialCalls).toHaveBeenCalledTimes(callsAfterAutoSleep);

    // Enable pty_emergency_archive -> timer activates and runs tick; disabling clears timer again.
    await bridge
      .uxV3()
      .updateSleepSettings({ pty_emergency_archive_enabled: true });
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(3_000);
    await waitUntil(() => dialCalls.mock.calls.length > callsAfterAutoSleep);
    expect(dialCalls.mock.calls.length).toBeGreaterThan(callsAfterAutoSleep);
    const callsAfterPtyGuard = dialCalls.mock.calls.length;

    await bridge
      .uxV3()
      .updateSleepSettings({ pty_emergency_archive_enabled: false });
    expect(vi.getTimerCount()).toBe(0);

    fakeNowMs += 300_000;
    await vi.advanceTimersByTimeAsync(300_000);
    expect(dialCalls).toHaveBeenCalledTimes(callsAfterPtyGuard);
  });

  it("wakes up automatically on start() for persisted active work and picks up out-of-band config.toml edits when active", async () => {
    vi.useFakeTimers();
    const stateDir = createTempDir("linger-persisted-work-state-");
    const homeDir = createTempDir("linger-persisted-work-home-");
    const configDir = path.join(homeDir, "herdr-core");
    mkdirSync(configDir, { recursive: true });
    const configPath = path.join(configDir, "config.toml");

    const checkedSockets: string[] = [];
    const isSocket = vi.fn((candidate: string) => {
      checkedSockets.push(candidate);
      return false;
    });

    // 1. Start idle, edit config.toml out-of-band, verify 0 reads while idle,
    // then activate a due task and confirm the tick reads the updated config.toml socket path.
    const bridge1 = new HerdrCoreLocalBridge({
      uxStateDir: stateDir,
      uxHomeDir: homeDir,
      uxTickIntervalMs: 3_000,
      detectorDeps: {
        platform: "linux",
        homeDir,
        env: { HOME: homeDir, XDG_CONFIG_HOME: homeDir },
        isSocket,
      },
    });
    bridges.push(bridge1);

    await bridge1.start();
    expect(vi.getTimerCount()).toBe(0);

    const outOfBandSocket = path.join(stateDir, "custom-oob.sock");
    writeFileSync(configPath, `[client]\nsocket = "${outOfBandSocket}"\n`);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(isSocket).not.toHaveBeenCalled();

    await bridge1.uxV3().putScheduledSend({
      id: "persisted-send-1",
      address: "t1",
      text: "ping after oob config",
    });
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(3_000);
    await waitUntil(() => checkedSockets.includes(outOfBandSocket));
    expect(checkedSockets).toContain(outOfBandSocket);

    await bridge1.stop();
    expect(vi.getTimerCount()).toBe(0);

    // 2. Restart a new bridge instance pointing at the same stateDir: persisted pending send must auto-arm on start().
    checkedSockets.length = 0;
    const bridge2 = new HerdrCoreLocalBridge({
      uxStateDir: stateDir,
      uxHomeDir: homeDir,
      uxTickIntervalMs: 3_000,
      detectorDeps: {
        platform: "linux",
        homeDir,
        env: { HOME: homeDir, XDG_CONFIG_HOME: homeDir },
        isSocket,
      },
    });
    bridges.push(bridge2);

    await bridge2.start();
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(3_000);
    await waitUntil(() => checkedSockets.includes(outOfBandSocket));
    expect(checkedSockets).toContain(outOfBandSocket);

    await bridge2.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears active timers on stop() with zero post-stop execution and keeps idle resume ticks off", async () => {
    vi.useFakeTimers();
    const stateDir = createTempDir("linger-stop-and-resume-");
    const pm = new EventEmitter();
    const isSocket = vi.fn(() => false);
    const readFileAsync = vi.fn(async () => null);
    const probeSpy = vi.spyOn(detectorModule, "probeHerdrCoreFastAsync");

    const bridge = new HerdrCoreLocalBridge({
      uxStateDir: stateDir,
      uxHomeDir: stateDir,
      uxTickIntervalMs: 3_000,
      powerMonitor: pm,
      detectorDeps: {
        platform: process.platform,
        homeDir: stateDir,
        env: { HOME: stateDir, XDG_CONFIG_HOME: stateDir },
        isExecutable: () => false,
        isSocket,
        readFileAsync,
      },
    });
    bridges.push(bridge);

    await bridge.start();
    expect(vi.getTimerCount()).toBe(0);

    // OS resume while idle runs its one-shot detect() without arming a background UX tick interval.
    pm.emit("resume");
    await waitUntil(() => isSocket.mock.calls.length > 0);
    expect(vi.getTimerCount()).toBe(0);
    const probesAfterResume = probeSpy.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(probeSpy).toHaveBeenCalledTimes(probesAfterResume);

    // Activate work, verify ticks run, then stop() and assert 0 post-stop execution.
    await bridge.uxV3().updateSleepSettings({ auto_sleep_enabled: true });
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(3_000);
    await waitUntil(() => probeSpy.mock.calls.length > probesAfterResume);
    const probesBeforeStop = probeSpy.mock.calls.length;
    expect(probesBeforeStop).toBeGreaterThan(probesAfterResume);

    await bridge.stop();
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(probeSpy).toHaveBeenCalledTimes(probesBeforeStop);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("executes HTTP scheduled-send, scheduled-resume, and delete endpoints end-to-end and returns to idle zero-probe state", async () => {
    const stateDir = createTempDir("linger-http-resume-cycle-");
    let fakeNowMs = Date.parse("2026-12-28T00:00:00.000Z");
    const sent: { terminal: string; text: string }[] = [];
    const dialCalls = vi.fn();

    const baseTarget = createFakeRpcTarget({
      getTerminal: () => ({
        address: "t1",
        state: "live",
        argv: ["claude"],
        cols: 80,
        rows: 24,
        cwd: stateDir,
        title: "Resume Cycle",
        created_ms: fakeNowMs - 60_000,
        status_ms: fakeNowMs - 60_000,
        labels: {},
        status: { state: "idle", app: "claude" },
      }),
      onSend: (terminal, text) => sent.push({ terminal, text }),
    });

    const bridge = new HerdrCoreLocalBridge({
      uxStateDir: stateDir,
      uxHomeDir: stateDir,
      uxTickIntervalMs: 25,
      uxNow: () => fakeNowMs,
      dialTargetOverride: () => {
        dialCalls();
        return baseTarget();
      },
    });
    bridges.push(bridge);

    const port = await bridge.start();
    // Idle real-timer window: zero background probes.
    await new Promise<void>((resolve) => realSetTimeout(resolve, 90));
    expect(dialCalls).not.toHaveBeenCalled();

    const headers = {
      Authorization: `Bearer ${bridge.token()}`,
      "Content-Type": "application/json",
    };

    // Enqueue and cancel a scheduled send via HTTP -> stays at 0 dial calls.
    const putRes = await fetch(
      `http://127.0.0.1:${port}/herdr-core/scheduled-send`,
      {
        method: "PUT",
        headers,
        body: JSON.stringify({
          id: "http-cancel-1",
          address: "t1",
          text: "cancel before due",
          scheduled_for: new Date(fakeNowMs + 60_000).toISOString(),
        }),
      },
    );
    expect(putRes.status).toBe(200);
    const delRes = await fetch(
      `http://127.0.0.1:${port}/herdr-core/scheduled-send?id=http-cancel-1`,
      { method: "DELETE", headers },
    );
    expect(delRes.status).toBe(200);
    await new Promise<void>((resolve) => realSetTimeout(resolve, 80));
    expect(dialCalls).not.toHaveBeenCalled();

    // Schedule a resume via HTTP for reset_at = now + 60s (fires at +90s with 30s buffer).
    const res = await fetch(
      `http://127.0.0.1:${port}/herdr-core/schedule-resume`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          address: "t1",
          resume_cmd: "continue",
          reset_at: new Date(fakeNowMs + 60_000).toISOString(),
        }),
      },
    );
    expect(res.status).toBe(200);

    // Before reset_at + 30s buffer, ticks short-circuit with 0 dial calls.
    await new Promise<void>((resolve) => realSetTimeout(resolve, 90));
    expect(dialCalls).not.toHaveBeenCalled();

    // Advance logical clock past reset_at + 30s buffer -> fires once and returns to idle.
    fakeNowMs += 95_000;
    await waitUntil(() => sent.some((s) => s.text === "continue"));

    expect(sent).toEqual([{ terminal: "t1", text: "continue" }]);
    const callsAfterResume = dialCalls.mock.calls.length;
    expect(callsAfterResume).toBe(1);

    // Further real ticks must remain idle (0 additional dial calls).
    await new Promise<void>((resolve) => realSetTimeout(resolve, 100));
    expect(dialCalls).toHaveBeenCalledTimes(callsAfterResume);
  });

  it("does not let a stalled lifecycle-1 tick block lifecycle-2 ticks after stop() -> start()", async () => {
    vi.useFakeTimers();
    const stateDir = createTempDir("linger-stale-tick-restart-");
    let releaseStaleProbe: (() => void) | undefined;
    let probeCount = 0;

    const readFileAsync = vi.fn(async () => {
      probeCount += 1;
      if (probeCount === 1) {
        await new Promise<void>((resolve) => {
          releaseStaleProbe = resolve;
        });
      }
      return null;
    });

    const bridge = new HerdrCoreLocalBridge({
      uxStateDir: stateDir,
      uxHomeDir: stateDir,
      uxTickIntervalMs: 3_000,
      detectorDeps: {
        platform: process.platform,
        homeDir: stateDir,
        env: { HOME: stateDir, XDG_CONFIG_HOME: stateDir },
        isSocket: () => false,
        readFileAsync,
      },
    });
    bridges.push(bridge);

    await bridge.start();
    await bridge.uxV3().updateSleepSettings({ auto_sleep_enabled: true });
    expect(vi.getTimerCount()).toBe(1);

    // Start lifecycle-1 tick and stall it inside readFileAsync.
    await vi.advanceTimersByTimeAsync(3_000);
    await waitUntil(() => probeCount === 1 && releaseStaleProbe !== undefined);
    expect(probeCount).toBe(1);
    expect(releaseStaleProbe).toBeDefined();

    // Stop and restart while lifecycle-1 tick is still suspended.
    await bridge.stop();
    expect(vi.getTimerCount()).toBe(0);

    await bridge.start();
    // Persisted sleep-settings.json (auto_sleep_enabled: true) re-arms timer on restart.
    expect(vi.getTimerCount()).toBe(1);

    // Lifecycle-2 tick must execute immediately on its interval without being blocked by lifecycle-1.
    await vi.advanceTimersByTimeAsync(3_000);
    await waitUntil(() => probeCount === 2);
    expect(probeCount).toBe(2);

    // Release the stale lifecycle-1 probe and confirm lifecycle-2 continues cleanly.
    releaseStaleProbe?.();
    await vi.advanceTimersByTimeAsync(3_000);
    await waitUntil(() => probeCount === 3);
    expect(probeCount).toBe(3);
  });

  it("short-circuits ticks during the 60s resume anti-bounce window and dispatches once elapsed", async () => {
    vi.useFakeTimers();
    const stateDir = createTempDir("linger-resume-antibounce-");
    let fakeNowMs = Date.parse("2026-12-28T00:00:00.000Z");
    const sent: { terminal: string; text: string }[] = [];
    const dialCalls = vi.fn();

    const baseTarget = createFakeRpcTarget({
      getTerminal: () => ({
        address: "t1",
        state: "live",
        argv: ["claude"],
        cols: 80,
        rows: 24,
        cwd: stateDir,
        title: "Anti-Bounce Test",
        created_ms: fakeNowMs - 60_000,
        status_ms: fakeNowMs - 60_000,
        labels: {},
        status: { state: "idle", app: "claude" },
      }),
      onSend: (terminal, text) => sent.push({ terminal, text }),
    });

    const bridge = new HerdrCoreLocalBridge({
      uxStateDir: stateDir,
      uxHomeDir: stateDir,
      uxTickIntervalMs: 3_000,
      uxNow: () => fakeNowMs,
      dialTargetOverride: () => {
        dialCalls();
        return baseTarget();
      },
    });
    bridges.push(bridge);

    await bridge.start();
    expect(vi.getTimerCount()).toBe(0);

    // First resume fires immediately once due and disarms timer.
    await bridge.uxV3().scheduleResume({
      address: "t1",
      resume_cmd: "continue-1",
      reset_at: new Date(fakeNowMs - 60_000).toISOString(),
    });
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(3_000);
    await waitUntil(() => sent.length === 1 && vi.getTimerCount() === 0);
    expect(dialCalls).toHaveBeenCalledTimes(1);

    // Re-scheduling within 60s arms the timer but short-circuits dial/FS probes until anti-bounce expires.
    fakeNowMs += 10_000;
    await bridge.uxV3().scheduleResume({
      address: "t1",
      resume_cmd: "continue-2",
      reset_at: new Date(fakeNowMs - 60_000).toISOString(),
    });
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(dialCalls).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(1);

    // Once past 60s since first fire, next tick fires and disarms timer cleanly.
    fakeNowMs += 55_000;
    await vi.advanceTimersByTimeAsync(3_000);
    await waitUntil(() => sent.length === 2 && vi.getTimerCount() === 0);
    expect(sent[1]).toEqual({ terminal: "t1", text: "continue-2" });
    expect(dialCalls).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ignores unparseable resume_at entries and performs zero real-FS probes while idle", async () => {
    vi.useFakeTimers();
    const stateDir = createTempDir("linger-corrupt-resume-state-");
    const homeDir = createTempDir("linger-corrupt-resume-home-");

    writeFileSync(
      path.join(stateDir, "scheduled-resumes.json"),
      JSON.stringify([
        {
          address: "t1",
          resume_cmd: "continue",
          resume_at: "not-a-valid-timestamp",
          status: "scheduled",
          created_at: "2026-12-27T00:00:00.000Z",
        },
      ]),
    );

    const probeSpy = vi.spyOn(detectorModule, "probeHerdrCoreFastAsync");
    const mergeEnvSpy = vi.spyOn(detectorModule, "mergeHerdrCoreLoginShellEnv");

    // Uses default real-FS detector callbacks (no isSocket/readFile mocks).
    const bridge = new HerdrCoreLocalBridge({
      uxStateDir: stateDir,
      uxHomeDir: homeDir,
      uxTickIntervalMs: 3_000,
      detectorDeps: {
        platform: process.platform,
        homeDir,
        env: { HOME: homeDir, XDG_CONFIG_HOME: homeDir },
        resolvedLoginShellEnv: { PATH: "/custom/bin" },
      },
    });
    bridges.push(bridge);

    await bridge.start();
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(60 * 60 * 1_000);
    expect(vi.getTimerCount()).toBe(0);
    expect(probeSpy).not.toHaveBeenCalled();
    expect(mergeEnvSpy).not.toHaveBeenCalled();
  });
});
