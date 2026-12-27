// Zero-disk-write RAM streaming microphone capture adapter for Global Dictation.
// Captures 16 kHz mono 16-bit signed PCM via stdout pipe only — never writes
// audio files to disk, always passes `windowsHide: true`, refuses to spawn if
// the AbortSignal is already aborted, escalates `SIGTERM -> SIGKILL` across
// the child process group if a hung recorder does not exit promptly, and
// awaits bounded process exit on stop, cancel, abort, and dispose.

import { spawn, type ChildProcess } from "node:child_process";

import type {
  GlobalDictationAudioCapture,
  GlobalDictationAudioCaptureSession,
} from "./controller.js";

const SAMPLE_RATE = 16_000;
const CHANNELS = 1;
const BITS_PER_SAMPLE = 16;
const PCM_FRAME_BYTES = CHANNELS * (BITS_PER_SAMPLE / 8);
const BYTES_PER_SECOND = SAMPLE_RATE * PCM_FRAME_BYTES;
const MAX_CAPTURE_PCM_BYTES = BYTES_PER_SECOND * 305; // Bounded just above 5 min
const PARTIAL_EMIT_INTERVAL_MS = 1_500;
export const DEFAULT_CAPTURE_SIGKILL_GRACE_MS = 1_500;
export const DEFAULT_CAPTURE_EXIT_WAIT_MS = 2_000;

export class AudioCaptureAbortedError extends Error {
  constructor(message = "Audio capture was aborted before starting.") {
    super(message);
    this.name = "AudioCaptureAbortedError";
  }
}

function alignPcmByteLength(byteLength: number): number {
  return byteLength - (byteLength % PCM_FRAME_BYTES);
}

function writeWavHeader(
  target: Buffer,
  dataSize: number,
  sampleRate: number,
): void {
  target.write("RIFF", 0, 4, "ascii");
  target.writeUInt32LE(36 + dataSize, 4);
  target.write("WAVE", 8, 4, "ascii");
  target.write("fmt ", 12, 4, "ascii");
  target.writeUInt32LE(16, 16);
  target.writeUInt16LE(1, 20); // PCM
  target.writeUInt16LE(CHANNELS, 22);
  target.writeUInt32LE(sampleRate, 24);
  target.writeUInt32LE(sampleRate * PCM_FRAME_BYTES, 28);
  target.writeUInt16LE(PCM_FRAME_BYTES, 32);
  target.writeUInt16LE(BITS_PER_SAMPLE, 34);
  target.write("data", 36, 4, "ascii");
  target.writeUInt32LE(dataSize, 40);
}

function encodePcmChunksToWav(
  chunks: readonly Buffer[],
  totalBytes: number,
  sampleRate = SAMPLE_RATE,
): Buffer {
  const alignedBytes = alignPcmByteLength(totalBytes);
  const wav = Buffer.allocUnsafe(44 + alignedBytes);
  try {
    writeWavHeader(wav, alignedBytes, sampleRate);
    let offset = 44;
    for (const chunk of chunks) {
      if (offset >= 44 + alignedBytes) break;
      const remaining = 44 + alignedBytes - offset;
      const bytesToCopy = Math.min(chunk.byteLength, remaining);
      chunk.copy(wav, offset, 0, bytesToCopy);
      offset += bytesToCopy;
    }
    return wav;
  } catch (error) {
    wav.fill(0);
    throw error;
  }
}

export function encodePcm16LeToWav(
  pcmBytes: Buffer,
  sampleRate = SAMPLE_RATE,
): Buffer {
  return encodePcmChunksToWav(
    [pcmBytes],
    alignPcmByteLength(pcmBytes.byteLength),
    sampleRate,
  );
}

interface CaptureCommand {
  readonly file: string;
  readonly args: readonly string[];
}

