import { EventEmitter } from "node:events";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  HAPTICS_IPC,
  type HapticsStateSnapshot,
} from "../shared/haptics-api.js";
import { ConfigStore } from "./config.js";
import {
  DEFAULT_HAPTICS_IDLE_TIMEOUT_MS,
  HapticsLingerxModule,
  hapticsSequenceInput,
  isValidHapticsSequence,
  registerHapticsIpc,
  type HapticsChildProcessLike,
  type HapticsChildStdinLike,
} from "./haptics-lingerx.js";
import { EventBus, ModuleHost, type Module } from "./modules.js";
import { tempDirectory } from "./test-support.js";

class FakeStdin extends EventEmitter implements HapticsChildStdinLike {
  readonly writes: string[] = [];
  ended = false;
  destroyed = false;
  writable = true;
  failNextWrite = false;

  write(chunk: string): boolean {
    if (this.failNextWrite) {
      this.failNextWrite = false;
      throw new Error("EPIPE");
    }
    this.writes.push(chunk);
    return true;
  }

  end(): void {
    this.ended = true;
    this.writable = false;
  }
}

class FakeChild extends EventEmitter implements HapticsChildProcessLike {
  readonly stdin = new FakeStdin();
  killed = false;
  exitCode: number | null = null;
  readonly killSignals: (NodeJS.Signals | number | undefined)[] = [];

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killed = true;
    this.killSignals.push(signal);
    return true;
  }

  emitExit(
    code: number | null = 0,
    signal: NodeJS.Signals | null = null,
  ): void {
    this.exitCode = code;
    this.emit("exit", code, signal);
  }
}

