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
    const killProcessGroup = vi.fn((_pid: number, signal: NodeJS.Signals) => {
      fake.emitExit(null, signal);
    });
    const processKillSpy = vi.spyOn(process, "kill");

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
        killProcessGroup,
      });

      const session = await capture.start({
        signal: new AbortController().signal,
        onPartialAudio,
        onError,
      });

      expect(vi.getTimerCount()).toBe(1);
      fake.stdout.write(origFrom([11, 22, 33, 44, 55, 66]));
      expect(allocatedChunks.length).toBeGreaterThan(0);
      expect(allocatedChunks.some((buf) => buf.some((b) => b !== 0))).toBe(
        true,
      );

      // Recorder crashes prematurely without stop() or cancel().
      fake.emitExit(1, null);

      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError.mock.calls[0]?.[0]).toBeInstanceOf(Error);
      expect(vi.getTimerCount()).toBe(0);
      // Every retained PCM chunk is zeroized immediately on exit.
      expect(allocatedChunks.every((buf) => buf.every((b) => b === 0))).toBe(
        true,
      );

      // Advancing timers across multiple partial intervals never invokes onPartialAudio.
      await vi.advanceTimersByTimeAsync(10_000);
      expect(onPartialAudio).not.toHaveBeenCalled();

      // Late stop() returns null immediately without hanging or signaling real OS PIDs.
      await expect(session.stop()).resolves.toBeNull();
      expect(processKillSpy).not.toHaveBeenCalled();
    } finally {
      fromSpy.mockRestore();
      processKillSpy.mockRestore();
    }
  });

  it("gates partial WAV encoding behind shouldSamplePartial, avoids WAV allocations when skipped, and never calls real process.kill", async () => {
    vi.useFakeTimers();
    const fake = createFakeChild({ pid: 9202 });
    const onPartialAudio = vi.fn();
    const concatSpy = vi.spyOn(Buffer, "concat");
    const allocUnsafeSpy = vi.spyOn(Buffer, "allocUnsafe");
    const processKillSpy = vi.spyOn(process, "kill");
    const groupSignals: Array<{ pid: number; signal: NodeJS.Signals }> = [];
    let allowSample = false;

    try {
      const capture = createDefaultAudioCapture({
        platform: "linux",
        spawnImpl: () => fake.child,
        killProcessGroup: (pid, signal) => {
          groupSignals.push({ pid, signal });
          fake.emitExit(null, signal);
        },
      });

      const session = await capture.start({
        signal: new AbortController().signal,
        shouldSamplePartial: () => allowSample,
        onPartialAudio,
      });

      fake.stdout.write(Buffer.from([1, 2, 3, 4]));
      allocUnsafeSpy.mockClear();

      // While shouldSamplePartial() is false, zero partial WAVs, Buffer.concat, or WAV allocations occur.
      await vi.advanceTimersByTimeAsync(6_000);
      expect(onPartialAudio).not.toHaveBeenCalled();
      expect(concatSpy).not.toHaveBeenCalled();
      expect(allocUnsafeSpy).not.toHaveBeenCalled();

      // Enabling sampling emits once for the buffered bytes.
      allowSample = true;
      await vi.advanceTimersByTimeAsync(1_500);
      expect(onPartialAudio).toHaveBeenCalledTimes(1);
      expect(concatSpy).not.toHaveBeenCalled();
      expect(allocUnsafeSpy).toHaveBeenCalledTimes(1);
      const firstWav = onPartialAudio.mock.calls[0]?.[0] as Buffer;
      expect(firstWav.subarray(0, 4).toString("ascii")).toBe("RIFF");
      expect(firstWav.subarray(44)).toEqual(Buffer.from([1, 2, 3, 4]));

      // With no new PCM bytes arriving, subsequent ticks skip WAV encoding and allocations completely.
      allocUnsafeSpy.mockClear();
      await vi.advanceTimersByTimeAsync(4_500);
      expect(onPartialAudio).toHaveBeenCalledTimes(1);
      expect(allocUnsafeSpy).not.toHaveBeenCalled();

      // New PCM bytes trigger the next partial sample with cumulative audio.
      fake.stdout.write(Buffer.from([5, 6, 7, 8]));
      await vi.advanceTimersByTimeAsync(1_500);
      expect(onPartialAudio).toHaveBeenCalledTimes(2);
      const secondWav = onPartialAudio.mock.calls[1]?.[0] as Buffer;
      expect(secondWav.subarray(44)).toEqual(
        Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]),
      );

      await session.cancel();
      expect(vi.getTimerCount()).toBe(0);
      expect(groupSignals).toEqual([{ pid: 9202, signal: "SIGTERM" }]);
      expect(processKillSpy).not.toHaveBeenCalled();
    } finally {
      concatSpy.mockRestore();
      allocUnsafeSpy.mockRestore();
      processKillSpy.mockRestore();
    }
  });

  it("P2-6: aligns 16-bit PCM frames across 3+1 split stdout chunks with valid 44-byte WAV headers", async () => {
    vi.useFakeTimers();
    const fake = createFakeChild({ pid: 9204 });
    const onPartialAudio = vi.fn();
    const processKillSpy = vi.spyOn(process, "kill");

    const assertValidWavHeader = (wav: Buffer, expectedPcm: Buffer): void => {
      expect(wav.byteLength).toBe(44 + expectedPcm.byteLength);
      expect(expectedPcm.byteLength % 2).toBe(0);
      expect(wav.subarray(0, 4).toString("ascii")).toBe("RIFF");
      expect(wav.readUInt32LE(4)).toBe(36 + expectedPcm.byteLength);
      expect(wav.subarray(8, 12).toString("ascii")).toBe("WAVE");
      expect(wav.subarray(12, 16).toString("ascii")).toBe("fmt ");
      expect(wav.readUInt32LE(16)).toBe(16);
      expect(wav.readUInt16LE(20)).toBe(1); // PCM
      expect(wav.readUInt16LE(22)).toBe(1); // mono
      expect(wav.readUInt32LE(24)).toBe(16_000); // sampleRate
      expect(wav.readUInt32LE(28)).toBe(32_000); // byteRate
      expect(wav.readUInt16LE(32)).toBe(2); // blockAlign
      expect(wav.readUInt16LE(34)).toBe(16); // bitsPerSample
      expect(wav.subarray(36, 40).toString("ascii")).toBe("data");
      expect(wav.readUInt32LE(40)).toBe(expectedPcm.byteLength);
      expect(wav.subarray(44)).toEqual(expectedPcm);
    };

    try {
      const capture = createDefaultAudioCapture({
        platform: "linux",
        spawnImpl: () => fake.child,
        killProcessGroup: (_pid, signal) => {
          fake.emitExit(null, signal);
        },
      });

      const session = await capture.start({
        signal: new AbortController().signal,
        onPartialAudio,
      });

      // 1 stray byte alone -> 0 complete frames -> skip partial encoding.
      fake.stdout.write(Buffer.from([0x01]));
      await vi.advanceTimersByTimeAsync(1_500);
      expect(onPartialAudio).not.toHaveBeenCalled();

      // +2 bytes -> 3 bytes total -> emits 2-byte aligned sample [0x01, 0x02], retaining 0x03.
      fake.stdout.write(Buffer.from([0x02, 0x03]));
      await vi.advanceTimersByTimeAsync(1_500);
      expect(onPartialAudio).toHaveBeenCalledTimes(1);
      assertValidWavHeader(
        onPartialAudio.mock.calls[0]?.[0] as Buffer,
        Buffer.from([0x01, 0x02]),
      );

      // +1 byte -> 4 bytes total -> emits complete [0x01, 0x02, 0x03, 0x04].
      fake.stdout.write(Buffer.from([0x04]));
      await vi.advanceTimersByTimeAsync(1_500);
      expect(onPartialAudio).toHaveBeenCalledTimes(2);
      assertValidWavHeader(
        onPartialAudio.mock.calls[1]?.[0] as Buffer,
        Buffer.from([0x01, 0x02, 0x03, 0x04]),
      );

      // +1 stray trailing byte before stop() -> stop() emits 4-byte aligned WAV (dropping incomplete frame).
      fake.stdout.write(Buffer.from([0x05]));
      const finalWav = await session.stop();
      expect(finalWav).not.toBeNull();
      assertValidWavHeader(finalWav!, Buffer.from([0x01, 0x02, 0x03, 0x04]));
      expect(vi.getTimerCount()).toBe(0);
      expect(processKillSpy).not.toHaveBeenCalled();

      // Capture with only 1 stray byte returns null on stop().
      const fakeTiny = createFakeChild({ pid: 9205 });
      const tinyCapture = createDefaultAudioCapture({
        platform: "linux",
        spawnImpl: () => fakeTiny.child,
        killProcessGroup: (_pid, signal) => {
          fakeTiny.emitExit(null, signal);
        },
      });
      const tinySession = await tinyCapture.start({
        signal: new AbortController().signal,
      });
      fakeTiny.stdout.write(Buffer.from([0xaa]));
      await expect(tinySession.stop()).resolves.toBeNull();
    } finally {
      processKillSpy.mockRestore();
    }
  });

  it("P3-1: terminates and awaits child exit even when final WAV encoding throws in stop()", async () => {
    vi.useFakeTimers();
    const fake = createFakeChild({ pid: 9206, ignoreSigterm: true });
    const groupSignals: Array<{ pid: number; signal: NodeJS.Signals }> = [];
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
    const allocSpy = vi.spyOn(Buffer, "allocUnsafe");

    try {
      const capture = createDefaultAudioCapture({
        platform: "linux",
        sigkillGraceMs: 120,
        exitWaitTimeoutMs: 500,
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
        onPartialAudio: vi.fn(),
      });
      fake.stdout.write(origFrom([1, 2, 3, 4]));

      allocSpy.mockImplementationOnce(() => {
        throw new RangeError("simulated OOM during WAV allocation");
      });

      let settled = false;
      const stopPromise = session.stop().catch((err: unknown) => {
        settled = true;
        return err;
      });
      await Promise.resolve();
      // Encoder threw, PCM buffers were wiped immediately, and SIGTERM was dispatched while awaiting exit.
      expect(allocatedChunks.every((buf) => buf.every((b) => b === 0))).toBe(
        true,
      );
      expect(groupSignals).toEqual([{ pid: 9206, signal: "SIGTERM" }]);
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(120);
      const err = await stopPromise;
      expect(settled).toBe(true);
      expect(err).toBeInstanceOf(RangeError);
      expect(groupSignals).toEqual([
        { pid: 9206, signal: "SIGTERM" },
        { pid: 9206, signal: "SIGKILL" },
      ]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      fromSpy.mockRestore();
      allocSpy.mockRestore();
    }
  });

  it("P3-3: child error followed by exit notifies onError once, clears timers, and zeroizes PCM buffers", async () => {
    vi.useFakeTimers();
    const fake = createFakeChild({ pid: 9207 });
    const onError = vi.fn();
    const onPartialAudio = vi.fn();
    const groupSignals: NodeJS.Signals[] = [];

    const capture = createDefaultAudioCapture({
      platform: "darwin",
      spawnImpl: () => fake.child,
      killProcessGroup: (_pid, signal) => {
        groupSignals.push(signal);
        fake.emitExit(1, signal);
      },
    });

    await capture.start({
      signal: new AbortController().signal,
      onPartialAudio,
      onError,
    });
    expect(vi.getTimerCount()).toBe(1);
    fake.stdout.write(Buffer.from([7, 8, 9, 10]));

    const boom = new Error("pipe broken");
    fake.child.emit("error", boom);
    // Late exit after error must not trigger a second onError callback.
    fake.emitExit(1, null);

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(boom);
    expect(groupSignals).toEqual(["SIGTERM"]);
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(onPartialAudio).not.toHaveBeenCalled();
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
