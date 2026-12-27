// Zero-disk-write RAM streaming microphone capture adapter for Global Dictation.
// Captures 16 kHz mono 16-bit signed PCM via stdout pipe only — never writes
// audio files to disk, always passes `windowsHide: true`, escalates
// `SIGTERM -> SIGKILL` across the child process group if a hung recorder does
// not exit promptly, and awaits bounded process exit on teardown.

import { spawn, type ChildProcess } from "node:child_process";

import type {
  GlobalDictationAudioCapture,
  GlobalDictationAudioCaptureSession,
} from "./controller.js";

const SAMPLE_RATE = 16_000;
const CHANNELS = 1;
const BITS_PER_SAMPLE = 16;
const BYTES_PER_SECOND = SAMPLE_RATE * CHANNELS * (BITS_PER_SAMPLE / 8);
const MAX_CAPTURE_PCM_BYTES = BYTES_PER_SECOND * 305; // Bounded just above 5 min
const PARTIAL_EMIT_INTERVAL_MS = 1_500;
export const DEFAULT_CAPTURE_SIGKILL_GRACE_MS = 1_500;
export const DEFAULT_CAPTURE_EXIT_WAIT_MS = 2_000;

export function encodePcm16LeToWav(
  pcmBytes: Buffer,
  sampleRate = SAMPLE_RATE,
): Buffer {
  const dataSize = pcmBytes.byteLength;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, 4, "ascii");
  header.writeUInt32LE(36 + dataSize, 4);
  header.write("WAVE", 8, 4, "ascii");
  header.write("fmt ", 12, 4, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(CHANNELS, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * CHANNELS * (BITS_PER_SAMPLE / 8), 28);
  header.writeUInt16LE(CHANNELS * (BITS_PER_SAMPLE / 8), 32);
  header.writeUInt16LE(BITS_PER_SAMPLE, 34);
  header.write("data", 36, 4, "ascii");
  header.writeUInt32LE(dataSize, 40);
  return Buffer.concat([header, pcmBytes]);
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

function trySpawnCapture(
  command: CaptureCommand,
  platform: NodeJS.Platform,
  spawnImpl?: DefaultAudioCaptureOptions["spawnImpl"],
): Promise<ChildProcess | null> {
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
      resolve(null);
      return;
    }
    const onError = (): void => {
      if (settled) return;
      settled = true;
      resolve(null);
    };
    const onSpawn = (): void => {
      if (settled) return;
      settled = true;
      child.off("error", onError);
      resolve(child);
    };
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

  return {
    async start(options): Promise<GlobalDictationAudioCaptureSession> {
      const commands = defaultCaptureCommands(platform);
      let child: ChildProcess | null = null;
      for (const cmd of commands) {
        child = await trySpawnCapture(cmd, platform, cfg.spawnImpl);
        if (child) break;
      }
      if (!child || !child.stdout) {
        throw new Error("No local microphone capture utility is available.");
      }

      const activeChild = child;
      const activeStdout = child.stdout;
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let stopped = false;
      let terminating = false;
      let exited =
        activeChild.exitCode !== null || activeChild.signalCode !== null;
      let sigkillTimer: ReturnType<typeof setTimeout> | undefined;
      const startedAt = Date.now();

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

      const clearBuffers = (): void => {
        for (const chunk of chunks) {
          chunk.fill(0);
        }
        chunks.length = 0;
        totalBytes = 0;
      };

      const sendSignal = (signal: NodeJS.Signals): void => {
        if (exited) return;
        if (
          platform !== "win32" &&
          typeof activeChild.pid === "number" &&
          activeChild.pid > 0
        ) {
          try {
            killProcessGroup(activeChild.pid, signal);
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

      const partialTimer = setInterval(() => {
        if (stopped || totalBytes === 0 || !options.onPartialAudio) return;
        const wav = encodePcm16LeToWav(Buffer.concat(chunks, totalBytes));
        options.onPartialAudio(wav, Date.now() - startedAt);
      }, PARTIAL_EMIT_INTERVAL_MS);

      activeStdout.on("data", (data: Buffer) => {
        if (stopped || !Buffer.isBuffer(data) || data.byteLength === 0) return;
        const remaining = MAX_CAPTURE_PCM_BYTES - totalBytes;
        if (remaining <= 0) return;
        const slice =
          data.byteLength <= remaining ? data : data.subarray(0, remaining);
        chunks.push(Buffer.from(slice));
        totalBytes += slice.byteLength;
      });

      const terminateChild = (): Promise<void> => {
        clearInterval(partialTimer);
        if (!exited && !terminating) {
          terminating = true;
          sendSignal("SIGTERM");
          sigkillTimer = setTimeout(() => {
            sigkillTimer = undefined;
            if (!exited) {
              sendSignal("SIGKILL");
            }
          }, sigkillGraceMs);
          sigkillTimer.unref?.();
        }
        if (exited) return Promise.resolve();
        return new Promise<void>((resolve) => {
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
          }, exitWaitTimeoutMs);
          waitTimer.unref?.();
          void exitPromise.then(finish);
        });
      };

      const onAbort = (): void => {
        stopped = true;
        clearBuffers();
        void terminateChild();
      };
      options.signal.addEventListener("abort", onAbort, { once: true });

      activeChild.once("error", (err) => {
        if (stopped) return;
        stopped = true;
        clearBuffers();
        void terminateChild();
        options.onError?.(err);
      });

      return {
        async stop(): Promise<Buffer | null> {
          if (stopped) {
            await terminateChild();
            return null;
          }
          stopped = true;
          options.signal.removeEventListener("abort", onAbort);
          const combined =
            totalBytes > 0 ? Buffer.concat(chunks, totalBytes) : null;
          clearBuffers();
          await terminateChild();
          if (!combined) return null;
          const wav = encodePcm16LeToWav(combined);
          combined.fill(0);
          return wav;
        },
        cancel(): void {
          stopped = true;
          options.signal.removeEventListener("abort", onAbort);
          clearBuffers();
          void terminateChild();
        },
        waitForExit(): Promise<void> {
          return terminateChild();
        },
      };
    },
  };
}
