import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  AudioCaptureAbortedError,
  createDefaultAudioCapture,
} from "./audio-capture.js";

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
    const cancelPromise = session.cancel();
    expect(groupSignals).toEqual([{ pid: 9002, signal: "SIGTERM" }]);

    // Still alive before grace deadline -> no SIGKILL yet.
    await vi.advanceTimersByTimeAsync(249);
    expect(groupSignals).toEqual([{ pid: 9002, signal: "SIGTERM" }]);

    // Past grace deadline -> escalates to SIGKILL and resolves cancel() + waitForExit().
    const exitPromise = session.waitForExit!();
    await vi.advanceTimersByTimeAsync(1);
    await Promise.all([cancelPromise, exitPromise]);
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

  it("R3 regression: refuses to spawn any recorder when AbortSignal is already aborted", async () => {
    const spawnImpl = vi.fn();
    const capture = createDefaultAudioCapture({
      platform: "darwin",
      spawnImpl,
    });

    const controller = new AbortController();
    controller.abort();

    await expect(
      capture.start({ signal: controller.signal }),
    ).rejects.toBeInstanceOf(AudioCaptureAbortedError);
    expect(spawnImpl).not.toHaveBeenCalled();
  });

  it("R3 regression: aborts an in-flight spawn with SIGTERM -> SIGKILL escalation and waits for exit before settling", async () => {
    vi.useFakeTimers();
    const emitter = new EventEmitter();
    const stdout = new PassThrough();
    const signals: NodeJS.Signals[] = [];
    const exitCode: number | null = null;
    let signalCode: NodeJS.Signals | null = null;
    const child = Object.assign(emitter, {
      pid: 9105,
      stdout,
      get exitCode() {
        return exitCode;
      },
      get signalCode() {
        return signalCode;
      },
      killed: false,
      kill: vi.fn((sig?: NodeJS.Signals | number) => {
        const resolved: NodeJS.Signals =
          typeof sig === "string" ? sig : "SIGTERM";
        signals.push(resolved);
        if (resolved === "SIGKILL") {
          signalCode = "SIGKILL";
          emitter.emit("exit", null, "SIGKILL");
          emitter.emit("close", null, "SIGKILL");
        }
        return true;
      }),
    }) as unknown as ChildProcess;

    const capture = createDefaultAudioCapture({
      platform: "darwin",
      sigkillGraceMs: 180,
      exitWaitTimeoutMs: 600,
      spawnImpl: () => child,
      killProcessGroup: () => {
        throw new Error("ESRCH");
      },
    });

    const abortController = new AbortController();
    let settled = false;
    const startPromise = capture
      .start({ signal: abortController.signal })
      .catch((error: unknown) => {
        settled = true;
        return error;
      });

    // Abort BEFORE the child emits 'spawn'.
    abortController.abort();
    await Promise.resolve();
    expect(signals).toEqual(["SIGTERM"]);
    // Must not settle while the hung spawned process is still alive.
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(180);
    const err = await startPromise;
    expect(settled).toBe(true);
    expect(err).toBeInstanceOf(AudioCaptureAbortedError);
    expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("R3 regression: swallows late ENOENT error after abort without hanging or throwing unhandled error", async () => {
    const emitter = new EventEmitter();
    const child = Object.assign(emitter, {
      pid: undefined,
      stdout: new PassThrough(),
      exitCode: null,
      signalCode: null,
      killed: false,
      kill: vi.fn(() => true),
    }) as unknown as ChildProcess;

    const capture = createDefaultAudioCapture({
      platform: "darwin",
      sigkillGraceMs: 500,
      exitWaitTimeoutMs: 1_000,
      spawnImpl: () => child,
    });

    const abortController = new AbortController();
    const startPromise = capture.start({ signal: abortController.signal });
    abortController.abort();
    // Simulate libuv emitting ENOENT right after abort while pid is undefined.
    emitter.emit(
      "error",
      Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }),
    );

    await expect(startPromise).rejects.toBeInstanceOf(AudioCaptureAbortedError);
  });

  it("clears partialTimer, zeroizes PCM buffers, and notifies onError immediately on premature recorder exit", async () => {
    vi.useFakeTimers();
    const fake = createFakeChild({ pid: 9201 });
    const onPartialAudio = vi.fn();
    const onError = vi.fn();

    const allocatedChunks: Buffer[] = [];
    const origFrom = Buffer.from.bind(Buffer);
    const fromSpy = vi.spyOn(Buffer, "from").mockImplementation((...args) => {
      const buf = (origFrom as (...inner: unknown[]) => Buffer<ArrayBuffer>)(
        ...args,
      );
      if (args[0] instanceof Uint8Array) {
        allocatedChunks.push(buf);
      }
      return buf;
    });

    try {
      const capture = createDefaultAudioCapture({
        platform: "darwin",
        spawnImpl: () => fake.child,
      });

      const session = await capture.start({
        signal: new AbortController().signal,
        onPartialAudio,
        onError,
      });

      fake.stdout.write(origFrom([11, 22, 33, 44, 55, 66]));
      expect(allocatedChunks.length).toBeGreaterThan(0);
      expect(allocatedChunks.some((buf) => buf.some((b) => b !== 0))).toBe(
        true,
      );

      // Recorder crashes prematurely without stop() or cancel().
      fake.emitExit(1, null);

      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError.mock.calls[0]?.[0]).toBeInstanceOf(Error);
      // Every retained PCM chunk is zeroized immediately on exit.
      expect(allocatedChunks.every((buf) => buf.every((b) => b === 0))).toBe(
        true,
      );

      // Advancing timers across multiple partial intervals never invokes onPartialAudio.
      await vi.advanceTimersByTimeAsync(10_000);
      expect(onPartialAudio).not.toHaveBeenCalled();

      // Late stop() returns null immediately without hanging.
      await expect(session.stop()).resolves.toBeNull();
    } finally {
      fromSpy.mockRestore();
    }
  });

  it("gates partial WAV encoding behind shouldSamplePartial and skips ticks with no new PCM bytes", async () => {
    vi.useFakeTimers();
    const fake = createFakeChild({ pid: 9202 });
    const onPartialAudio = vi.fn();
    const concatSpy = vi.spyOn(Buffer, "concat");
    let allowSample = false;

    try {
      const capture = createDefaultAudioCapture({
        platform: "linux",
        spawnImpl: () => fake.child,
      });

      const session = await capture.start({
        signal: new AbortController().signal,
        shouldSamplePartial: () => allowSample,
        onPartialAudio,
      });

      fake.stdout.write(Buffer.from([1, 2, 3, 4]));

      // While shouldSamplePartial() is false, zero partial WAVs or Buffer.concat occur.
      await vi.advanceTimersByTimeAsync(6_000);
      expect(onPartialAudio).not.toHaveBeenCalled();
      expect(concatSpy).not.toHaveBeenCalled();

      // Enabling sampling emits once for the buffered bytes.
      allowSample = true;
      await vi.advanceTimersByTimeAsync(1_500);
      expect(onPartialAudio).toHaveBeenCalledTimes(1);
      expect(concatSpy).not.toHaveBeenCalled();
      const firstWav = onPartialAudio.mock.calls[0]?.[0] as Buffer;
      expect(firstWav.subarray(0, 4).toString("ascii")).toBe("RIFF");
      expect(firstWav.subarray(44)).toEqual(Buffer.from([1, 2, 3, 4]));

      // With no new PCM bytes arriving, subsequent ticks skip WAV encoding completely.
      await vi.advanceTimersByTimeAsync(4_500);
      expect(onPartialAudio).toHaveBeenCalledTimes(1);

      // New PCM bytes trigger the next partial sample with cumulative audio.
      fake.stdout.write(Buffer.from([5, 6, 7, 8]));
      await vi.advanceTimersByTimeAsync(1_500);
      expect(onPartialAudio).toHaveBeenCalledTimes(2);
      const secondWav = onPartialAudio.mock.calls[1]?.[0] as Buffer;
      expect(secondWav.subarray(44)).toEqual(
        Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]),
      );

      await session.cancel();
    } finally {
      concatSpy.mockRestore();
    }
  });

  it("zeroizes accumulated PCM chunks after stop() encodes final WAV", async () => {
    const fake = createFakeChild({ pid: 9203 });
    const allocatedChunks: Buffer[] = [];
    const origFrom = Buffer.from.bind(Buffer);
    const fromSpy = vi.spyOn(Buffer, "from").mockImplementation((...args) => {
      const buf = (origFrom as (...inner: unknown[]) => Buffer<ArrayBuffer>)(
        ...args,
      );
      if (args[0] instanceof Uint8Array) {
        allocatedChunks.push(buf);
      }
      return buf;
    });

    try {
      const capture = createDefaultAudioCapture({
        platform: "darwin",
        spawnImpl: () => fake.child,
        killProcessGroup: (_pid, signal) => {
          fake.emitExit(null, signal);
        },
      });

      const session = await capture.start({
        signal: new AbortController().signal,
      });

      fake.stdout.write(origFrom([9, 8, 7, 6]));
      expect(allocatedChunks.some((buf) => buf.some((b) => b !== 0))).toBe(
        true,
      );

      const wav = await session.stop();
      expect(wav).not.toBeNull();
      expect(wav!.subarray(44)).toEqual(origFrom([9, 8, 7, 6]));
      expect(allocatedChunks.every((buf) => buf.every((b) => b === 0))).toBe(
        true,
      );
    } finally {
      fromSpy.mockRestore();
    }
  });
});