function defaultCaptureCommands(platform: NodeJS.Platform): CaptureCommand[] {
  if (platform === "darwin") {
    return [
      {
        file: "rec",
        args: [
          "-q",
          "-t",
          "raw",
          "-r",
          String(SAMPLE_RATE),
          "-c",
          "1",
          "-b",
          "16",
          "-e",
          "signed-integer",
          "-",
        ],
      },
      {
        file: "ffmpeg",
        args: [
          "-hide_banner",
          "-loglevel",
          "error",
          "-f",
          "avfoundation",
          "-i",
          ":0",
          "-ac",
          "1",
          "-ar",
          String(SAMPLE_RATE),
          "-f",
          "s16le",
          "pipe:1",
        ],
      },
    ];
  }
  if (platform === "win32") {
    return [
      {
        file: "ffmpeg",
        args: [
          "-hide_banner",
          "-loglevel",
          "error",
          "-f",
          "dshow",
          "-i",
          "audio=default",
          "-ac",
          "1",
          "-ar",
          String(SAMPLE_RATE),
          "-f",
          "s16le",
          "pipe:1",
        ],
      },
    ];
  }
  return [
    {
      file: "arecord",
      args: [
        "-q",
        "-t",
        "raw",
        "-f",
        "S16_LE",
        "-r",
        String(SAMPLE_RATE),
        "-c",
        "1",
        "-",
      ],
    },
    {
      file: "rec",
      args: [
        "-q",
        "-t",
        "raw",
        "-r",
        String(SAMPLE_RATE),
        "-c",
        "1",
        "-b",
        "16",
        "-e",
        "signed-integer",
        "-",
      ],
    },
  ];
}

export interface DefaultAudioCaptureOptions {
  readonly platform?: NodeJS.Platform;
  readonly sigkillGraceMs?: number;
  readonly exitWaitTimeoutMs?: number;
  readonly spawnImpl?: (
    file: string,
    args: readonly string[],
    options: {
      readonly stdio: ["ignore", "pipe", "ignore"];
      readonly detached: boolean;
      readonly windowsHide: true;
    },
  ) => ChildProcess;
  readonly killProcessGroup?: (pid: number, signal: NodeJS.Signals) => void;
}

interface ChildLifecycleController {
  terminate(): Promise<void>;
}

function attachChildLifecycle(
  activeChild: ChildProcess,
  options: {
    readonly platform: NodeJS.Platform;
    readonly sigkillGraceMs: number;
    readonly exitWaitTimeoutMs: number;
    readonly killProcessGroup: (pid: number, signal: NodeJS.Signals) => void;
    readonly onBeforeTerminate?: () => void;
  },
): ChildLifecycleController {
  let terminating = false;
  let terminatePromise: Promise<void> | undefined;
  let exited = activeChild.exitCode !== null || activeChild.signalCode !== null;
  let sigkillTimer: ReturnType<typeof setTimeout> | undefined;

  let resolveExit!: () => void;
  const exitPromise = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });
  if (exited) {
    resolveExit();
  }

  const markExited = (): void => {
    if (exited) return;
    exited = true;
    if (sigkillTimer !== undefined) {
      clearTimeout(sigkillTimer);
      sigkillTimer = undefined;
    }
    resolveExit();
  };

  activeChild.once("exit", markExited);
  activeChild.once("close", markExited);
  activeChild.once("error", () => {
    if (typeof activeChild.pid !== "number") {
      markExited();
    }
  });

  const sendSignal = (signal: NodeJS.Signals): void => {
    if (exited) return;
    if (
      options.platform !== "win32" &&
      typeof activeChild.pid === "number" &&
      activeChild.pid > 0
    ) {
      try {
        options.killProcessGroup(activeChild.pid, signal);
        return;
      } catch {
        // Fall through to direct child handle kill if process group is gone.
      }
    }
    try {
      activeChild.kill(signal);
    } catch {
      // Process may already have exited.
    }
  };

  const terminate = (): Promise<void> => {
    options.onBeforeTerminate?.();
    if (terminatePromise) return terminatePromise;
    if (!exited && !terminating) {
      terminating = true;
      sendSignal("SIGTERM");
      if (!exited) {
        sigkillTimer = setTimeout(() => {
          sigkillTimer = undefined;
          if (!exited) {
            sendSignal("SIGKILL");
          }
        }, options.sigkillGraceMs);
        sigkillTimer.unref?.();
      }
    }
    if (exited) {
      terminatePromise = Promise.resolve();
      return terminatePromise;
    }
    terminatePromise = new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(waitTimer);
        resolve();
      };
      const waitTimer = setTimeout(() => {
        if (!exited) {
          sendSignal("SIGKILL");
        }
        finish();
      }, options.exitWaitTimeoutMs);
      waitTimer.unref?.();
      void exitPromise.then(finish);
    });
    return terminatePromise;
  };

  return { terminate };
}

type SpawnAttemptResult =
  | { readonly kind: "spawned"; readonly child: ChildProcess }
  | { readonly kind: "unavailable" }
  | { readonly kind: "aborted" };

