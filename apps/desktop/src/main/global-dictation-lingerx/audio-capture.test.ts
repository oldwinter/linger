import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createDefaultAudioCapture } from "./audio-capture.js";

interface FakeChildHandle {
  readonly child: ChildProcess;
  readonly stdout: PassThrough;
  readonly signals: NodeJS.Signals[];
  emitExit: (code?: number | null, signal?: NodeJS.Signals | null) => void;
}

function createFakeChild(options?: {
  readonly pid?: number;
  readonly ignoreSigterm?: boolean;
}): FakeChildHandle {
  const emitter = new EventEmitter();
  const stdout = new PassThrough();
  const signals: NodeJS.Signals[] = [];
  let exitCode: number | null = null;
  let signalCode: NodeJS.Signals | null = null;
  let killed = false;

  const emitExit = (
    code: number | null = 0,
    signal: NodeJS.Signals | null = null,
  ): void => {
    if (exitCode !== null || signalCode !== null) return;
    exitCode = code;
    signalCode = signal;
    stdout.end();
    emitter.emit("exit", code, signal);
    emitter.emit("close", code, signal);
  };

  const child = Object.assign(emitter, {
    pid: options?.pid ?? 4242,
    stdout,
    get exitCode() {
      return exitCode;
    },
    get signalCode() {
      return signalCode;
    },
    get killed() {
      return killed;
    },
    kill: vi.fn((sig?: NodeJS.Signals | number) => {
      const resolved: NodeJS.Signals =
        typeof sig === "string" ? sig : "SIGTERM";
      signals.push(resolved);
      killed = true;
      if (resolved === "SIGKILL" || !options?.ignoreSigterm) {
        queueMicrotask(() => emitExit(null, resolved));
      }
      return true;
    }),
  }) as unknown as ChildProcess;

  queueMicrotask(() => {
    emitter.emit("spawn");
  });

  return { child, stdout, signals, emitExit };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("P1-3: Audio capture SIGTERM -> SIGKILL escalation & exit waiting", () => {
  it("stops cleanly on SIGTERM without sending SIGKILL when the recorder exits promptly", async () => {
    const fake = createFakeChild({ pid: 9001, ignoreSigterm: false });
    const groupSignals: Array<{ pid: number; signal: NodeJS.Signals }> = [];

    const capture = createDefaultAudioCapture({
      platform: "darwin",
      sigkillGraceMs: 100,
      exitWaitTimeoutMs: 500,
      spawnImpl: (_file, _args, opts) => {
        expect(opts.detached).toBe(true);
        expect(opts.windowsHide).toBe(true);
        return fake.child;
      },
      killProcessGroup: (pid, signal) => {
        groupSignals.push({ pid, signal });
        fake.emitExit(null, signal);
      },
    });

    const session = await capture.start({
      signal: new AbortController().signal,
    });
    fake.stdout.write(Buffer.from([1, 2, 3, 4]));

    const wav = await session.stop();
    expect(wav).not.toBeNull();
    expect(wav!.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(groupSignals).toEqual([{ pid: 9001, signal: "SIGTERM" }]);
  });

  it("escalates SIGTERM -> SIGKILL on cancel when a hung recorder ignores SIGTERM", async () => {
    vi.useFakeTimers();
    const fake = createFakeChild({ pid: 9002, ignoreSigterm: true });
    const groupSignals: Array<{ pid: number; signal: NodeJS.Signals }> = [];

    const capture = createDefaultAudioCapture({
      platform: "linux",
      sigkillGraceMs: 250,
      exitWaitTimeoutMs: 1_000,
      spawnImpl: () => fake.child,
      killProcessGroup: (pid, signal) => {
        groupSignals.push({ pid, signal });
        if (signal === "SIGKILL") {
          fake.emitExit(null, "SIGKILL");
        }
      },
    });

    const session = await capture.start({
      signal: new AbortController().signal,
    });
    session.cancel();
    expect(groupSignals).toEqual([{ pid: 9002, signal: "SIGTERM" }]);

    // Still alive before grace deadline -> no SIGKILL yet.
    await vi.advanceTimersByTimeAsync(249);
    expect(groupSignals).toEqual([{ pid: 9002, signal: "SIGTERM" }]);

    // Past grace deadline -> escalates to SIGKILL and resolves waitForExit().
    const exitPromise = session.waitForExit!();
    await vi.advanceTimersByTimeAsync(1);
    await exitPromise;
    expect(groupSignals).toEqual([
      { pid: 9002, signal: "SIGTERM" },
      { pid: 9002, signal: "SIGKILL" },
    ]);
  });

  it("escalates SIGTERM -> SIGKILL during stop() and AbortSignal teardown on hung child", async () => {
    vi.useFakeTimers();
    const fakeStop = createFakeChild({ pid: 9003, ignoreSigterm: true });
    const stopSignals: NodeJS.Signals[] = [];

    const captureStop = createDefaultAudioCapture({
      platform: "darwin",
      sigkillGraceMs: 150,
      exitWaitTimeoutMs: 600,
      spawnImpl: () => fakeStop.child,
      killProcessGroup: (_pid, signal) => {
        stopSignals.push(signal);
        if (signal === "SIGKILL") {
          fakeStop.emitExit(null, "SIGKILL");
        }
      },
    });

    const stopSession = await captureStop.start({
      signal: new AbortController().signal,
    });
    fakeStop.stdout.write(Buffer.from([10, 20, 30, 40]));

    let stopResolved = false;
    const stopPromise = stopSession.stop().then((wav) => {
      stopResolved = true;
      return wav;
    });
    await Promise.resolve();
    expect(stopSignals).toEqual(["SIGTERM"]);
    expect(stopResolved).toBe(false);

    await vi.advanceTimersByTimeAsync(150);
    const wav = await stopPromise;
    expect(stopResolved).toBe(true);
    expect(wav).not.toBeNull();
    expect(stopSignals).toEqual(["SIGTERM", "SIGKILL"]);

    // AbortSignal path (used by Esc cancel, meeting preemption, and dispose) on Windows.
    const fakeWin = createFakeChild({ pid: 9004, ignoreSigterm: true });
    const abortController = new AbortController();
    const captureWin = createDefaultAudioCapture({
      platform: "win32",
      sigkillGraceMs: 120,
      exitWaitTimeoutMs: 500,
      spawnImpl: (_file, _args, opts) => {
        expect(opts.detached).toBe(false);
        expect(opts.windowsHide).toBe(true);
        return fakeWin.child;
      },
    });
    const winSession = await captureWin.start({
      signal: abortController.signal,
    });
    abortController.abort();
    expect(fakeWin.signals).toEqual(["SIGTERM"]);

    const winExit = winSession.waitForExit!();
    await vi.advanceTimersByTimeAsync(120);
    await winExit;
    expect(fakeWin.signals).toEqual(["SIGTERM", "SIGKILL"]);
  });
});
