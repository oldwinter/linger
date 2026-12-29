import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const realSpawnMock = vi.hoisted(() => vi.fn());

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: realSpawnMock,
  };
});

import {
  AudioCaptureAbortedError,
  AudioCaptureError,
  type AudioCaptureSpawnImpl,
  DEFAULT_CAPTURE_STARTUP_PROBE_MS,
  WINDOWS_DEFAULT_AUDIO_ENDPOINT_PS,
  createBoundedStderrCollector,
  createDefaultAudioCapture,
  createWindowsTaskkillTreeKiller,
  formatWindowsDshowAudioInput,
  isSafeWindowsDshowAudioDevice,
  parseWindowsDefaultAudioEndpointOutput,
  parseWindowsDshowAudioDevices,
  resolveWindowsProcessTreeKiller,
  sanitizeCaptureStderr,
  selectWindowsDshowAudioDevices,
} from "./audio-capture.js";

interface FakeChildHandle {
  readonly child: ChildProcess;
  readonly stdout: PassThrough;
  readonly stderr: PassThrough;
  readonly signals: NodeJS.Signals[];
  emitExit: (code?: number | null, signal?: NodeJS.Signals | null) => void;
}

function createFakeChild(options?: {
  readonly pid?: number;
  readonly ignoreSigterm?: boolean;
  readonly emitSpawn?: boolean;
}): FakeChildHandle {
  const emitter = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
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
    stderr.end();
    emitter.emit("exit", code, signal);
    emitter.emit("close", code, signal);
  };

  const child = Object.defineProperties(
    emitter,
    Object.getOwnPropertyDescriptors({
      pid: options?.pid ?? 4242,
      stdout,
      stderr,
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
    }),
  ) as unknown as ChildProcess;

  if (options?.emitSpawn !== false) {
    queueMicrotask(() => {
      emitter.emit("spawn");
    });
  }

  return { child, stdout, stderr, signals, emitExit };
}

function createFakeProbeChild(options: {
  readonly pid?: number;
  readonly stdoutText?: string;
  readonly stderrText?: string;
  readonly exitCode?: number;
  readonly enoent?: boolean;
}): FakeChildHandle {
  const handle = createFakeChild({
    pid: options.pid ?? 4500,
    emitSpawn: false,
  });
  queueMicrotask(() => {
    if (options.enoent) {
      handle.child.emit(
        "error",
        Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }),
      );
      return;
    }
    handle.child.emit("spawn");
    if (options.stdoutText) handle.stdout.write(options.stdoutText);
    if (options.stderrText) handle.stderr.write(options.stderrText);
    handle.emitExit(options.exitCode ?? 0, null);
  });
  return handle;
}

function withStubbedProcessPlatform<T>(
  platform: NodeJS.Platform,
  run: () => Promise<T> | T,
): Promise<T> {
  const originalDescriptor = Object.getOwnPropertyDescriptor(
    process,
    "platform",
  );
  Object.defineProperty(process, "platform", {
    value: platform,
    configurable: true,
  });
  return Promise.resolve()
    .then(run)
    .finally(() => {
      if (originalDescriptor) {
        Object.defineProperty(process, "platform", originalDescriptor);
      }
    });
}

beforeEach(() => {
  realSpawnMock.mockReset();
  realSpawnMock.mockImplementation((file: unknown) => {
    throw new Error(
      `Unexpected real child_process.spawn("${String(file)}") call in unit test`,
    );
  });
});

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

    const startPromise = capture.start({
      signal: new AbortController().signal,
    });
    await vi.advanceTimersByTimeAsync(DEFAULT_CAPTURE_STARTUP_PROBE_MS);
    const session = await startPromise;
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

    const stopStartPromise = captureStop.start({
      signal: new AbortController().signal,
    });
    await vi.advanceTimersByTimeAsync(DEFAULT_CAPTURE_STARTUP_PROBE_MS);
    const stopSession = await stopStartPromise;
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
    const fakeWin = createFakeChild({
      pid: 9004,
      ignoreSigterm: true,
      emitSpawn: false,
    });
    const abortController = new AbortController();
    const capturedWinArgs: string[][] = [];
    const captureWin = createDefaultAudioCapture({
      platform: "win32",
      sigkillGraceMs: 120,
      exitWaitTimeoutMs: 500,
      spawnImpl: (file, args, opts) => {
        expect(opts.detached).toBe(false);
        expect(opts.shell).toBe(false);
        expect(opts.windowsHide).toBe(true);
        expect(opts.stdio).toEqual(["ignore", "pipe", "pipe"]);
        if (file === "ffmpeg" && args.includes("-list_devices")) {
          return createFakeProbeChild({
            pid: 9005,
            exitCode: 1,
            stderrText:
              '[dshow @ 000001] "Microphone (Realtek(R) Audio)" (audio)\r\n' +
              '[dshow @ 000001]   Alternative name "@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\\wave_{11111111-2222-3333-4444-555555555555}"\r\n',
          }).child;
        }
        if (file === "powershell.exe") {
          return createFakeProbeChild({ pid: 9006, stdoutText: "{}" }).child;
        }
        capturedWinArgs.push([...args]);
        queueMicrotask(() => fakeWin.child.emit("spawn"));
        return fakeWin.child;
      },
    });
    const winStartPromise = captureWin.start({
      signal: abortController.signal,
    });
    await vi.advanceTimersByTimeAsync(DEFAULT_CAPTURE_STARTUP_PROBE_MS);
    const winSession = await winStartPromise;
    expect(capturedWinArgs).toHaveLength(1);
    expect(capturedWinArgs[0]).not.toContain("audio=default");
    expect(capturedWinArgs[0]).toContain(
      "audio=@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\\wave_{11111111-2222-3333-4444-555555555555}",
    );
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
    const processKillSpy = vi
      .spyOn(process, "kill")
      .mockImplementation(() => true);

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

      const startPromise = capture.start({
        signal: new AbortController().signal,
        onPartialAudio,
        onError,
      });
      await vi.advanceTimersByTimeAsync(DEFAULT_CAPTURE_STARTUP_PROBE_MS);
      const session = await startPromise;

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
    const processKillSpy = vi
      .spyOn(process, "kill")
      .mockImplementation(() => true);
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

      const startPromise = capture.start({
        signal: new AbortController().signal,
        shouldSamplePartial: () => allowSample,
        onPartialAudio,
      });
      await vi.advanceTimersByTimeAsync(DEFAULT_CAPTURE_STARTUP_PROBE_MS);
      const session = await startPromise;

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
    const processKillSpy = vi
      .spyOn(process, "kill")
      .mockImplementation(() => true);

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

      const startPromise = capture.start({
        signal: new AbortController().signal,
        onPartialAudio,
      });
      await vi.advanceTimersByTimeAsync(DEFAULT_CAPTURE_STARTUP_PROBE_MS);
      const session = await startPromise;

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
      const tinyStartPromise = tinyCapture.start({
        signal: new AbortController().signal,
      });
      await vi.advanceTimersByTimeAsync(DEFAULT_CAPTURE_STARTUP_PROBE_MS);
      const tinySession = await tinyStartPromise;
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

      const startPromise = capture.start({
        signal: new AbortController().signal,
        onPartialAudio: vi.fn(),
      });
      await vi.advanceTimersByTimeAsync(DEFAULT_CAPTURE_STARTUP_PROBE_MS);
      const session = await startPromise;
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

    const startPromise = capture.start({
      signal: new AbortController().signal,
      onPartialAudio,
      onError,
    });
    await vi.advanceTimersByTimeAsync(DEFAULT_CAPTURE_STARTUP_PROBE_MS);
    await startPromise;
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