function createHarness(options?: {
  readonly platform?: NodeJS.Platform;
  readonly helperExists?: boolean;
  readonly initialHapticsMode?: "edc" | "subtle" | "off";
  readonly idleTimeoutMs?: number;
  readonly killGraceMs?: number;
  readonly crashBackoffBaseMs?: number;
  readonly crashBackoffMaxMs?: number;
  readonly healthyUptimeMs?: number;
  readonly now?: () => number;
}) {
  const configFile = path.join(tempDirectory(), "config.json");
  const config = new ConfigStore(configFile);
  if (options?.initialHapticsMode) {
    config.update({ hapticsMode: options.initialHapticsMode });
  }
  const bus = new EventBus();
  const logs: Array<{
    readonly level: string;
    readonly event: string;
    readonly data?: unknown;
  }> = [];
  const log = {
    info: (event: string, data?: unknown) =>
      logs.push({ level: "info", event, data }),
    warn: (event: string, data?: unknown) =>
      logs.push({ level: "warn", event, data }),
    error: (event: string, data?: unknown) =>
      logs.push({ level: "error", event, data }),
  };

  let helperExists = options?.helperExists ?? true;
  const spawned: FakeChild[] = [];
  const spawnSpy = vi.fn(
    (_cmd: string, _args: readonly string[], _opts: unknown) => {
      const child = new FakeChild();
      spawned.push(child);
      return child;
    },
  );

  const suspendListeners = new Set<() => void>();
  const haptics = new HapticsLingerxModule({
    helperPath:
      "/Applications/LingerX.app/Contents/Resources/computer/linger-haptics",
    platform: options?.platform ?? "darwin",
    existsSync: () => helperExists,
    spawn: spawnSpy,
    ...(options?.idleTimeoutMs !== undefined
      ? { idleTimeoutMs: options.idleTimeoutMs }
      : {}),
    ...(options?.killGraceMs !== undefined
      ? { killGraceMs: options.killGraceMs }
      : {}),
    ...(options?.crashBackoffBaseMs !== undefined
      ? { crashBackoffBaseMs: options.crashBackoffBaseMs }
      : {}),
    ...(options?.crashBackoffMaxMs !== undefined
      ? { crashBackoffMaxMs: options.crashBackoffMaxMs }
      : {}),
    ...(options?.healthyUptimeMs !== undefined
      ? { healthyUptimeMs: options.healthyUptimeMs }
      : {}),
    ...(options?.now ? { now: options.now } : {}),
    observeSuspend: (listener) => {
      suspendListeners.add(listener);
      return () => suspendListeners.delete(listener);
    },
  });

  const configModule: Module = {
    name: "Config",
    dependsOn: [],
    start: async () => {},
    stop: async () => {},
  };
  const host = new ModuleHost([configModule, haptics], { config, log, bus });

  return {
    host,
    ctx: host.ctx,
    config,
    configFile,
    bus,
    logs,
    haptics,
    spawnSpy,
    spawned,
    setHelperExists: (next: boolean) => {
      helperExists = next;
    },
    emitPowerMonitorSuspend: () => {
      for (const listener of suspendListeners) listener();
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("haptics sequence whitelist validation", () => {
  it.each([
    "alignment",
    "level",
    "generic",
    "alignment,28,level",
    "level,40,alignment",
    "alignment,0,level",
    "alignment,500,level",
    "alignment,300,level,300,generic",
    "alignment,200,level,200,generic",
    "alignment,level",
    "generic,level,alignment",
  ])("accepts valid pulse sequence %j", (seq) => {
    expect(isValidHapticsSequence(seq)).toBe(true);
    expect(hapticsSequenceInput.safeParse(seq).success).toBe(true);
  });

  it.each([
    ["empty string", ""],
    ["private raw probe", "raw:6"],
    ["raw probe inside sequence", "alignment,20,raw:6"],
    [
      "over 48 characters",
      "alignment,100,alignment,100,alignment,100,alignment",
    ],
    ["newline injection", "alignment\nlevel"],
    ["carriage return injection", "alignment\r"],
    ["NUL control char", "alignment\0"],
    ["negative delay", "alignment,-10,level"],
    ["single delay over 500ms", "alignment,501,level"],
    ["total delay over 600ms", "alignment,301,level,300,generic"],
    ["4 pulses exceeds max 3", "alignment,10,level,10,generic,10,alignment"],
    ["unknown keyword", "strong"],
    ["leading delay", "28,alignment"],
    ["trailing delay", "alignment,28"],
    ["delay only", "28"],
    ["consecutive delays", "alignment,20,30,level"],
    ["leading zero delay", "alignment,028,level"],
    ["spaces", "alignment, 28, level"],
    ["uppercase", "Alignment"],
    ["empty segment", "alignment,,level"],
  ])("rejects invalid pulse sequence (%s: %j)", (_label, seq) => {
    expect(isValidHapticsSequence(seq)).toBe(false);
    expect(hapticsSequenceInput.safeParse(seq).success).toBe(false);
  });

  it("rejects non-string inputs cleanly", () => {
    expect(hapticsSequenceInput.safeParse(null).success).toBe(false);
    expect(hapticsSequenceInput.safeParse(undefined).success).toBe(false);
    expect(hapticsSequenceInput.safeParse(123).success).toBe(false);
    expect(hapticsSequenceInput.safeParse({ seq: "alignment" }).success).toBe(
      false,
    );
  });
});

describe("HapticsLingerxModule lifecycle", () => {
  it("stays lazy on start, spawns on first valid tick, and recycles after 60s idle", async () => {
    vi.useFakeTimers();
    const h = createHarness();
    await h.host.start();

    expect(h.haptics.snapshot()).toEqual({ supported: true, mode: "edc" });
    expect(h.spawnSpy).not.toHaveBeenCalled();
    expect(h.haptics.isRunning()).toBe(false);

    // Invalid sequences never spawn or write to stdin.
    expect(h.haptics.tick("raw:6")).toBe(false);
    expect(h.haptics.tick("alignment\nlevel")).toBe(false);
    expect(h.haptics.tick("alignment,501,level")).toBe(false);
    expect(h.spawnSpy).not.toHaveBeenCalled();

    // First valid tick lazily spawns helper with stdin pipe only.
    expect(h.haptics.tick("alignment,28,level")).toBe(true);
    expect(h.spawnSpy).toHaveBeenCalledTimes(1);
    expect(h.spawnSpy).toHaveBeenCalledWith(
      "/Applications/LingerX.app/Contents/Resources/computer/linger-haptics",
      [],
      expect.objectContaining({
        stdio: ["pipe", "ignore", "ignore"],
        windowsHide: true,
      }),
    );
    expect(h.spawned[0]!.stdin.writes).toEqual(["alignment,28,level\n"]);
    expect(h.haptics.isRunning()).toBe(true);

    // Second tick at 40s resets the 60s idle timer and reuses the same child.
    vi.advanceTimersByTime(40_000);
    expect(h.haptics.tick("level,40,alignment")).toBe(true);
    expect(h.spawnSpy).toHaveBeenCalledTimes(1);
    expect(h.spawned[0]!.stdin.writes).toEqual([
      "alignment,28,level\n",
      "level,40,alignment\n",
    ]);

    // Still alive at 59_999ms after last tick.
    vi.advanceTimersByTime(DEFAULT_HAPTICS_IDLE_TIMEOUT_MS - 1);
    expect(h.spawned[0]!.stdin.ended).toBe(false);
    expect(h.haptics.isRunning()).toBe(true);

    // At 60_000ms idle, closes stdin so Swift helper exits 0 cleanly.
    vi.advanceTimersByTime(1);
    expect(h.spawned[0]!.stdin.ended).toBe(true);
    expect(h.haptics.isRunning()).toBe(false);
    h.spawned[0]!.emitExit(0);

    // Next tick spawns a fresh child without any backoff penalty.
    expect(h.haptics.tick("alignment")).toBe(true);
    expect(h.spawnSpy).toHaveBeenCalledTimes(2);
    expect(h.spawned[1]!.stdin.writes).toEqual(["alignment\n"]);

    await h.host.stop("quit");
  });

  it("cleans up helper on before-quit (prepareQuit), suspend, stop, and process exit", async () => {
    vi.useFakeTimers();
    const h = createHarness({ killGraceMs: 500 });
    await h.host.start();

    expect(h.haptics.tick("alignment")).toBe(true);
    expect(h.spawned).toHaveLength(1);

    // System suspend tears down the helper gracefully via stdin EOF.
    h.emitPowerMonitorSuspend();
    expect(h.spawned[0]!.stdin.ended).toBe(true);
    expect(h.haptics.isRunning()).toBe(false);
    // If child ignores EOF past killGraceMs, fallback SIGTERM prevents zombies.
    vi.advanceTimersByTime(500);
    expect(h.spawned[0]!.killSignals).toEqual(["SIGTERM"]);
    h.spawned[0]!.emitExit(null, "SIGTERM");

    // Re-spawns cleanly after resume.
    expect(h.haptics.tick("level")).toBe(true);
    expect(h.spawned).toHaveLength(2);

    // prepareQuit tears down and blocks subsequent ticks.
    h.haptics.prepareQuit();
    expect(h.spawned[1]!.stdin.ended).toBe(true);
    expect(h.haptics.tick("alignment")).toBe(false);
    expect(h.spawned).toHaveLength(2);

    await h.host.stop("quit");
  });

  it("sends immediate SIGTERM during disposeSync when helper has not exited", async () => {
    const h = createHarness();
    await h.host.start();
    expect(h.haptics.tick("alignment")).toBe(true);
    h.haptics.disposeSync();
    expect(h.spawned[0]!.stdin.ended).toBe(true);
    expect(h.spawned[0]!.killSignals).toEqual(["SIGTERM"]);
    await h.host.stop("quit");
  });

  it.each(["win32", "linux"] as const)(
    "is a silent no-op on %s platforms",
    async (platform) => {
      const h = createHarness({ platform });
      await h.host.start();

      expect(h.haptics.snapshot()).toEqual({ supported: false, mode: "off" });
      expect(h.haptics.tick("alignment")).toBe(false);
      expect(h.haptics.setMode("subtle")).toEqual({
        supported: false,
        mode: "off",
      });
      expect(h.spawnSpy).not.toHaveBeenCalled();

      await h.host.stop("quit");
    },
  );

  it("silently degrades to no-op when helper binary is missing or mode is off", async () => {
    const missing = createHarness({ helperExists: false });
    await missing.host.start();
    expect(missing.haptics.snapshot()).toEqual({
      supported: false,
      mode: "edc",
    });
    expect(missing.haptics.tick("alignment")).toBe(false);
    expect(missing.spawnSpy).not.toHaveBeenCalled();
    await missing.host.stop("quit");

    const disabled = createHarness({ initialHapticsMode: "off" });
    await disabled.host.start();
    expect(disabled.haptics.snapshot()).toEqual({
      supported: true,
      mode: "off",
    });
    expect(disabled.haptics.tick("alignment")).toBe(false);
    expect(disabled.spawnSpy).not.toHaveBeenCalled();

    // Switching from edc to off tears down any running child.
    expect(disabled.haptics.setMode("edc")).toEqual({
      supported: true,
      mode: "edc",
    });
    expect(disabled.haptics.tick("alignment")).toBe(true);
    expect(disabled.spawnSpy).toHaveBeenCalledTimes(1);
    expect(disabled.haptics.setMode("off")).toEqual({
      supported: true,
      mode: "off",
    });
    expect(disabled.spawned[0]!.stdin.ended).toBe(true);
    expect(disabled.haptics.tick("alignment")).toBe(false);
    await disabled.host.stop("quit");
  });

  it("applies exponential crash backoff to prevent respawn storms", async () => {
    let now = 10_000;
    const h = createHarness({
      crashBackoffBaseMs: 1_000,
      crashBackoffMaxMs: 4_000,
      healthyUptimeMs: 10_000,
      now: () => now,
    });
    await h.host.start();

    // First spawn crashes immediately -> 1000ms backoff.
    expect(h.haptics.tick("alignment")).toBe(true);
    h.spawned[0]!.emitExit(1);
    expect(h.haptics.tick("alignment")).toBe(false);
    expect(h.spawnSpy).toHaveBeenCalledTimes(1);

    // After 1000ms, retry spawns and crashes -> 2000ms backoff.
    now += 1_000;
    expect(h.haptics.tick("alignment")).toBe(true);
    expect(h.spawnSpy).toHaveBeenCalledTimes(2);
    h.spawned[1]!.emitExit(1);

    now += 1_999;
    expect(h.haptics.tick("alignment")).toBe(false);
    now += 1;
    expect(h.haptics.tick("alignment")).toBe(true);
    expect(h.spawnSpy).toHaveBeenCalledTimes(3);

    // Explicit mode re-selection clears backoff immediately.
    h.spawned[2]!.emitExit(1);
    expect(h.haptics.tick("alignment")).toBe(false);
    h.haptics.setMode("subtle");
    expect(h.haptics.tick("alignment")).toBe(true);
    expect(h.spawnSpy).toHaveBeenCalledTimes(4);

    await h.host.stop("quit");
  });

  it("keeps the replacement helper's backoff when a suspended helper exits late", async () => {
    const h = createHarness({ now: () => 10_000 });
    await h.host.start();
    expect(h.haptics.tick("alignment")).toBe(true);
    h.emitPowerMonitorSuspend();
    expect(h.haptics.tick("alignment")).toBe(true);
    h.spawned[1]!.emitExit(1);
    h.spawned[0]!.emitExit(0);
    expect(h.haptics.tick("level")).toBe(false);
    expect(h.spawnSpy).toHaveBeenCalledTimes(2);
    await h.host.stop("quit");
  });

  it.each([
    "error",
    "close",
    "destroyed",
    "unwritable",
    "exit first",
    "during write",
  ])(
    "backs off exactly once when the replacement helper loses stdin (%s)",
    async (failure) => {
      let now = 10_000;
      const h = createHarness({ now: () => now });
      await h.host.start();
      expect(h.haptics.tick("alignment")).toBe(true);
      h.emitPowerMonitorSuspend();
      expect(h.haptics.tick("alignment")).toBe(true);
      const retired = h.spawned[0]!;
      const current = h.spawned[1]!;
      retired.stdin.emit("error", new Error("EPIPE"));
      retired.stdin.emit("close");
      expect(h.haptics.isRunning()).toBe(true);
      expect(
        h.logs.filter((entry) => entry.event === "haptics.helper_backoff"),
      ).toHaveLength(0);

      if (failure === "exit first") current.emitExit(1);
      if (failure === "destroyed" || failure === "error")
        current.stdin.destroyed = true;
      if (failure === "unwritable") current.stdin.writable = false;
      if (failure === "error" || failure === "exit first") {
        current.stdin.emit("error", new Error("EPIPE"));
      }
      if (failure === "close") current.stdin.emit("close");
      if (failure === "during write") {
        vi.spyOn(current.stdin, "write").mockImplementationOnce(() => {
          current.stdin.emit("error", new Error("EPIPE"));
          return false;
        });
      }
      expect(h.haptics.tick("level")).toBe(false);
      if (failure !== "exit first") current.emitExit(1);
      retired.emitExit(0);
      now += 25;
      expect(h.haptics.tick("level")).toBe(false);
      now += 974;
      expect(h.haptics.tick("level")).toBe(false);
      expect(h.spawnSpy).toHaveBeenCalledTimes(2);
      now += 1;
      expect(h.haptics.tick("level")).toBe(true);
      expect(h.spawnSpy).toHaveBeenCalledTimes(3);
      expect(
        h.logs.filter((entry) => entry.event === "haptics.helper_backoff"),
      ).toHaveLength(1);
      await h.host.stop("quit");
    },
  );

  it("preserves crash backoff after unexpected stdin failures and exit events", async () => {
    let now = 10_000;
    const h = createHarness({
      crashBackoffBaseMs: 1_000,
      crashBackoffMaxMs: 4_000,
      now: () => now,
    });
    await h.host.start();

    expect(h.haptics.tick("alignment")).toBe(true);
    h.spawned[0]!.stdin.failNextWrite = true;
    expect(h.haptics.tick("alignment")).toBe(false);
    h.spawned[0]!.emitExit(1);

    now += 999;
    expect(h.haptics.tick("alignment")).toBe(false);
    now += 1;
    expect(h.haptics.tick("alignment")).toBe(true);

    h.spawned[1]!.stdin.failNextWrite = true;
    expect(h.haptics.tick("alignment")).toBe(false);
    h.spawned[1]!.emitExit(1);

    now += 1_999;
    expect(h.haptics.tick("alignment")).toBe(false);
    now += 1;
    expect(h.haptics.tick("alignment")).toBe(true);
    expect(h.spawnSpy).toHaveBeenCalledTimes(3);

    await h.host.stop("quit");
  });

  it("registers origin-checked IPC handlers for getState, setMode, and tick", async () => {
    const h = createHarness();
    await h.host.start();

    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const sent: Array<{ readonly channel: string; readonly payload: unknown }> =
      [];

    const cleanup = registerHapticsIpc({
      ctx: h.ctx,
      haptics: h.haptics,
      handleMainFrame: (channel, handler) => {
        handlers.set(channel, handler);
      },
      sendToWindow: (channel, payload) => {
        sent.push({ channel, payload });
      },
    });

    expect(handlers.get(HAPTICS_IPC.hapticsGetState)!()).toEqual({
      supported: true,
      mode: "edc",
    } satisfies HapticsStateSnapshot);

    expect(handlers.get(HAPTICS_IPC.hapticsSetMode)!("subtle")).toEqual({
      supported: true,
      mode: "subtle",
    });
    expect(new ConfigStore(h.configFile).get().hapticsMode).toBe("subtle");
    expect(sent).toEqual([
      {
        channel: HAPTICS_IPC.hapticsStateEvent,
        payload: { supported: true, mode: "subtle" },
      },
    ]);

    expect(() => handlers.get(HAPTICS_IPC.hapticsSetMode)!("raw:6")).toThrow();

    // Valid tick writes to helper; invalid tick is dropped silently without throwing.
    expect(handlers.get(HAPTICS_IPC.hapticsTick)!("alignment")).toBeUndefined();
    expect(h.spawned[0]!.stdin.writes).toEqual(["alignment\n"]);
    expect(handlers.get(HAPTICS_IPC.hapticsTick)!("raw:6")).toBeUndefined();
    expect(h.spawned[0]!.stdin.writes).toEqual(["alignment\n"]);

    cleanup();
    await h.host.stop("quit");
  });
});
