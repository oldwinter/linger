import { EventEmitter } from "node:events";
import type { SpawnOptions } from "node:child_process";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  BundledPiPrewarmer,
  computePiCompactionThresholds,
  isByokPiModelId,
  isLocalPiModelId,
  type BundledPiChild,
  type BundledPiPrewarmLogger,
  type BundledPiSpawn,
} from "./bundled-pi-prewarm.js";

class FakeChild extends EventEmitter implements BundledPiChild {
  readonly pid: number | undefined;
  readonly killedSignals: (NodeJS.Signals | number | undefined)[] = [];

  constructor(pid: number | undefined = 4321) {
    super();
    this.pid = pid;
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killedSignals.push(signal);
    return true;
  }

  emitClose(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.emit("close", code, signal);
  }

  emitError(error: Error): void {
    this.emit("error", error);
  }
}

interface LogEntry {
  readonly level: "info" | "warn";
  readonly event: string;
  readonly fields: Record<string, unknown>;
}

function createLog(): {
  readonly log: BundledPiPrewarmLogger;
  readonly entries: LogEntry[];
} {
  const entries: LogEntry[] = [];
  return {
    entries,
    log: {
      info: (event, fields) => entries.push({ level: "info", event, fields }),
      warn: (event, fields) => entries.push({ level: "warn", event, fields }),
    },
  };
}