function trySpawnCapture(
  command: CaptureCommand,
  platform: NodeJS.Platform,
  signal: AbortSignal,
  lifecycleOpts: {
    readonly sigkillGraceMs: number;
    readonly exitWaitTimeoutMs: number;
    readonly killProcessGroup: (pid: number, signal: NodeJS.Signals) => void;
  },
  spawnImpl?: DefaultAudioCaptureOptions["spawnImpl"],
): Promise<SpawnAttemptResult> {
  // Fail closed before invoking spawn if the caller already aborted.
  if (signal.aborted) {
    return Promise.resolve({ kind: "aborted" });
  }

  return new Promise((resolve) => {
    let settled = false;
    let child: ChildProcess;
    const detached = platform !== "win32";
    try {
      child = spawnImpl
        ? spawnImpl(command.file, [...command.args], {
            stdio: ["ignore", "pipe", "ignore"],
            detached,
            windowsHide: true,
          })
        : spawn(command.file, [...command.args], {
            stdio: ["ignore", "pipe", "ignore"],
            detached,
            windowsHide: true,
          });
    } catch {
      resolve({ kind: "unavailable" });
      return;
    }

    const abortSpawnedChild = (): void => {
      if (settled) return;
      settled = true;
      // Keep a no-op error listener so a late ENOENT spawn failure after abort
      // can never trigger an unhandled EventEmitter crash.
      child.on("error", () => undefined);
      child.off("error", onError);
      child.off("spawn", onSpawn);
      signal.removeEventListener("abort", onAbort);
      const lifecycle = attachChildLifecycle(child, {
        platform,
        ...lifecycleOpts,
      });
      void lifecycle.terminate().then(() => {
        resolve({ kind: "aborted" });
      });
    };

    const onAbort = (): void => {
      abortSpawnedChild();
    };

    const onError = (): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolve(signal.aborted ? { kind: "aborted" } : { kind: "unavailable" });
    };

    const onSpawn = (): void => {
      if (settled) return;
      if (signal.aborted) {
        abortSpawnedChild();
        return;
      }
      settled = true;
      child.off("error", onError);
      signal.removeEventListener("abort", onAbort);
      resolve({ kind: "spawned", child });
    };

    signal.addEventListener("abort", onAbort, { once: true });
    child.once("error", onError);
    child.once("spawn", onSpawn);
  });
}