describe("Win11 DirectShow audio capture resolution and bounded stderr (#2908)", () => {
  it("parses modern ffmpeg DirectShow audio devices with Alternative names, colons, quotes, and non-ASCII names while skipping video/none devices", () => {
    const nonAsciiMic = "\u9ea6\u514b\u98ce (Realtek(R) Audio)";
    const modernOutput = [
      '[dshow @ 000001e345678900] "Integrated Webcam" (video)',
      '[dshow @ 000001e345678900]   Alternative name "@device_pnp_\\\\?\\usb#vid_1234"',
      `[dshow @ 000001e345678900] "${nonAsciiMic}" (audio)`,
      '[dshow @ 000001e345678900]   Alternative name "@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\\wave_{11111111-2222-3333-4444-555555555555}"',
      '[dshow @ 000001e345678900] "Line In: Studio "Pro"" (audio)',
      '[dshow @ 000001e345678900]   Alternative name "@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\\wave_{AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE}"',
      '[dshow @ 000001e345678900] "Disabled Virtual Mic" (none)',
      '[dshow @ 000001e345678900]   Alternative name "@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\\wave_{FFFFFFFF-0000-0000-0000-000000000000}"',
      "[in#0 @ 000001e345678900] Error opening input: Immediate exit requested",
    ].join("\r\n");

    const parsed = parseWindowsDshowAudioDevices(modernOutput);
    expect(parsed).toEqual([
      {
        name: nonAsciiMic,
        alternativeName:
          "@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\\wave_{11111111-2222-3333-4444-555555555555}",
      },
      {
        name: 'Line In: Studio "Pro"',
        alternativeName:
          "@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\\wave_{AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE}",
      },
    ]);
    expect(formatWindowsDshowAudioInput(parsed[0]!)).toBe(
      "audio=@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\\wave_{11111111-2222-3333-4444-555555555555}",
    );
  });

  it("parses legacy ffmpeg DirectShow audio devices section with and without Alternative names", () => {
    const legacyOutput = [
      "[dshow @ 00000234] DirectShow video devices (some may be both video and audio devices)",
      '[dshow @ 00000234]  "Integrated Camera"',
      '[dshow @ 00000234]     Alternative name "@device_pnp_video_only"',
      "[dshow @ 00000234] DirectShow audio devices",
      '[dshow @ 00000234]  "Headset Microphone (2- Plantronics)"',
      '[dshow @ 00000234]     Alternative name "@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\\wave_{99999999-8888-7777-6666-555555555555}"',
      '[dshow @ 00000234]  "Microphone Array (Intel SST)"',
      "dummy: Immediate exit requested",
    ].join("\n");

    const parsed = parseWindowsDshowAudioDevices(legacyOutput);
    expect(parsed).toEqual([
      {
        name: "Headset Microphone (2- Plantronics)",
        alternativeName:
          "@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\\wave_{99999999-8888-7777-6666-555555555555}",
      },
      {
        name: "Microphone Array (Intel SST)",
      },
    ]);
    expect(formatWindowsDshowAudioInput(parsed[1]!)).toBe(
      "audio=Microphone Array (Intel SST)",
    );
  });

  it("orders Windows DirectShow devices by communications default, console default, WinMM prefix match, then enumeration fallback", () => {
    const builtIn = {
      name: "Microphone Array (Intel Smart Sound Technology)",
      alternativeName:
        "@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\\wave_{11111111-1111-1111-1111-111111111111}",
    };
    const deskMic = {
      name: "USB Condenser Studio Microphone Pro",
      alternativeName:
        "@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\\wave_{22222222-2222-2222-2222-222222222222}",
    };
    const headset = {
      name: "Headset Microphone (Jabra Evolve2)",
      alternativeName:
        "@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\\wave_{33333333-3333-3333-3333-333333333333}",
    };
    const list = [builtIn, deskMic, headset];

    // Communications default GUID takes priority over console default GUID.
    expect(
      selectWindowsDshowAudioDevices(list, {
        communicationsEndpointId:
          "{0.0.1.00000000}.{33333333-3333-3333-3333-333333333333}",
        consoleEndpointId:
          "{0.0.1.00000000}.{22222222-2222-2222-2222-222222222222}",
      }),
    ).toEqual([headset, deskMic, builtIn]);

    // Console default GUID works when communications default is unset.
    expect(
      selectWindowsDshowAudioDevices(list, {
        consoleEndpointId:
          "{0.0.1.00000000}.{22222222-2222-2222-2222-222222222222}",
      }),
    ).toEqual([deskMic, builtIn, headset]);

    // 31-character WinMM waveInGetDevCapsW truncation still selects the matching device.
    expect(
      selectWindowsDshowAudioDevices(list, {
        defaultDeviceName: "USB Condenser Studio Microphone",
      }),
    ).toEqual([deskMic, builtIn, headset]);

    // Missing/null hint preserves enumerated fallback order.
    expect(selectWindowsDshowAudioDevices(list, null)).toEqual(list);

    // Malformed PowerShell output degrades safely to null.
    expect(parseWindowsDefaultAudioEndpointOutput("not-json")).toBeNull();
    expect(parseWindowsDefaultAudioEndpointOutput("{}")).toBeNull();
  });

  it("uses the resolved Windows default communications microphone when multiple DirectShow devices exist and falls back cleanly when PowerShell fails", async () => {
    const multiDshowOutput = [
      '[dshow @ 000001] "Built-in Mic" (audio)',
      '[dshow @ 000001]   Alternative name "@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\\wave_{aaaa1111-1111-1111-1111-111111111111}"',
      '[dshow @ 000001] "USB Headset Mic" (audio)',
      '[dshow @ 000001]   Alternative name "@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\\wave_{bbbb2222-2222-2222-2222-222222222222}"',
    ].join("\r\n");

    const spawnCalls: Array<{ file: string; args: readonly string[] }> = [];
    const activeChild = createFakeChild({ pid: 9301, emitSpawn: false });
    const capture = createDefaultAudioCapture({
      platform: "win32",
      spawnImpl: (file, args, opts) => {
        expect(opts.shell).toBe(false);
        expect(opts.windowsHide).toBe(true);
        expect(opts.stdio).toEqual(["ignore", "pipe", "pipe"]);
        spawnCalls.push({ file, args: [...args] });
        if (file === "ffmpeg" && args.includes("-list_devices")) {
          return createFakeProbeChild({
            pid: 9302,
            exitCode: 1,
            stderrText: multiDshowOutput,
          }).child;
        }
        if (file === "powershell.exe") {
          return createFakeProbeChild({
            pid: 9303,
            exitCode: 0,
            stdoutText: JSON.stringify({
              communicationsEndpointId:
                "{0.0.1.00000000}.{BBBB2222-2222-2222-2222-222222222222}",
              consoleEndpointId:
                "{0.0.1.00000000}.{AAAA1111-1111-1111-1111-111111111111}",
            }),
          }).child;
        }
        queueMicrotask(() => activeChild.child.emit("spawn"));
        return activeChild.child;
      },
    });

    const session = await capture.start({
      signal: new AbortController().signal,
    });
    const captureCall = spawnCalls.find(
      (call) => call.file === "ffmpeg" && !call.args.includes("-list_devices"),
    );
    expect(captureCall?.args).toContain(
      "audio=@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\\wave_{bbbb2222-2222-2222-2222-222222222222}",
    );
    await session.cancel();

    // When PowerShell is unavailable (ENOENT), falls back cleanly to the first enumerated DirectShow device.
    const fallbackArgs: string[][] = [];
    const fallbackChild = createFakeChild({ pid: 9304, emitSpawn: false });
    const fallbackCapture = createDefaultAudioCapture({
      platform: "win32",
      spawnImpl: (file, args) => {
        if (file === "ffmpeg" && args.includes("-list_devices")) {
          return createFakeProbeChild({
            pid: 9305,
            exitCode: 1,
            stderrText: multiDshowOutput,
          }).child;
        }
        if (file === "powershell.exe") {
          return createFakeProbeChild({ pid: 9306, enoent: true }).child;
        }
        fallbackArgs.push([...args]);
        queueMicrotask(() => fallbackChild.child.emit("spawn"));
        return fallbackChild.child;
      },
    });
    const fallbackSession = await fallbackCapture.start({
      signal: new AbortController().signal,
    });
    expect(fallbackArgs[0]).toContain(
      "audio=@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\\wave_{aaaa1111-1111-1111-1111-111111111111}",
    );
    await fallbackSession.cancel();
  });

  it("surfaces a clear actionable error when no Windows audio capture device exists and reports unavailable when ffmpeg is missing", async () => {
    const noAudioCapture = createDefaultAudioCapture({
      platform: "win32",
      spawnImpl: (file, args) => {
        if (file === "ffmpeg" && args.includes("-list_devices")) {
          return createFakeProbeChild({
            pid: 9310,
            exitCode: 1,
            stderrText:
              '[dshow @ 000001] "Integrated Webcam" (video)\r\n' +
              "[dshow @ 000001] Could not enumerate audio only devices (or none found).\r\n",
          }).child;
        }
        return createFakeProbeChild({ pid: 9311, stdoutText: "{}" }).child;
      },
    });

    await expect(
      noAudioCapture.start({ signal: new AbortController().signal }),
    ).rejects.toThrow(
      /No Windows microphone \(DirectShow audio capture device\) was found/i,
    );

    const missingFfmpeg = createDefaultAudioCapture({
      platform: "win32",
      spawnImpl: (file) => {
        if (file === "ffmpeg") {
          return createFakeProbeChild({ pid: 9312, enoent: true }).child;
        }
        return createFakeProbeChild({ pid: 9313, stdoutText: "{}" }).child;
      },
    });

    await expect(
      missingFfmpeg.start({ signal: new AbortController().signal }),
    ).rejects.toThrow(/No local microphone capture utility is available/i);
  });

  it("captures bounded stderr and includes sanitized tail diagnostics on unexpected exit without OOM", async () => {
    const fake = createFakeChild({ pid: 9320 });
    const onError = vi.fn();
    const capture = createDefaultAudioCapture({
      platform: "darwin",
      maxStderrBytes: 128,
      spawnImpl: (_file, _args, opts) => {
        expect(opts.stdio).toEqual(["ignore", "pipe", "pipe"]);
        return fake.child;
      },
      killProcessGroup: (_pid, signal) => {
        fake.emitExit(null, signal);
      },
    });

    await capture.start({
      signal: new AbortController().signal,
      onError,
    });

    // Write far more than the 128-byte cap with ANSI escapes and control characters,
    // followed by the fatal error message at the tail.
    fake.stderr.write("warning-noise ".repeat(50));
    fake.stderr.write(
      "\u001b[31m[dshow @ 0x1] Could not find audio only device\u0007\r\n",
    );
    fake.emitExit(-5, null);

    expect(onError).toHaveBeenCalledTimes(1);
    const err = onError.mock.calls[0]?.[0] as Error;
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain("code: -5");
    expect(err.message).toContain("... ");
    expect(err.message).toContain(
      "[dshow @ 0x1] Could not find audio only device",
    );
    expect(err.message).not.toContain("\u001b");
    expect(err.message).not.toContain("\u0007");
    expect(err.message.length).toBeLessThan(260);
    expect(sanitizeCaptureStderr("  line1\r\n\tline2  ")).toBe("line1 line2");

    // Premature exit right on spawn also surfaces captured stderr diagnostics.
    let prematurePid = 9321;
    const prematureCapture = createDefaultAudioCapture({
      platform: "darwin",
      spawnImpl: () => {
        const premature = createFakeChild({
          pid: prematurePid++,
          emitSpawn: false,
        });
        queueMicrotask(() => {
          premature.stderr.write("[avfoundation] Audio device unavailable\n");
          premature.emitExit(1, null);
          premature.child.emit("spawn");
        });
        return premature.child;
      },
    });
    await expect(
      prematureCapture.start({ signal: new AbortController().signal }),
    ).rejects.toThrow(/Audio device unavailable/);
  });

  it("terminates hung Windows device probes via SIGTERM -> SIGKILL on AbortSignal and timeout without leaking processes", async () => {
    vi.useFakeTimers();
    const hungDshow = createFakeChild({
      pid: 9330,
      ignoreSigterm: true,
      emitSpawn: true,
    });
    const hungPowerShell = createFakeChild({
      pid: 9331,
      ignoreSigterm: true,
      emitSpawn: true,
    });

    const abortController = new AbortController();
    const capture = createDefaultAudioCapture({
      platform: "win32",
      sigkillGraceMs: 100,
      exitWaitTimeoutMs: 400,
      windowsProbeTimeoutMs: 5_000,
      spawnImpl: (file) =>
        file === "ffmpeg" ? hungDshow.child : hungPowerShell.child,
    });

    let settled = false;
    const startPromise = capture
      .start({ signal: abortController.signal })
      .catch((error: unknown) => {
        settled = true;
        return error;
      });

    await Promise.resolve();
    abortController.abort();
    await Promise.resolve();

    // Both probes receive SIGTERM immediately and start() waits for exit before rejecting.
    expect(hungDshow.signals).toEqual(["SIGTERM"]);
    expect(hungPowerShell.signals).toEqual(["SIGTERM"]);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(100);
    const err = await startPromise;
    expect(settled).toBe(true);
    expect(err).toBeInstanceOf(AudioCaptureAbortedError);
    expect(hungDshow.signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(hungPowerShell.signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(vi.getTimerCount()).toBe(0);

    // Timeout path terminates a hung ffmpeg -list_devices probe cleanly.
    const timedOutDshow = createFakeChild({
      pid: 9332,
      ignoreSigterm: true,
      emitSpawn: true,
    });
    const timedOutPs = createFakeChild({
      pid: 9333,
      ignoreSigterm: true,
      emitSpawn: true,
    });
    const timeoutCapture = createDefaultAudioCapture({
      platform: "win32",
      sigkillGraceMs: 100,
      exitWaitTimeoutMs: 400,
      windowsProbeTimeoutMs: 250,
      spawnImpl: (file) =>
        file === "ffmpeg" ? timedOutDshow.child : timedOutPs.child,
    });

    const timeoutPromise = timeoutCapture
      .start({ signal: new AbortController().signal })
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(250);
    expect(timedOutDshow.signals).toEqual(["SIGTERM"]);
    await vi.advanceTimersByTimeAsync(100);
    const timeoutErr = (await timeoutPromise) as Error;
    expect(timeoutErr).toBeInstanceOf(Error);
    expect(timeoutErr.message).toMatch(
      /Timed out probing Windows audio capture/i,
    );
    expect(timedOutDshow.signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(timedOutPs.signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("preserves macOS (rec -> ffmpeg avfoundation) and Linux (arecord -> rec) capture paths", async () => {
    const macCalls: Array<{ file: string; args: readonly string[] }> = [];
    const macFfmpeg = createFakeChild({ pid: 9340, emitSpawn: false });
    const macCapture = createDefaultAudioCapture({
      platform: "darwin",
      spawnImpl: (file, args) => {
        macCalls.push({ file, args: [...args] });
        if (file === "rec") {
          return createFakeProbeChild({ pid: 9341, enoent: true }).child;
        }
        queueMicrotask(() => macFfmpeg.child.emit("spawn"));
        return macFfmpeg.child;
      },
      killProcessGroup: (_pid, signal) => {
        macFfmpeg.emitExit(null, signal);
      },
    });
    const macSession = await macCapture.start({
      signal: new AbortController().signal,
    });
    expect(macCalls.map((c) => c.file)).toEqual(["rec", "ffmpeg"]);
    expect(macCalls[1]?.args).toEqual(
      expect.arrayContaining(["-f", "avfoundation", "-i", ":0"]),
    );
    await macSession.cancel();

    const linuxCalls: Array<{ file: string; args: readonly string[] }> = [];
    const linuxArecord = createFakeChild({ pid: 9342 });
    const linuxCapture = createDefaultAudioCapture({
      platform: "linux",
      spawnImpl: (file, args) => {
        linuxCalls.push({ file, args: [...args] });
        return linuxArecord.child;
      },
      killProcessGroup: (_pid, signal) => {
        linuxArecord.emitExit(null, signal);
      },
    });
    const linuxSession = await linuxCapture.start({
      signal: new AbortController().signal,
    });
    expect(linuxCalls.map((c) => c.file)).toEqual(["arecord"]);
    await linuxSession.cancel();
  });

  it("P2-4: declares [PreserveSig] on Core Audio COM vtable methods, queries WinMM preferred device via DRVM_MAPPER_PREFERRED_GET, and ranks 31-char WinMM hints strictly forward", () => {
    // COM interop vtable declarations MUST carry [PreserveSig] for HRESULT int returns.
    expect(WINDOWS_DEFAULT_AUDIO_ENDPOINT_PS).toMatch(
      /\[PreserveSig\]\s*int Activate\(/,
    );
    expect(WINDOWS_DEFAULT_AUDIO_ENDPOINT_PS).toMatch(
      /\[PreserveSig\]\s*int OpenPropertyStore\(/,
    );
    expect(WINDOWS_DEFAULT_AUDIO_ENDPOINT_PS).toMatch(
      /\[PreserveSig\]\s*int GetId\(/,
    );
    expect(WINDOWS_DEFAULT_AUDIO_ENDPOINT_PS).toMatch(
      /\[PreserveSig\]\s*int EnumAudioEndpoints\(/,
    );
    expect(WINDOWS_DEFAULT_AUDIO_ENDPOINT_PS).toMatch(
      /\[PreserveSig\]\s*int GetDefaultAudioEndpoint\(/,
    );

    // WinMM fallback MUST query the preferred device ID via DRVM_MAPPER_PREFERRED_GET (0x2015)
    // and WAVE_MAPPER (0xFFFFFFFFu), never blindly querying device index 0.
    expect(WINDOWS_DEFAULT_AUDIO_ENDPOINT_PS).toContain(
      "DRVM_MAPPER_PREFERRED_GET = 0x2015u",
    );
    expect(WINDOWS_DEFAULT_AUDIO_ENDPOINT_PS).toContain(
      "WAVE_MAPPER = 0xFFFFFFFFu",
    );
    expect(WINDOWS_DEFAULT_AUDIO_ENDPOINT_PS).toContain("waveInMessage(");
    expect(WINDOWS_DEFAULT_AUDIO_ENDPOINT_PS).not.toContain(
      "waveInGetDevCapsW(UIntPtr.Zero",
    );

    // 31-char truncated WinMM hint ending with trailing space MUST NOT match short "Mic"
    // and MUST rank the true full DirectShow friendly name first.
    const rawHint = "Microphone Array (Realtek High ";
    expect(rawHint.length).toBe(31);
    const parsedHint = parseWindowsDefaultAudioEndpointOutput(
      JSON.stringify({ defaultDeviceName: rawHint }),
    );
    expect(parsedHint).toEqual({ defaultDeviceName: rawHint });

    const shortMic = { name: "Mic" };
    const realtekArray = {
      name: "Microphone Array (Realtek High Definition Audio)",
    };
    const otherMic = { name: "Webcam Microphone" };

    expect(
      selectWindowsDshowAudioDevices(
        [shortMic, otherMic, realtekArray],
        parsedHint,
      ),
    ).toEqual([realtekArray, shortMic, otherMic]);

    // A non-truncated short WinMM hint ("Mic") must only match exact "Mic", never prefix-match "Microphone Array...".
    expect(
      selectWindowsDshowAudioDevices([realtekArray, shortMic], {
        defaultDeviceName: "Mic",
      }),
    ).toEqual([shortMic, realtekArray]);
  });

  it("P2-5: fails over to microphone #2 when microphone #1 exits early with Device busy and preserves first PCM bytes without loss", async () => {
    const multiDshowOutput = [
      '[dshow @ 000001] "Busy Primary Mic" (audio)',
      '[dshow @ 000001]   Alternative name "@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\\wave_{aaaa1111-1111-1111-1111-111111111111}"',
      '[dshow @ 000001] "Fallback USB Mic" (audio)',
      '[dshow @ 000001]   Alternative name "@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\\wave_{bbbb2222-2222-2222-2222-222222222222}"',
    ].join("\r\n");

    const attemptedInputs: string[] = [];
    const mic1 = createFakeChild({ pid: 9501, emitSpawn: false });
    const mic2 = createFakeChild({ pid: 9502, emitSpawn: false });

    const capture = createDefaultAudioCapture({
      platform: "win32",
      startupProbeTimeoutMs: 500,
      spawnImpl: (file, args) => {
        if (file === "ffmpeg" && args.includes("-list_devices")) {
          return createFakeProbeChild({
            pid: 9500,
            exitCode: 1,
            stderrText: multiDshowOutput,
          }).child;
        }
        if (file === "powershell.exe") {
          return createFakeProbeChild({ pid: 9503, stdoutText: "{}" }).child;
        }
        const inputArg = args[args.indexOf("-i") + 1] ?? "";
        attemptedInputs.push(inputArg);
        if (attemptedInputs.length === 1) {
          queueMicrotask(() => {
            mic1.child.emit("spawn");
            mic1.stderr.write(
              "[dshow @ 000001] Could not run filter: Device busy\r\n",
            );
            mic1.emitExit(1, null);
          });
          return mic1.child;
        }
        queueMicrotask(() => {
          mic2.child.emit("spawn");
          // First PCM bytes commit mic2 immediately without waiting for startupProbeTimeoutMs.
          mic2.stdout.write(Buffer.from([0x11, 0x22, 0x33, 0x44]));
        });
        return mic2.child;
      },
    });

    const session = await capture.start({
      signal: new AbortController().signal,
    });
    expect(attemptedInputs).toEqual([
      "audio=@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\\wave_{aaaa1111-1111-1111-1111-111111111111}",
      "audio=@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\\wave_{bbbb2222-2222-2222-2222-222222222222}",
    ]);
    mic2.stdout.write(Buffer.from([0x55, 0x66]));
    const wav = await session.stop();
    expect(wav).not.toBeNull();
    expect(wav!.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(wav!.subarray(44)).toEqual(
      Buffer.from([0x11, 0x22, 0x33, 0x44, 0x55, 0x66]),
    );

    // If ALL candidates exit early with Device busy, rejects with AudioCaptureError carrying the diagnostic.
    const allBusyCapture = createDefaultAudioCapture({
      platform: "win32",
      startupProbeTimeoutMs: 500,
      spawnImpl: (file, args) => {
        if (file === "ffmpeg" && args.includes("-list_devices")) {
          return createFakeProbeChild({
            pid: 9510,
            exitCode: 1,
            stderrText: multiDshowOutput,
          }).child;
        }
        if (file === "powershell.exe") {
          return createFakeProbeChild({ pid: 9511, stdoutText: "{}" }).child;
        }
        const failing = createFakeChild({ pid: 9512, emitSpawn: false });
        queueMicrotask(() => {
          failing.child.emit("spawn");
          failing.stderr.write("[dshow] Device busy\r\n");
          failing.emitExit(1, null);
        });
        return failing.child;
      },
    });

    await expect(
      allBusyCapture.start({ signal: new AbortController().signal }),
    ).rejects.toMatchObject({
      name: "AudioCaptureError",
      code: "device_open_failed",
      message: expect.stringMatching(/Device busy/i),
    } satisfies Partial<AudioCaptureError>);
  });

  it("P2-6: terminates full Windows probe process tree (parent powershell.exe + descendant csc.exe) via taskkill /PID /T /F on abort", async () => {
    // Part A: verify createWindowsTaskkillTreeKiller invokes taskkill with exact safe flags and bounded timeout.
    const taskkillCalls: Array<{
      file: string;
      args: readonly string[];
      options: Record<string, unknown>;
    }> = [];
    const killer = createWindowsTaskkillTreeKiller(500, (file, args, opts) => {
      taskkillCalls.push({ file, args: [...args], options: { ...opts } });
      const proc = createFakeChild({ pid: 9600, emitSpawn: false });
      queueMicrotask(() => proc.emitExit(0, null));
      return proc.child;
    });
    await killer(9601);
    expect(taskkillCalls).toEqual([
      {
        file: "taskkill",
        args: ["/PID", "9601", "/T", "/F"],
        options: {
          stdio: "ignore",
          detached: false,
          shell: false,
          windowsHide: true,
        },
      },
    ]);

    // Part B: simulate powershell.exe (pid 9611) spawning descendant csc.exe (pid 9612);
    // aborting kills the entire tree via killWindowsProcessTree BEFORE direct child.kill().
    const events: string[] = [];
    let cscAlive = true;
    const hungDshow = createFakeChild({
      pid: 9610,
      ignoreSigterm: true,
      emitSpawn: true,
    });
    const hungPowerShell = createFakeChild({
      pid: 9611,
      ignoreSigterm: true,
      emitSpawn: true,
    });

    const killWindowsProcessTree = vi.fn(async (pid: number) => {
      events.push(`tree_kill:${pid}`);
      if (pid === 9611) {
        expect(hungPowerShell.signals).toEqual([]);
        cscAlive = false;
        hungPowerShell.emitExit(1, null);
      } else if (pid === 9610) {
        hungDshow.emitExit(1, null);
      }
    });

    const abortController = new AbortController();
    const capture = createDefaultAudioCapture({
      platform: "win32",
      sigkillGraceMs: 100,
      exitWaitTimeoutMs: 400,
      windowsProbeTimeoutMs: 5_000,
      spawnImpl: (file) =>
        file === "ffmpeg" ? hungDshow.child : hungPowerShell.child,
      killWindowsProcessTree,
    });

    const startPromise = capture
      .start({ signal: abortController.signal })
      .catch((err: unknown) => err);
    await Promise.resolve();
    abortController.abort();

    const err = await startPromise;
    expect(err).toBeInstanceOf(AudioCaptureAbortedError);
    expect(cscAlive).toBe(false);
    expect(killWindowsProcessTree).toHaveBeenCalledWith(9610);
    expect(killWindowsProcessTree).toHaveBeenCalledWith(9611);
    expect(events).toContain("tree_kill:9611");
  });

  it("P3-2: preserves duplicate USB device names distinctly and skips/rejects unsafe colon-delimited names without Alternative name", async () => {
    const duplicateAndColonOutput = [
      '[dshow @ 000001] "USB Audio Device" (audio)',
      '[dshow @ 000001]   Alternative name "@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\\wave_{11111111-1111-1111-1111-111111111111}"',
      '[dshow @ 000001] "USB Audio Device" (audio)',
      '[dshow @ 000001]   Alternative name "@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\\wave_{22222222-2222-2222-2222-222222222222}"',
      '[dshow @ 000001] "Unsafe Line In: 1-2" (audio)',
      '[dshow @ 000001] "Safe Line In: 3-4" (audio)',
      '[dshow @ 000001]   Alternative name "@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\\wave_{33333333-3333-3333-3333-333333333333}"',
    ].join("\r\n");

    const parsed = parseWindowsDshowAudioDevices(duplicateAndColonOutput);
    expect(parsed).toEqual([
      {
        name: "USB Audio Device",
        alternativeName:
          "@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\\wave_{11111111-1111-1111-1111-111111111111}",
      },
      {
        name: "USB Audio Device",
        alternativeName:
          "@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\\wave_{22222222-2222-2222-2222-222222222222}",
      },
      {
        name: "Safe Line In: 3-4",
        alternativeName:
          "@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\\wave_{33333333-3333-3333-3333-333333333333}",
      },
    ]);

    expect(isSafeWindowsDshowAudioDevice({ name: "Unsafe Line In: 1-2" })).toBe(
      false,
    );
    expect(() =>
      formatWindowsDshowAudioInput({ name: "Unsafe Line In: 1-2" }),
    ).toThrow(/colon delimiter/i);

    // Duplicate friendly names without Alternative name receive distinct duplicateIndex & -audio_device_number.
    const legacyDuplicates = [
      "[dshow @ 000002] DirectShow audio devices",
      '[dshow @ 000002]  "USB Audio Device"',
      '[dshow @ 000002]  "USB Audio Device"',
    ].join("\n");
    expect(parseWindowsDshowAudioDevices(legacyDuplicates)).toEqual([
      { name: "USB Audio Device" },
      { name: "USB Audio Device", duplicateIndex: 1 },
    ]);

    // When first duplicate fails with Device busy, second duplicate passes `-audio_device_number 1`.
    const seenArgs: string[][] = [];
    const capture = createDefaultAudioCapture({
      platform: "win32",
      startupProbeTimeoutMs: 500,
      spawnImpl: (file, args) => {
        if (file === "ffmpeg" && args.includes("-list_devices")) {
          return createFakeProbeChild({
            pid: 9650,
            exitCode: 1,
            stderrText: legacyDuplicates,
          }).child;
        }
        if (file === "powershell.exe") {
          return createFakeProbeChild({ pid: 9651, stdoutText: "{}" }).child;
        }
        seenArgs.push([...args]);
        const proc = createFakeChild({ pid: 9652, emitSpawn: false });
        queueMicrotask(() => {
          proc.child.emit("spawn");
          if (seenArgs.length === 1) {
            proc.stderr.write("Device busy\n");
            proc.emitExit(1, null);
          } else {
            proc.stdout.write(Buffer.from([1, 2, 3, 4]));
          }
        });
        return proc.child;
      },
    });
    const session = await capture.start({
      signal: new AbortController().signal,
    });
    expect(seenArgs).toHaveLength(2);
    expect(seenArgs[0]).not.toContain("-audio_device_number");
    expect(seenArgs[1]).toEqual(
      expect.arrayContaining([
        "-audio_device_number",
        "1",
        "-i",
        "audio=USB Audio Device",
      ]),
    );
    await session.cancel();
  });

  it("P3-3: waits through close for trailing stderr arriving after exit and falls back cleanly on grace timeout", async () => {
    vi.useFakeTimers();
    const emitter = new EventEmitter();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let exitCode: number | null = null;
    const child = Object.defineProperties(
      emitter,
      Object.getOwnPropertyDescriptors({
        pid: 9701,
        stdout,
        stderr,
        get exitCode() {
          return exitCode;
        },
        get signalCode() {
          return null;
        },
        killed: false,
        kill: vi.fn(() => true),
      }),
    ) as unknown as ChildProcess;

    const onError = vi.fn();
    const capture = createDefaultAudioCapture({
      platform: "darwin",
      stderrCloseGraceMs: 100,
      spawnImpl: () => {
        queueMicrotask(() => {
          emitter.emit("spawn");
          stdout.write(Buffer.from([1, 2]));
        });
        return child;
      },
    });

    await capture.start({
      signal: new AbortController().signal,
      onError,
    });

    // Emit 'exit' BEFORE trailing stderr arrives and BEFORE 'close'.
    exitCode = 1;
    emitter.emit("exit", 1, null);
    expect(onError).not.toHaveBeenCalled();

    // Trailing stderr arrives after exit, followed by close.
    stderr.write("[avfoundation] trailing diagnostic after exit\n");
    stderr.end();
    emitter.emit("close", 1, null);

    expect(onError).toHaveBeenCalledTimes(1);
    const err = onError.mock.calls[0]?.[0] as Error;
    expect(err.message).toContain("trailing diagnostic after exit");
    expect(vi.getTimerCount()).toBe(0);

    // If 'close' never arrives (e.g. grandchild kept stderr open), grace timer finalizes cleanly.
    const emitter2 = new EventEmitter();
    const stdout2 = new PassThrough();
    const stderr2 = new PassThrough();
    let exitCode2: number | null = null;
    const child2 = Object.defineProperties(
      emitter2,
      Object.getOwnPropertyDescriptors({
        pid: 9702,
        stdout: stdout2,
        stderr: stderr2,
        get exitCode() {
          return exitCode2;
        },
        get signalCode() {
          return null;
        },
        killed: false,
        kill: vi.fn(() => true),
      }),
    ) as unknown as ChildProcess;

    const onError2 = vi.fn();
    const capture2 = createDefaultAudioCapture({
      platform: "darwin",
      stderrCloseGraceMs: 80,
      spawnImpl: () => {
        queueMicrotask(() => {
          emitter2.emit("spawn");
          stdout2.write(Buffer.from([3, 4]));
        });
        return child2;
      },
    });
    await capture2.start({
      signal: new AbortController().signal,
      onError: onError2,
    });
    exitCode2 = 2;
    emitter2.emit("exit", 2, null);
    stderr2.write("[rec] delayed before grace expiry\n");
    expect(onError2).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(80);
    expect(onError2).toHaveBeenCalledTimes(1);
    expect((onError2.mock.calls[0]?.[0] as Error).message).toContain(
      "delayed before grace expiry",
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it("P3-4: zeroizes the temporary 8192-byte Buffer.concat copy inside createBoundedStderrCollector.readSanitized()", () => {
    const collector = createBoundedStderrCollector(8_192);
    const payload = Buffer.alloc(8_192, 0x41); // 8 KiB of 'A'
    collector.push(payload);

    const concatResults: Buffer[] = [];
    const origConcat = Buffer.concat.bind(Buffer);
    const concatSpy = vi
      .spyOn(Buffer, "concat")
      .mockImplementation((list, totalLength) => {
        const result = origConcat(list, totalLength);
        concatResults.push(result);
        return result;
      });

    try {
      const sanitized = collector.readSanitized();
      expect(sanitized.length).toBeGreaterThan(0);
      expect(concatResults).toHaveLength(1);
      expect(concatResults[0]!.byteLength).toBe(8_192);
      expect(concatResults[0]!.every((b) => b === 0)).toBe(true);
    } finally {
      concatSpy.mockRestore();
      collector.clear();
    }
  });

  it("ranks a 31-unit WinMM truncated hint with a trailing space ahead of a shorter trimmed device name", () => {
    const truncatedHint = "Studio Microphone (USB) Desk 1 ";
    expect(truncatedHint.length).toBe(31);

    const parsedHint = parseWindowsDefaultAudioEndpointOutput(
      JSON.stringify({ defaultDeviceName: truncatedHint }),
    );
    expect(parsedHint).toEqual({ defaultDeviceName: truncatedHint });

    const shorterTrimmed = { name: "Studio Microphone (USB) Desk 1" };
    const longerPrefixMatch = { name: "Studio Microphone (USB) Desk 1 Front" };

    // A 31-unit hint ending in a space must match the longer exact-prefix device
    // ahead of the shorter 30-unit trimmed name.
    expect(
      selectWindowsDshowAudioDevices(
        [shorterTrimmed, longerPrefixMatch],
        parsedHint,
      ),
    ).toEqual([longerPrefixMatch, shorterTrimmed]);

    // A non-truncated hint (< 31 units) continues to rank the exact trimmed match first.
    const nonTruncatedHint = "Studio Microphone (USB) Desk 1";
    expect(nonTruncatedHint.length).toBe(30);
    expect(
      selectWindowsDshowAudioDevices([longerPrefixMatch, shorterTrimmed], {
        defaultDeviceName: nonTruncatedHint,
      }),
    ).toEqual([shorterTrimmed, longerPrefixMatch]);

    // An exact untrimmed 31-unit match ranks ahead of a longer prefix candidate.
    const exact31NoTrailingSpace = { name: "Studio Microphone (USB) Desk 10" };
    const longer31NoTrailingSpace = {
      name: "Studio Microphone (USB) Desk 10 Front",
    };
    expect(exact31NoTrailingSpace.name.length).toBe(31);
    expect(
      selectWindowsDshowAudioDevices(
        [longer31NoTrailingSpace, exact31NoTrailingSpace],
        { defaultDeviceName: exact31NoTrailingSpace.name },
      ),
    ).toEqual([exact31NoTrailingSpace, longer31NoTrailingSpace]);

    const exact31TrailingSpace = { name: truncatedHint };
    expect(
      selectWindowsDshowAudioDevices(
        [longerPrefixMatch, exact31TrailingSpace],
        parsedHint,
      ),
    ).toEqual([exact31TrailingSpace, longerPrefixMatch]);
  });

  it("preserves pending stderr diagnostics through close and grace timeout when stop() intervenes after unexpected exit", async () => {
    vi.useFakeTimers();

    // Case A: stderr arrives between exit and close while stop() is awaiting finalization.
    const emitter = new EventEmitter();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let exitCode: number | null = null;
    const child = Object.defineProperties(
      emitter,
      Object.getOwnPropertyDescriptors({
        pid: 9801,
        stdout,
        stderr,
        get exitCode() {
          return exitCode;
        },
        get signalCode() {
          return null;
        },
        killed: false,
        kill: vi.fn(() => true),
      }),
    ) as unknown as ChildProcess;

    const allocatedBuffers: Buffer[] = [];
    const origFrom = Buffer.from.bind(Buffer);
    const fromSpy = vi.spyOn(Buffer, "from").mockImplementation((...args) => {
      const buf = (origFrom as (...inner: unknown[]) => Buffer<ArrayBuffer>)(
        ...args,
      );
      if (args[0] instanceof Uint8Array) {
        allocatedBuffers.push(buf);
      }
      return buf;
    });

    try {
      const onError = vi.fn();
      const capture = createDefaultAudioCapture({
        platform: "darwin",
        stderrCloseGraceMs: 100,
        spawnImpl: () => {
          queueMicrotask(() => {
            emitter.emit("spawn");
            stdout.write(origFrom([1, 2, 3, 4]));
          });
          return child;
        },
      });

      const session = await capture.start({
        signal: new AbortController().signal,
        onError,
      });

      // Child exits unexpectedly before trailing stderr and close arrive.
      exitCode = 1;
      emitter.emit("exit", 1, null);
      expect(onError).not.toHaveBeenCalled();

      // Caller invokes stop() during the exit -> close window.
      let stopSettled = false;
      const stopPromise = session.stop().then((result) => {
        stopSettled = true;
        return result;
      });
      await Promise.resolve();
      expect(stopSettled).toBe(false);
      expect(onError).not.toHaveBeenCalled();

      // Trailing stderr arrives and close completes finalization.
      stderr.write(
        origFrom("[dshow] Audio endpoint disconnected during capture\n"),
      );
      stderr.end();
      emitter.emit("close", 1, null);

      await expect(stopPromise).resolves.toBeNull();
      expect(stopSettled).toBe(true);
      expect(onError).toHaveBeenCalledTimes(1);
      const err = onError.mock.calls[0]?.[0] as Error | undefined;
      expect(err).toBeInstanceOf(Error);
      expect(err?.message).toContain(
        "Audio endpoint disconnected during capture",
      );
      expect(allocatedBuffers.length).toBeGreaterThan(0);
      expect(allocatedBuffers.every((buf) => buf.every((b) => b === 0))).toBe(
        true,
      );
      expect(vi.getTimerCount()).toBe(0);

      // Case B: close never fires while stop() intervenes -> grace timer preserves stderr and zeroizes buffers.
      const emitter2 = new EventEmitter();
      const stdout2 = new PassThrough();
      const stderr2 = new PassThrough();
      let exitCode2: number | null = null;
      const child2 = Object.defineProperties(
        emitter2,
        Object.getOwnPropertyDescriptors({
          pid: 9802,
          stdout: stdout2,
          stderr: stderr2,
          get exitCode() {
            return exitCode2;
          },
          get signalCode() {
            return null;
          },
          killed: false,
          kill: vi.fn(() => true),
        }),
      ) as unknown as ChildProcess;

      const onError2 = vi.fn();
      const capture2 = createDefaultAudioCapture({
        platform: "darwin",
        stderrCloseGraceMs: 80,
        spawnImpl: () => {
          queueMicrotask(() => {
            emitter2.emit("spawn");
            stdout2.write(origFrom([5, 6, 7, 8]));
          });
          return child2;
        },
      });

      const session2 = await capture2.start({
        signal: new AbortController().signal,
        onError: onError2,
      });

      exitCode2 = 2;
      emitter2.emit("exit", 2, null);
      const stopPromise2 = session2.stop();
      stderr2.write(
        origFrom("[rec] trailing stderr finalized on grace expiry\n"),
      );
      await Promise.resolve();
      expect(onError2).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(80);
      await expect(stopPromise2).resolves.toBeNull();
      expect(onError2).toHaveBeenCalledTimes(1);
      expect((onError2.mock.calls[0]?.[0] as Error).message).toContain(
        "trailing stderr finalized on grace expiry",
      );
      expect(allocatedBuffers.every((buf) => buf.every((b) => b === 0))).toBe(
        true,
      );
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      fromSpy.mockRestore();
    }
  });

  it("kills the spawned child and preserves stderr diagnostics on post-spawn error in trySpawnCapture, allowing clean failover", async () => {
    const multiDshowOutput = [
      '[dshow @ 000001] "Busy Primary Mic" (audio)',
      '[dshow @ 000001]   Alternative name "@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\\wave_{aaaa1111-1111-1111-1111-111111111111}"',
      '[dshow @ 000001] "Fallback USB Mic" (audio)',
      '[dshow @ 000001]   Alternative name "@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\\wave_{bbbb2222-2222-2222-2222-222222222222}"',
    ].join("\r\n");

    // Case A: candidate #1 emits a post-spawn error after stderr "Device busy" ->
    // child #1 is killed and failover to candidate #2 succeeds cleanly.
    const mic1 = createFakeChild({
      pid: 9901,
      ignoreSigterm: true,
      emitSpawn: false,
    });
    const mic2 = createFakeChild({ pid: 9902, emitSpawn: false });
    const killedTreePids: number[] = [];
    const attemptedInputs: string[] = [];

    const failoverCapture = createDefaultAudioCapture({
      platform: "win32",
      startupProbeTimeoutMs: 500,
      killWindowsProcessTree: vi.fn(async (pid: number) => {
        killedTreePids.push(pid);
        if (pid === 9901) {
          mic1.emitExit(null, "SIGKILL");
        } else if (pid === 9902) {
          mic2.emitExit(null, "SIGTERM");
        }
      }),
      spawnImpl: (file, args) => {
        if (file === "ffmpeg" && args.includes("-list_devices")) {
          return createFakeProbeChild({
            pid: 9900,
            exitCode: 1,
            stderrText: multiDshowOutput,
          }).child;
        }
        if (file === "powershell.exe") {
          return createFakeProbeChild({ pid: 9903, stdoutText: "{}" }).child;
        }
        attemptedInputs.push(args[args.indexOf("-i") + 1] ?? "");
        if (attemptedInputs.length === 1) {
          queueMicrotask(() => {
            mic1.child.emit("spawn");
            mic1.stderr.write("[dshow] Device busy\r\n");
            mic1.child.emit("error", new Error("pipe broken"));
          });
          return mic1.child;
        }
        queueMicrotask(() => {
          mic2.child.emit("spawn");
          mic2.stdout.write(Buffer.from([0x11, 0x22, 0x33, 0x44]));
        });
        return mic2.child;
      },
    });

    const session = await failoverCapture.start({
      signal: new AbortController().signal,
    });
    expect(killedTreePids).toEqual([9901]);
    expect(attemptedInputs).toHaveLength(2);
    const wav = await session.stop();
    expect(wav?.subarray(44)).toEqual(Buffer.from([0x11, 0x22, 0x33, 0x44]));

    // Case B: when every candidate fails with a post-spawn error after emitting
    // "Device busy" on stderr, the spawned child is killed, "Device busy" is
    // preserved in failure diagnostics, and stderr buffers are zeroized.
    const allocatedStderrBuffers: Buffer[] = [];
    const origFrom = Buffer.from.bind(Buffer);
    const fromSpy = vi.spyOn(Buffer, "from").mockImplementation((...args) => {
      const buf = (origFrom as (...inner: unknown[]) => Buffer<ArrayBuffer>)(
        ...args,
      );
      if (args[0] instanceof Uint8Array) {
        allocatedStderrBuffers.push(buf);
      }
      return buf;
    });

    try {
      const singleDshowOutput = [
        '[dshow @ 000001] "Busy Primary Mic" (audio)',
        '[dshow @ 000001]   Alternative name "@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\\wave_{aaaa1111-1111-1111-1111-111111111111}"',
      ].join("\r\n");
      const failingChild = createFakeChild({
        pid: 9911,
        ignoreSigterm: true,
        emitSpawn: false,
      });
      const killWindowsProcessTree = vi.fn(async (pid: number) => {
        if (pid === 9911) {
          failingChild.emitExit(null, "SIGKILL");
        }
      });

      const allFailedCapture = createDefaultAudioCapture({
        platform: "win32",
        startupProbeTimeoutMs: 500,
        killWindowsProcessTree,
        spawnImpl: (file, args) => {
          if (file === "ffmpeg" && args.includes("-list_devices")) {
            return createFakeProbeChild({
              pid: 9910,
              exitCode: 1,
              stderrText: singleDshowOutput,
            }).child;
          }
          if (file === "powershell.exe") {
            return createFakeProbeChild({ pid: 9912, stdoutText: "{}" }).child;
          }
          queueMicrotask(() => {
            failingChild.child.emit("spawn");
            failingChild.stderr.write(origFrom("[dshow] Device busy\r\n"));
            failingChild.child.emit("error", new Error("pipe broken"));
          });
          return failingChild.child;
        },
      });

      await expect(
        allFailedCapture.start({ signal: new AbortController().signal }),
      ).rejects.toMatchObject({
        name: "AudioCaptureError",
        code: "device_open_failed",
        message: expect.stringMatching(/pipe broken.*Device busy/i),
      } satisfies Partial<AudioCaptureError>);
      expect(killWindowsProcessTree).toHaveBeenCalledWith(9911);
      expect(allocatedStderrBuffers.length).toBeGreaterThan(0);
      expect(
        allocatedStderrBuffers.every((buf) => buf.every((b) => b === 0)),
      ).toBe(true);
    } finally {
      fromSpy.mockRestore();
    }
  });

  it("preserves exact untrimmed quoted DirectShow device names across modern and legacy parsing, ranking, duplicate indexing, and ffmpeg capture arguments", async () => {
    const exactTrailingSpace = "Studio Microphone (USB) Desk 1 ";
    const longerPrefix = "Studio Microphone (USB) Desk 1 Front";
    const shorterTrimmed = "Studio Microphone (USB) Desk 1";
    expect(exactTrailingSpace.length).toBe(31);
    expect(shorterTrimmed.length).toBe(30);

    const modernOutput = [
      `[dshow @ 000001] "${longerPrefix}" (audio)`,
      `[dshow @ 000001] "${exactTrailingSpace}" (audio)`,
      '[dshow @ 000001] "   " (audio)',
    ].join("\r\n");

    const legacyOutput = [
      "[dshow @ 000002] DirectShow audio devices",
      `[dshow @ 000002]  "${longerPrefix}"`,
      `[dshow @ 000002]  "${exactTrailingSpace}"`,
      '[dshow @ 000002]  "   "',
    ].join("\n");

    const parsedHint = parseWindowsDefaultAudioEndpointOutput(
      JSON.stringify({ defaultDeviceName: exactTrailingSpace }),
    );
    expect(parsedHint).toEqual({ defaultDeviceName: exactTrailingSpace });

    for (const dshowOutput of [modernOutput, legacyOutput]) {
      const parsed = parseWindowsDshowAudioDevices(dshowOutput);
      expect(parsed).toEqual([
        { name: longerPrefix },
        { name: exactTrailingSpace },
      ]);

      const ranked = selectWindowsDshowAudioDevices(parsed, parsedHint);
      expect(ranked).toEqual([
        { name: exactTrailingSpace },
        { name: longerPrefix },
      ]);
      expect(formatWindowsDshowAudioInput(ranked[0]!)).toBe(
        `audio=${exactTrailingSpace}`,
      );

      const capturedArgs: string[][] = [];
      const captureChild = createFakeChild({ pid: 9951, emitSpawn: false });
      const capture = createDefaultAudioCapture({
        platform: "win32",
        spawnImpl: (file, args) => {
          if (file === "ffmpeg" && args.includes("-list_devices")) {
            return createFakeProbeChild({
              pid: 9950,
              exitCode: 1,
              stderrText: dshowOutput,
            }).child;
          }
          if (file === "powershell.exe") {
            return createFakeProbeChild({
              pid: 9952,
              stdoutText: JSON.stringify({
                defaultDeviceName: exactTrailingSpace,
              }),
            }).child;
          }
          capturedArgs.push([...args]);
          queueMicrotask(() => {
            captureChild.child.emit("spawn");
            captureChild.stdout.write(Buffer.from([1, 2, 3, 4]));
          });
          return captureChild.child;
        },
      });

      const session = await capture.start({
        signal: new AbortController().signal,
      });
      expect(capturedArgs).toHaveLength(1);
      const inputFlagIndex = capturedArgs[0]!.indexOf("-i");
      expect(inputFlagIndex).toBeGreaterThan(-1);
      expect(capturedArgs[0]![inputFlagIndex + 1]).toBe(
        `audio=${exactTrailingSpace}`,
      );
      await session.cancel();
    }

    // When the 31-unit trailing-space device is NOT present (only the 30-unit
    // trimmed name and the 36-unit longer prefix exist), the 31-unit WinMM hint
    // still ranks the longer prefix device first end-to-end.
    const trimmedVsLongerOutput = [
      `[dshow @ 000003] "${shorterTrimmed}" (audio)`,
      `[dshow @ 000003] "${longerPrefix}" (audio)`,
    ].join("\r\n");
    const parsedTrimmedVsLonger = parseWindowsDshowAudioDevices(
      trimmedVsLongerOutput,
    );
    expect(
      selectWindowsDshowAudioDevices(parsedTrimmedVsLonger, parsedHint),
    ).toEqual([{ name: longerPrefix }, { name: shorterTrimmed }]);

    const fallbackCapturedArgs: string[][] = [];
    const fallbackChild = createFakeChild({ pid: 9961, emitSpawn: false });
    const fallbackCapture = createDefaultAudioCapture({
      platform: "win32",
      spawnImpl: (file, args) => {
        if (file === "ffmpeg" && args.includes("-list_devices")) {
          return createFakeProbeChild({
            pid: 9960,
            exitCode: 1,
            stderrText: trimmedVsLongerOutput,
          }).child;
        }
        if (file === "powershell.exe") {
          return createFakeProbeChild({
            pid: 9962,
            stdoutText: JSON.stringify({
              defaultDeviceName: exactTrailingSpace,
            }),
          }).child;
        }
        fallbackCapturedArgs.push([...args]);
        queueMicrotask(() => {
          fallbackChild.child.emit("spawn");
          fallbackChild.stdout.write(Buffer.from([1, 2, 3, 4]));
        });
        return fallbackChild.child;
      },
    });
    const fallbackSession = await fallbackCapture.start({
      signal: new AbortController().signal,
    });
    const fallbackInputIdx = fallbackCapturedArgs[0]!.indexOf("-i");
    expect(fallbackCapturedArgs[0]![fallbackInputIdx + 1]).toBe(
      `audio=${longerPrefix}`,
    );
    await fallbackSession.cancel();

    // Exact untrimmed duplicate counting distinguishes "Desk 1 " from "Desk 1",
    // increments duplicateIndex for identical trailing-space names, preserves
    // quoted Alternative names verbatim, and rejects whitespace-only names.
    const dupAndAltOutput = [
      `[dshow @ 000004] "${exactTrailingSpace}" (audio)`,
      `[dshow @ 000004] "${shorterTrimmed}" (audio)`,
      `[dshow @ 000004] "${exactTrailingSpace}" (audio)`,
      '[dshow @ 000004] "Alt Spaced Mic " (audio)',
      '[dshow @ 000004]   Alternative name "@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\\wave_{12345678-1234-1234-1234-1234567890ab} "',
    ].join("\r\n");
    const parsedDupAndAlt = parseWindowsDshowAudioDevices(dupAndAltOutput);
    expect(parsedDupAndAlt).toEqual([
      { name: exactTrailingSpace },
      { name: shorterTrimmed },
      { name: exactTrailingSpace, duplicateIndex: 1 },
      {
        name: "Alt Spaced Mic ",
        alternativeName:
          "@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\\wave_{12345678-1234-1234-1234-1234567890ab} ",
      },
    ]);
    expect(formatWindowsDshowAudioInput(parsedDupAndAlt[3]!)).toBe(
      "audio=@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\\wave_{12345678-1234-1234-1234-1234567890ab} ",
    );
    expect(isSafeWindowsDshowAudioDevice({ name: exactTrailingSpace })).toBe(
      true,
    );
    expect(isSafeWindowsDshowAudioDevice({ name: "   " })).toBe(false);
    expect(() => formatWindowsDshowAudioInput({ name: "   " })).toThrow();

    // Non-truncated hints prefer exact untrimmed names ahead of trimmed matches.
    expect(
      selectWindowsDshowAudioDevices(
        [{ name: "USB Mic" }, { name: "USB Mic " }],
        { defaultDeviceName: "USB Mic " },
      ),
    ).toEqual([{ name: "USB Mic " }, { name: "USB Mic" }]);
  });

  it("#2981: parses modern FFmpeg 7/8/9 [in#N @ ...] and [in#N/dshow @ ...] DirectShow outputs while rejecting unrelated prefixes and unsafe names", () => {
    // Exact Windows 11 FFmpeg 9.0.2-full_build-www.gyan.dev output (escaped CJK for English-only repo rule).
    const edifierMic = "\u9ea6\u514b\u98ce (EDIFIER ZX3)";
    const edifierAlt =
      "@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\\wave_{D14D5782-2DF1-4D14-83AA-2593BCF67775}";
    const win11Ffmpeg9Output = [
      `[in#0 @ 0000022eed515ac0] "${edifierMic}" (audio)`,
      `[in#0 @ 0000022eed515ac0]   Alternative name "${edifierAlt}"`,
      "[in#0 @ 0000022eed515ac0] Error opening input: Immediate exit requested",
      "Error opening input file dummy.",
    ].join("\r\n");

    const parsedFfmpeg9 = parseWindowsDshowAudioDevices(win11Ffmpeg9Output);
    expect(parsedFfmpeg9).toEqual([
      {
        name: edifierMic,
        alternativeName: edifierAlt,
      },
    ]);
    expect(formatWindowsDshowAudioInput(parsedFfmpeg9[0]!)).toBe(
      `audio=${edifierAlt}`,
    );

    // Mixed modern FFmpeg 7/8/9 prefix variants: [in#0/dshow @ ...], [in#1 @ ...],
    // stacked [in#0 @ ...] [dshow @ ...], [dshow @ ...], ANSI-colored prefixes,
    // video/none interleaving, trailing spaces, duplicate USB names, colon safety,
    // and unrelated stream/demuxer prefixes that must be ignored.
    const mixedModernOutput = [
      '[in#0 @ 0000022eed515ac0] "Integrated Webcam" (video)',
      '[in#0 @ 0000022eed515ac0]   Alternative name "@device_pnp_\\\\?\\usb#vid_0001"',
      `[in#0 @ 0000022eed515ac0] "${edifierMic}" (audio)`,
      `[in#0 @ 0000022eed515ac0]   Alternative name "${edifierAlt}"`,
      '[in#0/dshow @ 0000022eed515ac0] "USB Headset Mic " (audio)',
      '[in#1 @ 0000022eed515ac0] "Combo Cam Mic" (audio, video)',
      '[in#1/dshow @ 0000022eed515ac0]   Alternative name "@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\\wave_{11111111-2222-3333-4444-555555555555}"',
      '[in#0 @ 0000022eed515ac0] [dshow @ 0000022eed515bc0] "Stacked Prefix Mic" (audio)',
      '[in#0/dshow @ 0000022eed515ac0] [dshow @ 0000022eed515bc0]   Alternative name "@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\\wave_{22222222-3333-4444-5555-666666666666}"',
      '\u001b[35m[in#12 @ 0x7f1234] \u001b[0m"USB Headset Mic " (audio)',
      '[dshow @ 0000022eed515ac0] "Legacy Prefix Mic" (audio)',
      '[in#0 @ 0000022eed515ac0] "Disabled Virtual Mic" (none)',
      '[in#0 @ 0000022eed515ac0]   Alternative name "@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\\wave_{99999999-0000-0000-0000-000000000000}"',
      '[in#0 @ 0000022eed515ac0] "Unsafe Colon: Mic" (audio)',
      '[in#0 @ 0000022eed515ac0] "Safe Colon: Mic" (audio)',
      '[in#0 @ 0000022eed515ac0]   Alternative name "@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\\wave_{33333333-4444-5555-6666-777777777777}"',
      '[aist#0:0 @ 0000022eed515ac0] "Not A Dshow Device" (audio)',
      '[out#0 @ 0000022eed515ac0] "Not A Dshow Device" (audio)',
      '[in#0/lavfi @ 0000022eed515ac0] "Not A Dshow Device" (audio)',
      "[in#0 @ 0000022eed515ac0] Could not enumerate audio only devices (or none found).",
      "[in#0 @ 0000022eed515ac0] Error opening input: Immediate exit requested",
    ].join("\r\n");

    expect(parseWindowsDshowAudioDevices(mixedModernOutput)).toEqual([
      {
        name: edifierMic,
        alternativeName: edifierAlt,
      },
      {
        name: "USB Headset Mic ",
      },
      {
        name: "Combo Cam Mic",
        alternativeName:
          "@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\\wave_{11111111-2222-3333-4444-555555555555}",
      },
      {
        name: "Stacked Prefix Mic",
        alternativeName:
          "@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\\wave_{22222222-3333-4444-5555-666666666666}",
      },
      {
        name: "USB Headset Mic ",
        duplicateIndex: 1,
      },
      {
        name: "Legacy Prefix Mic",
      },
      {
        name: "Safe Colon: Mic",
        alternativeName:
          "@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\\wave_{33333333-4444-5555-6666-777777777777}",
      },
    ]);

    // Legacy DirectShow section headers prefixed with [in#0 @ ...] / [in#0/dshow @ ...].
    const modernPrefixLegacySectionOutput = [
      "[in#0 @ 0000022eed515ac0] DirectShow video devices",
      '[in#0 @ 0000022eed515ac0]  "Integrated Camera"',
      "[in#0/dshow @ 0000022eed515ac0] DirectShow audio devices",
      `[in#0/dshow @ 0000022eed515ac0]  "${edifierMic}"`,
      `[in#0/dshow @ 0000022eed515ac0]     Alternative name "${edifierAlt}"`,
      '[in#0 @ 0000022eed515ac0]  "Trailing Space Mic "',
      "[in#0 @ 0000022eed515ac0] dummy: Immediate exit requested",
    ].join("\r\n");

    expect(
      parseWindowsDshowAudioDevices(modernPrefixLegacySectionOutput),
    ).toEqual([
      {
        name: edifierMic,
        alternativeName: edifierAlt,
      },
      {
        name: "Trailing Space Mic ",
      },
    ]);
  });

  it("#2981: resolves Win11 FFmpeg 9.0.2 [in#0 @ ...] microphone end-to-end and never spawns real taskkill when spawnImpl is mocked (even on win32)", async () => {
    const edifierMic = "\u9ea6\u514b\u98ce (EDIFIER ZX3)";
    const edifierAlt =
      "@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\\wave_{D14D5782-2DF1-4D14-83AA-2593BCF67775}";
    const win11Ffmpeg9Output = [
      `[in#0 @ 0000022eed515ac0] "${edifierMic}" (audio)`,
      `[in#0 @ 0000022eed515ac0]   Alternative name "${edifierAlt}"`,
      "[in#0 @ 0000022eed515ac0] Error opening input: Immediate exit requested",
    ].join("\r\n");

    await withStubbedProcessPlatform("win32", async () => {
      // Part A: End-to-end Win11 FFmpeg 9.0.2 resolution & capture with Alternative name.
      const capturedArgs: string[][] = [];
      const activeChild = createFakeChild({ pid: 9971, emitSpawn: false });
      const capture = createDefaultAudioCapture({
        platform: "win32",
        spawnImpl: (file, args) => {
          if (file === "ffmpeg" && args.includes("-list_devices")) {
            return createFakeProbeChild({
              pid: 9970,
              exitCode: 1,
              stderrText: win11Ffmpeg9Output,
            }).child;
          }
          if (file === "powershell.exe") {
            return createFakeProbeChild({ pid: 9972, stdoutText: "{}" }).child;
          }
          capturedArgs.push([...args]);
          queueMicrotask(() => {
            activeChild.child.emit("spawn");
            activeChild.stdout.write(Buffer.from([0x10, 0x20, 0x30, 0x40]));
          });
          return activeChild.child;
        },
      });

      const session = await capture.start({
        signal: new AbortController().signal,
      });
      expect(capturedArgs).toHaveLength(1);
      expect(capturedArgs[0]).toContain(`audio=${edifierAlt}`);
      const wav = await session.stop();
      expect(wav?.subarray(44)).toEqual(Buffer.from([0x10, 0x20, 0x30, 0x40]));
      expect(activeChild.signals).toEqual(["SIGTERM"]);
      expect(realSpawnMock).not.toHaveBeenCalled();

      // Part A2: FFmpeg 9.0.2 output without Alternative name still opens by exact friendly name.
      const noAltOutput = [
        `[in#0 @ 0000022eed515ac0] "${edifierMic}" (audio)`,
        "[in#0 @ 0000022eed515ac0] Error opening input: Immediate exit requested",
      ].join("\r\n");
      const noAltArgs: string[][] = [];
      const noAltChild = createFakeChild({ pid: 9973, emitSpawn: false });
      const noAltCapture = createDefaultAudioCapture({
        platform: "win32",
        spawnImpl: (file, args) => {
          if (file === "ffmpeg" && args.includes("-list_devices")) {
            return createFakeProbeChild({
              pid: 9974,
              exitCode: 1,
              stderrText: noAltOutput,
            }).child;
          }
          if (file === "powershell.exe") {
            return createFakeProbeChild({ pid: 9977, stdoutText: "{}" }).child;
          }
          noAltArgs.push([...args]);
          queueMicrotask(() => {
            noAltChild.child.emit("spawn");
            noAltChild.stdout.write(Buffer.from([0x01, 0x02]));
          });
          return noAltChild.child;
        },
      });
      const noAltSession = await noAltCapture.start({
        signal: new AbortController().signal,
      });
      expect(noAltArgs).toHaveLength(1);
      expect(noAltArgs[0]).toContain(`audio=${edifierMic}`);
      await noAltSession.cancel();
      expect(noAltChild.signals).toEqual(["SIGTERM"]);
      expect(realSpawnMock).not.toHaveBeenCalled();

      // Part B: Active capture abort under process.platform === "win32" + mocked spawnImpl
      // (with platform omitted so it inherits process.platform) dispatches SIGTERM
      // synchronously without invoking real OS taskkill (reproduces :281).
      vi.useFakeTimers();
      try {
        const fakeWin = createFakeChild({
          pid: 9004,
          ignoreSigterm: true,
          emitSpawn: false,
        });
        const abortActive = new AbortController();
        const captureActive = createDefaultAudioCapture({
          sigkillGraceMs: 120,
          exitWaitTimeoutMs: 500,
          spawnImpl: (file, args) => {
            if (file === "ffmpeg" && args.includes("-list_devices")) {
              return createFakeProbeChild({
                pid: 9005,
                exitCode: 1,
                stderrText: win11Ffmpeg9Output,
              }).child;
            }
            if (file === "powershell.exe") {
              return createFakeProbeChild({ pid: 9006, stdoutText: "{}" })
                .child;
            }
            queueMicrotask(() => fakeWin.child.emit("spawn"));
            return fakeWin.child;
          },
        });
        const activeStart = captureActive.start({ signal: abortActive.signal });
        await vi.advanceTimersByTimeAsync(DEFAULT_CAPTURE_STARTUP_PROBE_MS);
        const activeSession = await activeStart;

        abortActive.abort();
        expect(fakeWin.signals).toEqual(["SIGTERM"]);
        expect(realSpawnMock).not.toHaveBeenCalled();

        const exitDone = activeSession.waitForExit!();
        await vi.advanceTimersByTimeAsync(120);
        await exitDone;
        expect(fakeWin.signals).toEqual(["SIGTERM", "SIGKILL"]);
        expect(realSpawnMock).not.toHaveBeenCalled();

        // Part C: Hung probe abort under process.platform === "win32" + mocked spawnImpl
        // dispatches SIGTERM immediately on both probes with zero real taskkill calls (reproduces :1118).
        const hungDshow = createFakeChild({
          pid: 9330,
          ignoreSigterm: true,
          emitSpawn: true,
        });
        const hungPowerShell = createFakeChild({
          pid: 9331,
          ignoreSigterm: true,
          emitSpawn: true,
        });
        const abortProbes = new AbortController();
        const probeCapture = createDefaultAudioCapture({
          platform: "win32",
          sigkillGraceMs: 100,
          exitWaitTimeoutMs: 400,
          windowsProbeTimeoutMs: 5_000,
          spawnImpl: (file) =>
            file === "ffmpeg" ? hungDshow.child : hungPowerShell.child,
        });
        const probeStart = probeCapture
          .start({ signal: abortProbes.signal })
          .catch((error: unknown) => error);
        await Promise.resolve();
        abortProbes.abort();
        await Promise.resolve();

        expect(hungDshow.signals).toEqual(["SIGTERM"]);
        expect(hungPowerShell.signals).toEqual(["SIGTERM"]);
        expect(realSpawnMock).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(100);
        expect(await probeStart).toBeInstanceOf(AudioCaptureAbortedError);
        expect(hungDshow.signals).toEqual(["SIGTERM", "SIGKILL"]);
        expect(hungPowerShell.signals).toEqual(["SIGTERM", "SIGKILL"]);
        expect(realSpawnMock).not.toHaveBeenCalled();

        // Part D: Explicit killWindowsProcessTree override still takes precedence under win32 + mocked spawnImpl.
        const customKilledPids: number[] = [];
        const customDshow = createFakeChild({
          pid: 9975,
          ignoreSigterm: true,
          emitSpawn: true,
        });
        const customPs = createFakeChild({
          pid: 9976,
          ignoreSigterm: true,
          emitSpawn: true,
        });
        const customKillTree = vi.fn(async (pid: number) => {
          customKilledPids.push(pid);
          if (pid === 9975) customDshow.emitExit(1, null);
          if (pid === 9976) customPs.emitExit(1, null);
        });
        const abortCustom = new AbortController();
        const customCapture = createDefaultAudioCapture({
          platform: "win32",
          sigkillGraceMs: 100,
          exitWaitTimeoutMs: 400,
          spawnImpl: (file) =>
            file === "ffmpeg" ? customDshow.child : customPs.child,
          killWindowsProcessTree: customKillTree,
        });
        const customStart = customCapture
          .start({ signal: abortCustom.signal })
          .catch((error: unknown) => error);
        await Promise.resolve();
        abortCustom.abort();
        expect(await customStart).toBeInstanceOf(AudioCaptureAbortedError);
        expect(customKilledPids).toEqual(expect.arrayContaining([9975, 9976]));
        expect(realSpawnMock).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("#2981: wires taskkill only when spawnImpl is omitted on win32 and respects platform override over process.platform", async () => {
    // Unit matrix for resolveWindowsProcessTreeKiller.
    const defaultFactory = vi.fn(() => vi.fn());
    const explicitKiller = vi.fn();
    const mockSpawn = vi.fn() as unknown as AudioCaptureSpawnImpl;

    // 1) Explicit override always wins.
    expect(
      resolveWindowsProcessTreeKiller(
        { spawnImpl: mockSpawn, killWindowsProcessTree: explicitKiller },
        "win32",
        defaultFactory,
      ),
    ).toBe(explicitKiller);
    expect(
      resolveWindowsProcessTreeKiller(
        { killWindowsProcessTree: explicitKiller },
        "win32",
        defaultFactory,
      ),
    ).toBe(explicitKiller);
    expect(defaultFactory).not.toHaveBeenCalled();

    // 2) Injected spawnImpl suppresses default taskkill on win32.
    expect(
      resolveWindowsProcessTreeKiller(
        { spawnImpl: mockSpawn },
        "win32",
        defaultFactory,
      ),
    ).toBeUndefined();
    expect(defaultFactory).not.toHaveBeenCalled();

    // 3) Non-Windows resolved platform suppresses default taskkill even when process.platform is win32.
    await withStubbedProcessPlatform("win32", () => {
      expect(
        resolveWindowsProcessTreeKiller({}, "darwin", defaultFactory),
      ).toBeUndefined();
      expect(
        resolveWindowsProcessTreeKiller({}, "linux", defaultFactory),
      ).toBeUndefined();
    });
    expect(defaultFactory).not.toHaveBeenCalled();

    // 4) Omitted spawnImpl + resolved platform === "win32" wires the default killer.
    const wired = resolveWindowsProcessTreeKiller({}, "win32", defaultFactory);
    expect(defaultFactory).toHaveBeenCalledTimes(1);
    expect(wired).toBe(defaultFactory.mock.results[0]?.value);

    // 5) End-to-end production path (spawnImpl omitted, platform === "win32")
    // invokes taskkill /PID <pid> /T /F via the mocked child_process.spawn double.
    const prodDshow = createFakeChild({
      pid: 9980,
      ignoreSigterm: true,
      emitSpawn: true,
    });
    const prodPs = createFakeChild({
      pid: 9981,
      ignoreSigterm: true,
      emitSpawn: true,
    });
    const taskkillCalls: Array<{
      readonly file: string;
      readonly args: readonly string[];
      readonly options: Record<string, unknown>;
    }> = [];

    realSpawnMock.mockImplementation(
      (
        file: string,
        args: readonly string[],
        options: Record<string, unknown>,
      ) => {
        if (file === "ffmpeg") return prodDshow.child;
        if (file === "powershell.exe") return prodPs.child;
        if (file === "taskkill") {
          taskkillCalls.push({
            file,
            args: [...args],
            options: { ...options },
          });
          const targetPid = Number(args[1]);
          const killerProc = createFakeChild({ pid: 9989, emitSpawn: false });
          queueMicrotask(() => {
            if (targetPid === 9980) prodDshow.emitExit(1, null);
            if (targetPid === 9981) prodPs.emitExit(1, null);
            killerProc.emitExit(0, null);
          });
          return killerProc.child;
        }
        throw new Error(`Unexpected spawn(${file})`);
      },
    );

    const abortProd = new AbortController();
    const prodCapture = createDefaultAudioCapture({
      platform: "win32",
      sigkillGraceMs: 100,
      exitWaitTimeoutMs: 400,
      windowsProbeTimeoutMs: 5_000,
    });
    const prodStart = prodCapture
      .start({ signal: abortProd.signal })
      .catch((error: unknown) => error);
    await Promise.resolve();
    abortProd.abort();
    expect(await prodStart).toBeInstanceOf(AudioCaptureAbortedError);
    expect(taskkillCalls).toEqual(
      expect.arrayContaining([
        {
          file: "taskkill",
          args: ["/PID", "9980", "/T", "/F"],
          options: {
            stdio: "ignore",
            detached: false,
            shell: false,
            windowsHide: true,
          },
        },
        {
          file: "taskkill",
          args: ["/PID", "9981", "/T", "/F"],
          options: {
            stdio: "ignore",
            detached: false,
            shell: false,
            windowsHide: true,
          },
        },
      ]),
    );

    // 6) Cross-platform platform: "darwin" override while process.platform === "win32"
    // never invokes taskkill even when spawnImpl is omitted.
    realSpawnMock.mockReset();
    const macChild = createFakeChild({ pid: 9991, emitSpawn: false });
    realSpawnMock.mockImplementation((file: string) => {
      if (file === "rec") {
        queueMicrotask(() => macChild.child.emit("spawn"));
        return macChild.child;
      }
      throw new Error(`Unexpected spawn(${file}) on darwin override`);
    });
    const processKillSpy = vi
      .spyOn(process, "kill")
      .mockImplementation((pid, signal) => {
        if (pid === -9991) {
          macChild.emitExit(null, (signal as NodeJS.Signals) ?? "SIGTERM");
        }
        return true;
      });
    try {
      await withStubbedProcessPlatform("win32", async () => {
        const darwinCapture = createDefaultAudioCapture({
          platform: "darwin",
          startupProbeTimeoutMs: 0,
        });
        const darwinSession = await darwinCapture.start({
          signal: new AbortController().signal,
        });
        await darwinSession.cancel();
      });
      expect(realSpawnMock.mock.calls.map((c) => c[0])).toEqual(["rec"]);
      expect(processKillSpy).toHaveBeenCalledWith(-9991, "SIGTERM");
    } finally {
      processKillSpy.mockRestore();
    }

    // 7) POSIX mocked spawnImpl without killProcessGroup never calls real process.kill.
    const posixMockChild = createFakeChild({ pid: 9992, emitSpawn: false });
    const posixKillSpy = vi
      .spyOn(process, "kill")
      .mockImplementation(() => true);
    try {
      const posixCapture = createDefaultAudioCapture({
        platform: "darwin",
        startupProbeTimeoutMs: 0,
        spawnImpl: () => {
          queueMicrotask(() => posixMockChild.child.emit("spawn"));
          return posixMockChild.child;
        },
      });
      const posixSession = await posixCapture.start({
        signal: new AbortController().signal,
      });
      await posixSession.cancel();
      expect(posixMockChild.signals).toEqual(["SIGTERM"]);
      expect(posixKillSpy).not.toHaveBeenCalled();
    } finally {
      posixKillSpy.mockRestore();
    }
  });

  it("resolves spawns and OS killers from one immutable snapshot per start() when options are mutated before or during start()", async () => {
    const posixKillSpy = vi
      .spyOn(process, "kill")
      .mockImplementation(() => true);
    try {
      // 1) Windows: mutating opts.spawnImpl after createDefaultAudioCapture(opts)
      // and before start() suppresses real taskkill and sends SIGTERM directly.
      const winOpts: {
        platform: NodeJS.Platform;
        sigkillGraceMs: number;
        exitWaitTimeoutMs: number;
        windowsProbeTimeoutMs: number;
        spawnImpl?: AudioCaptureSpawnImpl;
      } = {
        platform: "win32",
        sigkillGraceMs: 100,
        exitWaitTimeoutMs: 400,
        windowsProbeTimeoutMs: 5_000,
      };
      const winCapture = createDefaultAudioCapture(winOpts);

      const hungDshow = createFakeChild({ pid: 9330, emitSpawn: true });
      const hungPs = createFakeChild({ pid: 9331, emitSpawn: true });
      winOpts.spawnImpl = (file) =>
        file === "ffmpeg" ? hungDshow.child : hungPs.child;

      const winAbort = new AbortController();
      const winStart = winCapture
        .start({ signal: winAbort.signal })
        .catch((error: unknown) => error);
      await Promise.resolve();
      winAbort.abort();

      expect(await winStart).toBeInstanceOf(AudioCaptureAbortedError);
      expect(hungDshow.signals).toEqual(["SIGTERM"]);
      expect(hungPs.signals).toEqual(["SIGTERM"]);
      expect(realSpawnMock).not.toHaveBeenCalled();
      expect(posixKillSpy).not.toHaveBeenCalled();

      // 2) Linux: mutating opts.spawnImpl after createDefaultAudioCapture(opts)
      // and before start() suppresses real process.kill(-pid) and sends SIGTERM directly.
      const linuxOpts: {
        platform: NodeJS.Platform;
        startupProbeTimeoutMs: number;
        spawnImpl?: AudioCaptureSpawnImpl;
      } = {
        platform: "linux",
        startupProbeTimeoutMs: 5_000,
      };
      const linuxCapture = createDefaultAudioCapture(linuxOpts);

      const linuxChild = createFakeChild({ pid: 9330, emitSpawn: true });
      linuxOpts.spawnImpl = () => linuxChild.child;

      const linuxAbort = new AbortController();
      const linuxStart = linuxCapture
        .start({ signal: linuxAbort.signal })
        .catch((error: unknown) => error);
      await Promise.resolve();
      linuxAbort.abort();

      expect(await linuxStart).toBeInstanceOf(AudioCaptureAbortedError);
      expect(linuxChild.signals).toEqual(["SIGTERM"]);
      expect(posixKillSpy).not.toHaveBeenCalled();
      expect(realSpawnMock).not.toHaveBeenCalled();

      // 3) Mid-start() mutation clearing spawnImpl and changing platform cannot
      // divert the in-flight capture spawn or abort cleanup to real OS spawn/kill.
      const midActiveChild = createFakeChild({ pid: 9332, emitSpawn: false });
      const midOpts: {
        platform: NodeJS.Platform;
        startupProbeTimeoutMs: number;
        spawnImpl?: AudioCaptureSpawnImpl;
      } = {
        platform: "win32",
        startupProbeTimeoutMs: 0,
      };
      const midCapture = createDefaultAudioCapture(midOpts);
      midOpts.spawnImpl = (file, args) => {
        if (file === "ffmpeg" && args.includes("-list_devices")) {
          // Mutate caller options while start() is already running.
          midOpts.spawnImpl = undefined;
          midOpts.platform = "linux";
          return createFakeProbeChild({
            pid: 9333,
            exitCode: 1,
            stderrText:
              '[in#0 @ 000001] "USB Mic" (audio)\r\n[in#0 @ 000001] Error opening input',
          }).child;
        }
        if (file === "powershell.exe") {
          return createFakeProbeChild({ pid: 9334, stdoutText: "{}" }).child;
        }
        queueMicrotask(() => midActiveChild.child.emit("spawn"));
        return midActiveChild.child;
      };

      const midAbort = new AbortController();
      const midSession = await midCapture.start({ signal: midAbort.signal });
      midAbort.abort();
      await midSession.waitForExit!();

      expect(midActiveChild.signals).toEqual(["SIGTERM"]);
      expect(realSpawnMock).not.toHaveBeenCalled();
      expect(posixKillSpy).not.toHaveBeenCalled();
    } finally {
      posixKillSpy.mockRestore();
    }
  });
});