describe("BundledPiPrewarmer", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("resolves pi.exe on win32 and pi on darwin and linux with hardcoded --version", () => {
    const cases: {
      readonly platform: NodeJS.Platform;
      readonly dir: string;
      readonly expected: string;
    }[] = [
      {
        platform: "win32",
        dir: "C:\\Program Files\\Linger\\resources\\cli\\computer-tools",
        expected:
          "C:\\Program Files\\Linger\\resources\\cli\\computer-tools\\bin\\pi.exe",
      },
      {
        platform: "darwin",
        dir: "/Applications/Linger.app/Contents/Resources/cli/computer-tools",
        expected:
          "/Applications/Linger.app/Contents/Resources/cli/computer-tools/bin/pi",
      },
      {
        platform: "linux",
        dir: "/opt/linger/resources/cli/computer-tools",
        expected: "/opt/linger/resources/cli/computer-tools/bin/pi",
      },
    ];

    for (const testCase of cases) {
      const child = new FakeChild();
      const spawn = vi.fn<BundledPiSpawn>(() => child);
      const isRegularFile = vi.fn(() => true);
      const { log, entries } = createLog();

      const prewarmer = new BundledPiPrewarmer({
        computerToolsDir: () => testCase.dir,
        platform: testCase.platform,
        env: { PATH: "/usr/bin" },
        log,
        isRegularFile,
        spawn,
      });

      prewarmer.prewarm("setup:byok");

      expect(isRegularFile).toHaveBeenCalledExactlyOnceWith(testCase.expected);
      expect(spawn).toHaveBeenCalledOnce();
      const [command, args, options] = spawn.mock.calls[0]!;
      expect(command).toBe(testCase.expected);
      expect(args).toEqual(["--version"]);
      expect(options).toMatchObject({
        stdio: "ignore",
        windowsHide: true,
        shell: false,
      });
      expect(entries).toEqual([
        {
          level: "info",
          event: "pi_prewarm.started",
          fields: { reason: "setup:byok", platform: testCase.platform },
        },
      ]);

      child.emitClose(0, null);
      expect(entries[1]).toEqual({
        level: "info",
        event: "pi_prewarm.completed",
        fields: { reason: "setup:byok", elapsed_ms: expect.any(Number) },
      });
    }
  });

  it("sanitizes ELECTRON_RUN_AS_NODE, NODE_PATH, and NODE_OPTIONS without mutating source env", () => {
    const child = new FakeChild();
    const spawn = vi.fn<BundledPiSpawn>(() => child);
    const sourceEnv: NodeJS.ProcessEnv = {
      PATH: "C:\\Windows\\System32",
      ELECTRON_RUN_AS_NODE: "1",
      Node_Options: "--inspect=9229",
      NODE_PATH: "C:\\bad\\modules",
      HOME: "C:\\Users\\alice",
    };

    const prewarmer = new BundledPiPrewarmer({
      computerToolsDir: "C:\\Linger\\resources\\cli\\computer-tools",
      platform: "win32",
      env: sourceEnv,
      isRegularFile: () => true,
      spawn,
    });

    prewarmer.prewarm("settings:local");

    const options: SpawnOptions = spawn.mock.calls[0]![2];
    expect(options.env).toEqual({
      PATH: "C:\\Windows\\System32",
      HOME: "C:\\Users\\alice",
    });
    expect(sourceEnv.ELECTRON_RUN_AS_NODE).toBe("1");
    expect(sourceEnv.Node_Options).toBe("--inspect=9229");
    expect(sourceEnv.NODE_PATH).toBe("C:\\bad\\modules");
    child.emitClose(0, null);
  });

  it("deduplicates concurrent calls and never retries after completion, failure, or missing binary", () => {
    // 1. Concurrent + post-completion deduplication.
    const child = new FakeChild();
    const spawn = vi.fn<BundledPiSpawn>(() => child);
    const completed = new BundledPiPrewarmer({
      computerToolsDir: "/tools",
      platform: "darwin",
      isRegularFile: () => true,
      spawn,
    });
    completed.prewarm("setup:local");
    completed.prewarm("setup:byok");
    expect(spawn).toHaveBeenCalledTimes(1);
    child.emitClose(0, null);
    completed.prewarm("settings:byok");
    expect(spawn).toHaveBeenCalledTimes(1);

    // 2. Post-failure deduplication.
    const failingChild = new FakeChild();
    const failSpawn = vi.fn<BundledPiSpawn>(() => failingChild);
    const failed = new BundledPiPrewarmer({
      computerToolsDir: "/tools",
      platform: "darwin",
      isRegularFile: () => true,
      spawn: failSpawn,
    });
    failed.prewarm("setup:pi");
    failingChild.emitClose(1, null);
    failed.prewarm("settings:pi");
    expect(failSpawn).toHaveBeenCalledTimes(1);

    // 3. Missing binary settles once without re-probing or spawning.
    const isRegularFile = vi.fn(() => false);
    const missingSpawn = vi.fn<BundledPiSpawn>();
    const missing = new BundledPiPrewarmer({
      computerToolsDir: "/dev/no-tools",
      platform: "linux",
      isRegularFile,
      spawn: missingSpawn,
    });
    missing.prewarm("setup:local");
    missing.prewarm("setup:byok");
    expect(isRegularFile).toHaveBeenCalledTimes(1);
    expect(missingSpawn).not.toHaveBeenCalled();
  });

  it("terminates a timed-out Windows process tree via taskkill and falls back to child.kill on error", () => {
    vi.useFakeTimers();
    const child = new FakeChild(9876);
    const taskkill = new FakeChild(1111);
    const spawn = vi
      .fn<BundledPiSpawn>()
      .mockReturnValueOnce(child)
      .mockReturnValueOnce(taskkill);
    const { log, entries } = createLog();

    const prewarmer = new BundledPiPrewarmer({
      computerToolsDir: "C:\\Linger\\resources\\cli\\computer-tools",
      platform: "win32",
      env: {},
      timeoutMs: 1_000,
      log,
      isRegularFile: () => true,
      spawn,
    });

    prewarmer.prewarm("setup:byok");
    vi.advanceTimersByTime(1_000);

    expect(spawn).toHaveBeenCalledTimes(2);
    expect(spawn).toHaveBeenNthCalledWith(
      2,
      "C:\\Windows\\System32\\taskkill.exe",
      ["/PID", "9876", "/T", "/F"],
      {
        stdio: "ignore",
        windowsHide: true,
        shell: false,
      },
    );

    // Fallback when taskkill itself emits an error.
    taskkill.emitError(new Error("spawn taskkill ENOENT"));
    expect(child.killedSignals).toEqual([undefined]);

    child.emitClose(1, null);
    expect(entries).toContainEqual({
      level: "warn",
      event: "pi_prewarm.failed",
      fields: {
        reason: "setup:byok",
        elapsed_ms: 1_000,
        timed_out: true,
        code: 1,
      },
    });
  });

  it("falls back to direct child.kill() when Windows taskkill exits non-zero, and skips it on code 0", () => {
    vi.useFakeTimers();

    // Non-zero exit code (e.g. 128) while child is still alive triggers direct child.kill().
    for (const exitCode of [1, 128]) {
      const child = new FakeChild(4100 + exitCode);
      const taskkill = new FakeChild(5100 + exitCode);
      const spawn = vi
        .fn<BundledPiSpawn>()
        .mockReturnValueOnce(child)
        .mockReturnValueOnce(taskkill);
      const prewarmer = new BundledPiPrewarmer({
        computerToolsDir: "C:\\tools",
        platform: "win32",
        timeoutMs: 500,
        isRegularFile: () => true,
        spawn,
      });
      prewarmer.prewarm("setup:byok");
      vi.advanceTimersByTime(500);
      expect(child.killedSignals).toEqual([]);

      taskkill.emitClose(exitCode, null);
      expect(child.killedSignals).toEqual([undefined]);
      child.emitClose(1, null);
    }

    // Exit code 0 does not call direct child.kill().
    const okChild = new FakeChild(4200);
    const okTaskkill = new FakeChild(5200);
    const okSpawn = vi
      .fn<BundledPiSpawn>()
      .mockReturnValueOnce(okChild)
      .mockReturnValueOnce(okTaskkill);
    const okPrewarmer = new BundledPiPrewarmer({
      computerToolsDir: "C:\\tools",
      platform: "win32",
      timeoutMs: 500,
      isRegularFile: () => true,
      spawn: okSpawn,
    });
    okPrewarmer.prewarm("setup:local");
    vi.advanceTimersByTime(500);
    okTaskkill.emitClose(0, null);
    expect(okChild.killedSignals).toEqual([]);
    okChild.emitClose(0, null);
  });

  it("resolves Windows System32 taskkill.exe from SystemRoot, WINDIR, or default and falls back on invalid PID", () => {
    vi.useFakeTimers();

    const envCases: {
      readonly env: NodeJS.ProcessEnv;
      readonly expectedCommand: string;
    }[] = [
      {
        env: { WINDIR: "E:\\Other", systemroot: "  D:\\Win  " },
        expectedCommand: "D:\\Win\\System32\\taskkill.exe",
      },
      {
        env: { SystemRoot: "   ", windir: " E:\\Windows " },
        expectedCommand: "E:\\Windows\\System32\\taskkill.exe",
      },
      {
        env: {},
        expectedCommand: "C:\\Windows\\System32\\taskkill.exe",
      },
    ];

    for (const testCase of envCases) {
      const child = new FakeChild(6123);
      const taskkill = new FakeChild(6124);
      const spawn = vi
        .fn<BundledPiSpawn>()
        .mockReturnValueOnce(child)
        .mockReturnValueOnce(taskkill);
      const prewarmer = new BundledPiPrewarmer({
        computerToolsDir: "C:\\tools",
        platform: "win32",
        env: testCase.env,
        timeoutMs: 500,
        isRegularFile: () => true,
        spawn,
      });

      prewarmer.prewarm("setup:byok");
      vi.advanceTimersByTime(500);
      expect(spawn).toHaveBeenNthCalledWith(
        2,
        testCase.expectedCommand,
        ["/PID", "6123", "/T", "/F"],
        { stdio: "ignore", windowsHide: true, shell: false },
      );
      taskkill.emitClose(0, null);
      child.emitClose(1, null);
    }

    // Invalid PID falls back directly to child.kill() without spawning taskkill.exe.
    const badPidChild = new FakeChild(-1);
    const badPidSpawn = vi.fn<BundledPiSpawn>(() => badPidChild);
    const badPidPrewarmer = new BundledPiPrewarmer({
      computerToolsDir: "C:\\tools",
      platform: "win32",
      env: { SystemRoot: "D:\\Win" },
      timeoutMs: 500,
      isRegularFile: () => true,
      spawn: badPidSpawn,
    });
    badPidPrewarmer.prewarm("setup:local");
    vi.advanceTimersByTime(500);
    expect(badPidSpawn).toHaveBeenCalledTimes(1);
    expect(badPidChild.killedSignals).toEqual([undefined]);
    badPidChild.emitClose(1, null);
  });

  it("escalates SIGTERM to SIGKILL on POSIX timeout and clears escalation when child exits promptly", () => {
    vi.useFakeTimers();
    const stubborn = new FakeChild(2222);
    const { log, entries } = createLog();
    const prewarmer = new BundledPiPrewarmer({
      computerToolsDir: "/tools",
      platform: "darwin",
      timeoutMs: 500,
      log,
      isRegularFile: () => true,
      spawn: () => stubborn,
    });

    prewarmer.prewarm("setup:local");
    vi.advanceTimersByTime(500);
    expect(stubborn.killedSignals).toEqual(["SIGTERM"]);

    vi.advanceTimersByTime(1_999);
    expect(stubborn.killedSignals).toEqual(["SIGTERM"]);

    vi.advanceTimersByTime(1);
    expect(stubborn.killedSignals).toEqual(["SIGTERM", "SIGKILL"]);

    stubborn.emitClose(null, "SIGKILL");
    expect(entries).toContainEqual({
      level: "warn",
      event: "pi_prewarm.failed",
      fields: {
        reason: "setup:local",
        elapsed_ms: 2_500,
        timed_out: true,
        signal: "SIGKILL",
      },
    });

    // When a POSIX child exits after SIGTERM, SIGKILL is never sent.
    const cooperative = new FakeChild(3333);
    const second = new BundledPiPrewarmer({
      computerToolsDir: "/tools",
      platform: "linux",
      timeoutMs: 500,
      isRegularFile: () => true,
      spawn: () => cooperative,
    });
    second.prewarm("settings:local");
    vi.advanceTimersByTime(500);
    expect(cooperative.killedSignals).toEqual(["SIGTERM"]);
    cooperative.emitClose(null, "SIGTERM");
    vi.advanceTimersByTime(5_000);
    expect(cooperative.killedSignals).toEqual(["SIGTERM"]);
  });

  it("aborts in-flight prewarm on stop(), bounds waiting by stopWaitMs, and ignores future calls", async () => {
    vi.useFakeTimers();
    const child = new FakeChild(5555);
    const taskkill = new FakeChild(5556);
    const spawn = vi
      .fn<BundledPiSpawn>()
      .mockReturnValueOnce(child)
      .mockReturnValueOnce(taskkill);
    const { log, entries } = createLog();

    const prewarmer = new BundledPiPrewarmer({
      computerToolsDir: "C:\\tools",
      platform: "win32",
      env: {},
      stopWaitMs: 250,
      log,
      isRegularFile: () => true,
      spawn,
    });

    prewarmer.prewarm("setup:byok");
    const stopping = prewarmer.stop();
    expect(spawn).toHaveBeenNthCalledWith(
      2,
      "C:\\Windows\\System32\\taskkill.exe",
      ["/PID", "5555", "/T", "/F"],
      { stdio: "ignore", windowsHide: true, shell: false },
    );

    // Child never closes before stopWaitMs; stop() falls back to direct child.kill()
    // and resolves cleanly anyway.
    await vi.advanceTimersByTimeAsync(250);
    await stopping;
    expect(child.killedSignals).toEqual([undefined]);

    // Late close must not log a second terminal event.
    child.emitClose(1, null);
    expect(
      entries.filter((entry) => entry.event === "pi_prewarm.aborted"),
    ).toHaveLength(1);
    expect(
      entries.filter((entry) => entry.event === "pi_prewarm.failed"),
    ).toHaveLength(0);

    // Subsequent calls after stop() are completely ignored.
    prewarmer.prewarm("settings:byok");
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it("calls direct child.kill() on Windows stopWaitMs timeout even after a prior timeoutMs already started taskkill", async () => {
    vi.useFakeTimers();
    const child = new FakeChild(7100);
    const taskkill = new FakeChild(7101);
    const spawn = vi
      .fn<BundledPiSpawn>()
      .mockReturnValueOnce(child)
      .mockReturnValueOnce(taskkill);
    const prewarmer = new BundledPiPrewarmer({
      computerToolsDir: "C:\\tools",
      platform: "win32",
      timeoutMs: 1_000,
      stopWaitMs: 300,
      isRegularFile: () => true,
      spawn,
    });

    prewarmer.prewarm("setup:local");
    vi.advanceTimersByTime(1_000);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(child.killedSignals).toEqual([]);

    // taskkill is still pending when stop() is called and hits stopWaitMs.
    const stopping = prewarmer.stop();
    await vi.advanceTimersByTimeAsync(300);
    await stopping;
    expect(child.killedSignals).toEqual([undefined]);
  });

  it("preserves POSIX SIGKILL escalation and in-flight stop() tracking when error fires with a live PID", async () => {
    vi.useFakeTimers();
    const child = new FakeChild(8888);
    const { log, entries } = createLog();
    const prewarmer = new BundledPiPrewarmer({
      computerToolsDir: "/tools",
      platform: "darwin",
      timeoutMs: 45_000,
      stopWaitMs: 2_500,
      log,
      isRegularFile: () => true,
      spawn: () => child,
    });

    prewarmer.prewarm("setup:pi");
    child.emitError(new Error("kill EPERM"));

    // Immediate SIGTERM, run stays in-flight (not finished yet).
    expect(child.killedSignals).toEqual(["SIGTERM"]);
    expect(
      entries.filter((entry) => entry.event === "pi_prewarm.failed"),
    ).toHaveLength(0);

    // After 2 s, POSIX SIGKILL escalation fires.
    vi.advanceTimersByTime(2_000);
    expect(child.killedSignals).toEqual(["SIGTERM", "SIGKILL"]);

    // Once the child finally closes, pi_prewarm.failed logs once with the error.
    child.emitClose(null, "SIGKILL");
    expect(
      entries.filter((entry) => entry.event === "pi_prewarm.failed"),
    ).toEqual([
      {
        level: "warn",
        event: "pi_prewarm.failed",
        fields: {
          reason: "setup:pi",
          elapsed_ms: 2_000,
          timed_out: false,
          signal: "SIGKILL",
          error: "kill EPERM",
        },
      },
    ]);

    // Also verify stop() still waits for a live-PID errored child until close.
    const child2 = new FakeChild(8889);
    const log2 = createLog();
    const second = new BundledPiPrewarmer({
      computerToolsDir: "/tools",
      platform: "linux",
      stopWaitMs: 2_500,
      log: log2.log,
      isRegularFile: () => true,
      spawn: () => child2,
    });
    second.prewarm("settings:local");
    child2.emitError(new Error("stream error"));
    expect(child2.killedSignals).toEqual(["SIGTERM"]);
    let stopped = false;
    const stopPromise = second.stop().then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(stopped).toBe(false);
    child2.emitClose(null, "SIGTERM");
    await stopPromise;
    expect(stopped).toBe(true);
    expect(
      log2.entries.filter((entry) => entry.event === "pi_prewarm.aborted"),
    ).toHaveLength(1);
  });

  it("resolves stop() promptly when an aborted POSIX child exits before stopWaitMs", async () => {
    vi.useFakeTimers();
    const child = new FakeChild(6666);
    const { log, entries } = createLog();
    const prewarmer = new BundledPiPrewarmer({
      computerToolsDir: "/tools",
      platform: "darwin",
      stopWaitMs: 2_500,
      log,
      isRegularFile: () => true,
      spawn: () => child,
    });

    prewarmer.prewarm("setup:local");
    let resolved = false;
    const stopping = prewarmer.stop().then(() => {
      resolved = true;
    });

    expect(child.killedSignals).toEqual(["SIGTERM"]);
    await vi.advanceTimersByTimeAsync(25);
    expect(resolved).toBe(false);

    child.emitClose(null, "SIGTERM");
    await stopping;
    expect(resolved).toBe(true);
    expect(entries).toContainEqual({
      level: "info",
      event: "pi_prewarm.aborted",
      fields: { reason: "setup:local", elapsed_ms: 25 },
    });

    // SIGKILL timer was cleared on exit.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(child.killedSignals).toEqual(["SIGTERM"]);
  });

  it("ignores prewarm calls after stop() when nothing was ever started", async () => {
    const isRegularFile = vi.fn(() => true);
    const spawn = vi.fn<BundledPiSpawn>();
    const prewarmer = new BundledPiPrewarmer({
      computerToolsDir: "/tools",
      platform: "darwin",
      isRegularFile,
      spawn,
    });

    await prewarmer.stop();
    prewarmer.prewarm("setup:local");

    expect(isRegularFile).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  it("never throws or rejects on ENOENT, synchronous spawn errors, or non-zero exit", async () => {
    // Async ENOENT error event.
    const enoentChild = new FakeChild(undefined);
    const log1 = createLog();
    const first = new BundledPiPrewarmer({
      computerToolsDir: "/tools",
      platform: "darwin",
      log: log1.log,
      isRegularFile: () => true,
      spawn: () => enoentChild,
    });
    expect(() => first.prewarm("setup:local")).not.toThrow();
    const err = Object.assign(new Error("spawn /tools/bin/pi ENOENT"), {
      code: "ENOENT",
    });
    enoentChild.emitError(err);
    // Node may also emit close right after error; it must be ignored.
    enoentChild.emitClose(null, null);
    expect(
      log1.entries.filter((entry) => entry.event === "pi_prewarm.failed"),
    ).toEqual([
      {
        level: "warn",
        event: "pi_prewarm.failed",
        fields: {
          reason: "setup:local",
          elapsed_ms: expect.any(Number),
          timed_out: false,
          error: "spawn /tools/bin/pi ENOENT",
        },
      },
    ]);
    await expect(first.stop()).resolves.toBeUndefined();

    // Synchronous spawn throw.
    const log2 = createLog();
    const second = new BundledPiPrewarmer({
      computerToolsDir: "/tools",
      platform: "win32",
      log: log2.log,
      isRegularFile: () => true,
      spawn: () => {
        throw new Error("EACCES");
      },
    });
    expect(() => second.prewarm("settings:byok")).not.toThrow();
    expect(log2.entries).toEqual([
      {
        level: "warn",
        event: "pi_prewarm.failed",
        fields: {
          reason: "settings:byok",
          elapsed_ms: expect.any(Number),
          timed_out: false,
          error: "EACCES",
        },
      },
    ]);
    await expect(second.stop()).resolves.toBeUndefined();

    // Non-zero exit code.
    const exitChild = new FakeChild(777);
    const log3 = createLog();
    const third = new BundledPiPrewarmer({
      computerToolsDir: "/tools",
      platform: "linux",
      log: log3.log,
      isRegularFile: () => true,
      spawn: () => exitChild,
    });
    third.prewarm("setup:pi");
    exitChild.emitClose(127, null);
    expect(log3.entries[1]).toEqual({
      level: "warn",
      event: "pi_prewarm.failed",
      fields: {
        reason: "setup:pi",
        elapsed_ms: expect.any(Number),
        timed_out: false,
        code: 127,
      },
    });
  });

  it("strips ambient LINGER_TOOLS_NODE_PATH and Pi warmup/prefill/cache vars and ignores relative toolsNodePath", () => {
    const child = new FakeChild();
    const spawn = vi.fn<BundledPiSpawn>(() => child);
    const { log } = createLog();
    const sourceEnv: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      LINGER_TOOLS_NODE_PATH: "/untrusted/ambient/node",
      LINGER_PI_PREFIX_WARMUP: '{"headers":{"X-Test":"1"}}',
      LINGER_PI_OMLX_WARMUP: "1",
      LINGER_PI_WARMUP_READ_ONLY: "1",
      LINGER_PI_UI_BUDGET: '{"model":"m","field":"reasoning_budget"}',
      LINGER_PI_PREFILL_PROGRESS: '{"stage":"prefilling"}',
      LINGER_PI_OMLX_CACHE_OFF: "1",
      LINGER_PI_OMLX_CACHE_STORE_OFF: "1",
      Linger_Pi_Prefill_Progress: "mixed-case",
      Linger_Pi_Omlx_Cache_Off: "1",
      Linger_Pi_Omlx_Cache_Store_Off: "1",
    };
    const prewarmer = new BundledPiPrewarmer({
      computerToolsDir: "/tools",
      toolsNodePath: () => "relative/node",
      platform: "darwin",
      env: sourceEnv,
      log,
      isRegularFile: () => true,
      spawn,
    });
    prewarmer.prewarm("setup:local");
    expect(spawn).toHaveBeenCalledOnce();
    const [, , options] = spawn.mock.calls[0]!;
    expect(options.env).toEqual({ PATH: "/usr/bin" });
    expect(sourceEnv.LINGER_TOOLS_NODE_PATH).toBe("/untrusted/ambient/node");
    expect(sourceEnv.LINGER_PI_PREFILL_PROGRESS).toBe('{"stage":"prefilling"}');
    expect(sourceEnv.LINGER_PI_OMLX_CACHE_OFF).toBe("1");
    expect(sourceEnv.LINGER_PI_OMLX_CACHE_STORE_OFF).toBe("1");
    child.emitClose(0, null);
  });

  it("matches Go filepath.IsAbs on Windows by rejecting current-drive-rooted paths and accepting drive/UNC paths", () => {
    for (const rejectedPath of [
      "/node.exe",
      "\\node.exe",
      "C:node.exe",
      "relative\\node.exe",
      "\\\\server",
      "//server",
      "\\\\\\share",
      "///share",
      "\\\\server\\",
      "//server/",
    ]) {
      const child = new FakeChild();
      const spawn = vi.fn<BundledPiSpawn>(() => child);
      const prewarmer = new BundledPiPrewarmer({
        computerToolsDir: "C:\\Linger\\tools",
        toolsNodePath: () => rejectedPath,
        platform: "win32",
        env: { PATH: "C:\\Windows\\System32" },
        isRegularFile: () => true,
        spawn,
      });
      prewarmer.prewarm("setup:local");
      expect(spawn).toHaveBeenCalledOnce();
      const [, , options] = spawn.mock.calls[0]!;
      expect(options.env?.LINGER_TOOLS_NODE_PATH, rejectedPath).toBeUndefined();
      child.emitClose(0, null);
    }

    for (const acceptedPath of [
      "C:\\Users\\alice\\.linger\\node\\node.exe",
      "C:/Users/alice/.linger/node/node.exe",
      "\\\\fileserver\\share\\node.exe",
      "//server/share/node.exe",
      "\\\\server/share/node.exe",
      "//server\\share\\node.exe",
    ]) {
      const child = new FakeChild();
      const spawn = vi.fn<BundledPiSpawn>(() => child);
      const prewarmer = new BundledPiPrewarmer({
        computerToolsDir: "C:\\Linger\\tools",
        toolsNodePath: () => acceptedPath,
        platform: "win32",
        env: { PATH: "C:\\Windows\\System32" },
        isRegularFile: () => true,
        spawn,
      });
      prewarmer.prewarm("setup:byok");
      expect(spawn).toHaveBeenCalledOnce();
      const [, , options] = spawn.mock.calls[0]!;
      expect(options.env?.LINGER_TOOLS_NODE_PATH, acceptedPath).toBe(
        acceptedPath,
      );
      child.emitClose(0, null);
    }
  });

  it("injects staged toolsNodePath as LINGER_TOOLS_NODE_PATH when provided (P2-4)", () => {
    const child = new FakeChild();
    const spawn = vi.fn<BundledPiSpawn>(() => child);
    const { log } = createLog();
    const stagedToolsDir =
      "/home/user/.linger/store/runtime/computer-tools/abc";
    const stagedNodePath = "/home/user/.linger/desktop/node/v22.22.2/bin/node";
    const prewarmer = new BundledPiPrewarmer({
      computerToolsDir: () => stagedToolsDir,
      toolsNodePath: () => stagedNodePath,
      platform: "darwin",
      env: { PATH: "/usr/bin", linger_tools_node_path: "/stale/node" },
      log,
      isRegularFile: () => true,
      spawn,
    });
    prewarmer.prewarm("setup:byok");
    expect(spawn).toHaveBeenCalledOnce();
    const [command, , options] = spawn.mock.calls[0]!;
    expect(command).toBe(`${stagedToolsDir}/bin/pi`);
    expect(options.env?.LINGER_TOOLS_NODE_PATH).toBe(stagedNodePath);
    expect(options.env?.linger_tools_node_path).toBeUndefined();
  });
});

describe("computePiCompactionThresholds (local KV-budget compaction TS/Go parity)", () => {
  it("matches Go IsLocalPiCompactionModel and IsByokPiModel across direct, legacy agent/BYOK, extgw-magpie, and cloud IDs", () => {
    const localIds = [
      "localmodels/localmodels-agent",
      "localmodels/localmodels-byok-custom",
      "localmodels-library/localmodels-byok-custom",
      "localmodels-lib-qwen3/qwen3-8b-4bit",
      "localmodels-lib-omlx-qwen35/Qwen3.5-9B-oQ4e",
      "localmodels-lib-omlx-qwen36/Qwen3.6-35B-A3B",
      "localmodels-lib-omlx-qwen36/localmodels-byok-Qwen3.6",
      "localmodels-library/localmodels-lib-gemma/gemma3-12b",
      "localmodels-library/qwen3.5-9b",
      "localmodels-llm/qwen3-8b",
      "local-llama/qwen3.5-9b",
      "llama.cpp/qwen3.gguf",
      "llamacpp/llama-3.1-8b.gguf",
      "omlx/qwen3-coder-30b",
      "omlx/localmodels-byok-Qwen3.6",
      "omlx-local/qwen3.5-9b",
      "o-mlx/qwen3.5-9b",
      "o-mlx-local/qwen3.5-9b",
      "mlx/qwen3.5-9b",
      "mlx-lm/qwen3.5-9b",
      "ollama/qwen3:8b",
      "lmstudio/qwen3-8b",
      "lm-studio/gemma3-12b",
      "local:qwen3-8b",
      "extgw-magpie/omlx/qwen3.5-9b",
      "extgw-magpie/omlx/localmodels-byok-qwen",
      "extgw-magpie/o-mlx/qwen3.5-9b",
      "extgw-magpie/omlx-server/qwen3.5-9b",
      "extgw-magpie/omlx-serve/qwen3.5-9b",
      "extgw-magpie/mlx/qwen3.5-9b",
      "extgw-magpie/mlx-lm/qwen3.5-9b",
      "extgw-magpie/mlx-serve/qwen3.5-9b",
      "extgw-magpie/ollama/llama3",
      "extgw-magpie/lmstudio/qwen3",
      "extgw-magpie/lm-studio/qwen3",
      "extgw-magpie/local-llama/qwen3",
      "extgw-magpie/llama.cpp/qwen3",
      "extgw-magpie/llamacpp/qwen3",
    ];
    for (const localId of localIds) {
      expect(isLocalPiModelId(localId), localId).toBe(true);
      expect(isByokPiModelId(localId), localId).toBe(false);
      const t128 = computePiCompactionThresholds(131_072, {
        modelId: localId,
      });
      expect(t128, localId).toEqual({
        reserveTokens: 98_304,
        keepRecentTokens: 8_192,
      });
      expect(131_072 - t128.reserveTokens, localId).toBe(32_768);
    }

    const byokIds = [
      "localmodels-byok",
      "localmodels-byok/gpt-5.4",
      "localmodels-byok/claude-sonnet-4-6",
      "localmodels-byok-openai/gpt-5.4",
      "localmodels/localmodels-byok",
      "localmodels/localmodels-byok/gpt-5",
      "localmodels-library/localmodels-byok",
      "localmodels-library/localmodels-byok/claude-sonnet-4-6",
    ];
    for (const byokId of byokIds) {
      expect(isByokPiModelId(byokId), byokId).toBe(true);
      expect(isLocalPiModelId(byokId), byokId).toBe(false);
      const t128 = computePiCompactionThresholds(131_072, {
        modelId: byokId,
      });
      expect(t128, byokId).toEqual({
        reserveTokens: 16_384,
        keepRecentTokens: 16_384,
      });
      expect(131_072 - t128.reserveTokens, byokId).toBe(114_688);
    }

    for (const cloudId of [
      "",
      "   ",
      "localmodels-byok-foo",
      "anthropic/claude-sonnet-4",
      "openai/gpt-4o",
      "openrouter/openai/gpt-5",
      "extgw-magpie/anthropic/claude-sonnet-4-5",
      "extgw-magpie/openai/gpt-5.4",
      "localmodels/",
      "localmodels-library/",
      "localmodels-lib-",
      "localmodels-lib-qwen/",
      "omlx/",
      "local:",
      "extgw-magpie/omlx/",
    ]) {
      expect(isByokPiModelId(cloudId), cloudId).toBe(false);
      expect(isLocalPiModelId(cloudId), cloudId).toBe(false);
    }

    // Exact Go/TS parity sweep across windows for legacy local agent vs legacy BYOK.
    for (const row of [
      {
        window: 16_384,
        local: { reserveTokens: 6_144, keepRecentTokens: 2_048 },
        byok: { reserveTokens: 6_144, keepRecentTokens: 2_048 },
      },
      {
        window: 32_768,
        local: { reserveTokens: 12_288, keepRecentTokens: 4_096 },
        byok: { reserveTokens: 8_192, keepRecentTokens: 4_096 },
      },
      {
        window: 49_152,
        local: { reserveTokens: 26_624, keepRecentTokens: 6_144 },
        byok: { reserveTokens: 12_288, keepRecentTokens: 6_144 },
      },
      {
        window: 65_536,
        local: { reserveTokens: 40_960, keepRecentTokens: 6_144 },
        byok: { reserveTokens: 16_384, keepRecentTokens: 8_192 },
      },
      {
        window: 98_304,
        local: { reserveTokens: 69_632, keepRecentTokens: 7_168 },
        byok: { reserveTokens: 16_384, keepRecentTokens: 12_288 },
      },
      {
        window: 131_072,
        local: { reserveTokens: 98_304, keepRecentTokens: 8_192 },
        byok: { reserveTokens: 16_384, keepRecentTokens: 16_384 },
      },
      {
        window: 262_144,
        local: { reserveTokens: 229_376, keepRecentTokens: 8_192 },
        byok: { reserveTokens: 16_384, keepRecentTokens: 20_000 },
      },
    ]) {
      expect(
        computePiCompactionThresholds(row.window, {
          modelId: "localmodels/localmodels-agent",
        }),
      ).toEqual(row.local);
      expect(
        computePiCompactionThresholds(row.window, {
          modelId: "localmodels-library/localmodels-byok",
        }),
      ).toEqual(row.byok);
    }
  });

  it("ramps local compaction smoothly across 32K-64K-96K-128K-256K without a >64K cliff and keeps cloud thresholds unchanged", () => {
    const omlxModel = "localmodels-lib-omlx-qwen36/Qwen3.6-35B-A3B";
    // Local 16K stays on standard curve.
    expect(
      computePiCompactionThresholds(16_384, { modelId: omlxModel }),
    ).toEqual({
      reserveTokens: 6_144,
      keepRecentTokens: 2_048,
    });
    // Local 32K -> trigger at 20K (reserve 12K, keep 4K).
    expect(
      computePiCompactionThresholds(32_768, { modelId: omlxModel }),
    ).toEqual({
      reserveTokens: 12_288,
      keepRecentTokens: 4_096,
    });
    // Local 48K -> trigger at 22K (reserve 26K, keep 6K).
    expect(
      computePiCompactionThresholds(49_152, { modelId: omlxModel }),
    ).toEqual({
      reserveTokens: 26_624,
      keepRecentTokens: 6_144,
    });
    // Local 64K -> trigger at 24K (reserve 40K, keep 6K) instead of 48K.
    expect(
      computePiCompactionThresholds(65_536, { modelId: omlxModel }),
    ).toEqual({
      reserveTokens: 40_960,
      keepRecentTokens: 6_144,
    });
    // Local 64K+1 stays continuous (zero cliff jump).
    expect(
      computePiCompactionThresholds(65_537, { modelId: omlxModel }),
    ).toEqual({
      reserveTokens: 40_961,
      keepRecentTokens: 6_144,
    });
    // Local 96K -> trigger at 28K (reserve 68K, keep 7K).
    expect(
      computePiCompactionThresholds(98_304, { modelId: omlxModel }),
    ).toEqual({
      reserveTokens: 69_632,
      keepRecentTokens: 7_168,
    });
    // Local 128K -> trigger capped at 32K (reserve 96K, keep 8K) instead of 114.7K cliff.
    expect(
      computePiCompactionThresholds(131_072, { modelId: omlxModel }),
    ).toEqual({
      reserveTokens: 98_304,
      keepRecentTokens: 8_192,
    });
    // Local 256K -> trigger remains capped at 32K (reserve 224K, keep 8K).
    expect(
      computePiCompactionThresholds(262_144, { modelId: omlxModel }),
    ).toEqual({
      reserveTokens: 229_376,
      keepRecentTokens: 8_192,
    });
    // Edge inputs (0, negative, NaN, Infinity) return zero safely.
    for (const bad of [0, -1024, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        computePiCompactionThresholds(bad, { modelId: omlxModel }),
      ).toEqual({
        reserveTokens: 0,
        keepRecentTokens: 0,
      });
    }
    // Cloud and BYOK models keep original thresholds across all windows.
    expect(
      computePiCompactionThresholds(65_536, {
        modelId: "anthropic/claude-sonnet",
      }),
    ).toEqual({
      reserveTokens: 16_384,
      keepRecentTokens: 8_192,
    });
    expect(
      computePiCompactionThresholds(131_072, {
        modelId: "localmodels-byok/gpt-5.4",
      }),
    ).toEqual({
      reserveTokens: 16_384,
      keepRecentTokens: 16_384,
    });
    expect(
      computePiCompactionThresholds(200_000, {
        modelId: "openrouter/anthropic/claude-sonnet",
      }),
    ).toEqual({
      reserveTokens: 16_384,
      keepRecentTokens: 20_000,
    });
    expect(
      computePiCompactionThresholds(262_144, {
        modelId: "anthropic/claude-opus-4-6",
      }),
    ).toEqual({
      reserveTokens: 16_384,
      keepRecentTokens: 20_000,
    });
  });
});