export function createDefaultAudioCapture(
  platformOrOptions:
    | NodeJS.Platform
    | DefaultAudioCaptureOptions = process.platform,
): GlobalDictationAudioCapture {
  const cfg: DefaultAudioCaptureOptions =
    typeof platformOrOptions === "string"
      ? { platform: platformOrOptions }
      : platformOrOptions;
  const platform = cfg.platform ?? process.platform;
  const sigkillGraceMs = Math.max(
    1,
    Math.round(cfg.sigkillGraceMs ?? DEFAULT_CAPTURE_SIGKILL_GRACE_MS),
  );
  const exitWaitTimeoutMs = Math.max(
    sigkillGraceMs + 50,
    Math.round(cfg.exitWaitTimeoutMs ?? DEFAULT_CAPTURE_EXIT_WAIT_MS),
  );
  const killProcessGroup =
    cfg.killProcessGroup ??
    ((pid: number, signal: NodeJS.Signals) => {
      process.kill(-pid, signal);
    });
  const lifecycleOpts = {
    sigkillGraceMs,
    exitWaitTimeoutMs,
    killProcessGroup,
  };

  return {
    async start(options): Promise<GlobalDictationAudioCaptureSession> {
      // Fail closed before inspecting/spawning any recorder if already aborted.
      if (options.signal.aborted) {
        throw new AudioCaptureAbortedError();
      }

      const commands = defaultCaptureCommands(platform);
      let child: ChildProcess | null = null;
      for (const cmd of commands) {
        if (options.signal.aborted) {
          throw new AudioCaptureAbortedError();
        }
        const attempt = await trySpawnCapture(
          cmd,
          platform,
          options.signal,
          lifecycleOpts,
          cfg.spawnImpl,
        );
        if (attempt.kind === "aborted") {
          throw new AudioCaptureAbortedError();
        }
        if (attempt.kind === "spawned") {
          child = attempt.child;
          break;
        }
      }
      if (!child || !child.stdout) {
        if (child) {
          await attachChildLifecycle(child, {
            platform,
            ...lifecycleOpts,
          }).terminate();
        }
        if (options.signal.aborted) {
          throw new AudioCaptureAbortedError();
        }
        throw new Error("No local microphone capture utility is available.");
      }

      const activeChild = child;
      const activeStdout = child.stdout;
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let lastPartialSampledBytes = 0;
      let stopped = false;
      const startedAt = Date.now();

      const clearBuffers = (): void => {
        for (const chunk of chunks) {
          chunk.fill(0);
        }
        chunks.length = 0;
        totalBytes = 0;
        lastPartialSampledBytes = 0;
      };

      let partialTimer: ReturnType<typeof setInterval> | undefined;
      const clearPartialTimer = (): void => {
        if (partialTimer !== undefined) {
          clearInterval(partialTimer);
          partialTimer = undefined;
        }
      };

      const onStdoutData = (data: Buffer): void => {
        if (stopped || !Buffer.isBuffer(data) || data.byteLength === 0) return;
        const remaining = MAX_CAPTURE_PCM_BYTES - totalBytes;
        if (remaining <= 0) return;
        const slice =
          data.byteLength <= remaining ? data : data.subarray(0, remaining);
        chunks.push(Buffer.from(slice));
        totalBytes += slice.byteLength;
      };

      const detachActiveListeners = (): void => {
        clearPartialTimer();
        options.signal.removeEventListener("abort", onAbort);
        activeStdout.off("data", onStdoutData);
        activeChild.off("exit", onUnexpectedExit);
      };

      const onAbort = (): void => {
        if (stopped) return;
        stopped = true;
        detachActiveListeners();
        clearBuffers();
        void lifecycle.terminate();
      };

      const onChildError = (err: Error): void => {
        if (stopped) return;
        stopped = true;
        detachActiveListeners();
        clearBuffers();
        void lifecycle.terminate();
        options.onError?.(err);
      };

      const onUnexpectedExit = (
        code: number | null,
        signal: NodeJS.Signals | null,
      ): void => {
        if (stopped) return;
        stopped = true;
        detachActiveListeners();
        clearBuffers();
        options.onError?.(
          new Error(
            `Audio capture process exited unexpectedly (code: ${String(code)}, signal: ${String(signal)}).`,
          ),
        );
      };

      const lifecycle = attachChildLifecycle(activeChild, {
        platform,
        ...lifecycleOpts,
        onBeforeTerminate: clearPartialTimer,
      });

      // Handle an abort or premature exit that landed right as trySpawnCapture settled.
      if (options.signal.aborted) {
        stopped = true;
        clearBuffers();
        await lifecycle.terminate();
        throw new AudioCaptureAbortedError();
      }
      if (activeChild.exitCode !== null || activeChild.signalCode !== null) {
        stopped = true;
        clearBuffers();
        throw new Error(
          `Audio capture process exited unexpectedly (code: ${String(activeChild.exitCode)}, signal: ${String(activeChild.signalCode)}).`,
        );
      }

      if (options.onPartialAudio) {
        const emitPartial = options.onPartialAudio;
        partialTimer = setInterval(() => {
          const alignedBytes = alignPcmByteLength(totalBytes);
          if (
            stopped ||
            alignedBytes === 0 ||
            alignedBytes === lastPartialSampledBytes
          ) {
            return;
          }
          if (options.shouldSamplePartial && !options.shouldSamplePartial()) {
            return;
          }
          lastPartialSampledBytes = alignedBytes;
          const wav = encodePcmChunksToWav(chunks, alignedBytes);
          emitPartial(wav, Date.now() - startedAt);
        }, PARTIAL_EMIT_INTERVAL_MS);
        partialTimer.unref?.();
      }

      activeStdout.on("data", onStdoutData);
      options.signal.addEventListener("abort", onAbort, { once: true });
      activeChild.once("exit", onUnexpectedExit);
      // Keep error listener attached so late shutdown errors never crash EventEmitter.
      activeChild.on("error", onChildError);

      return {
        async stop(): Promise<Buffer | null> {
          if (stopped) {
            await lifecycle.terminate();
            return null;
          }
          stopped = true;
          detachActiveListeners();
          let wav: Buffer | null = null;
          let encodeError: unknown;
          let hasEncodeError = false;
          try {
            const alignedBytes = alignPcmByteLength(totalBytes);
            if (alignedBytes > 0) {
              wav = encodePcmChunksToWav(chunks, alignedBytes);
            }
          } catch (error) {
            encodeError = error;
            hasEncodeError = true;
          } finally {
            clearBuffers();
          }
          try {
            await lifecycle.terminate();
          } catch (terminateError) {
            wav?.fill(0);
            if (!hasEncodeError) throw terminateError;
          }
          if (hasEncodeError) {
            wav?.fill(0);
            throw encodeError;
          }
          return wav;
        },
        cancel(): Promise<void> {
          stopped = true;
          detachActiveListeners();
          clearBuffers();
          return lifecycle.terminate();
        },
        waitForExit(): Promise<void> {
          return lifecycle.terminate();
        },
      };
    },
  };
}
