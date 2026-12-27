// Zero-disk-write RAM streaming microphone capture adapter for Global Dictation.
// Captures 16 kHz mono 16-bit signed PCM via stdout pipe only — never writes
// audio files to disk, always passes `windowsHide: true`, and cleans up child
// processes immediately on stop, cancel, or AbortSignal.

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

function trySpawnCapture(
  command: CaptureCommand,
): Promise<ChildProcess | null> {
  return new Promise((resolve) => {
    let settled = false;
    let child: ChildProcess;
    try {
      child = spawn(command.file, [...command.args], {
        stdio: ["ignore", "pipe", "ignore"],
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
  platform: NodeJS.Platform = process.platform,
): GlobalDictationAudioCapture {
  return {
    async start(options): Promise<GlobalDictationAudioCaptureSession> {
      const commands = defaultCaptureCommands(platform);
      let child: ChildProcess | null = null;
      for (const cmd of commands) {
        child = await trySpawnCapture(cmd);
        if (child) break;
      }
      if (!child || !child.stdout) {
        throw new Error("No local microphone capture utility is available.");
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let stopped = false;
      const startedAt = Date.now();

      const clearBuffers = (): void => {
        for (const chunk of chunks) {
          chunk.fill(0);
        }
        chunks.length = 0;
        totalBytes = 0;
      };

      const partialTimer = setInterval(() => {
        if (stopped || totalBytes === 0 || !options.onPartialAudio) return;
        const wav = encodePcm16LeToWav(Buffer.concat(chunks, totalBytes));
        options.onPartialAudio(wav, Date.now() - startedAt);
      }, PARTIAL_EMIT_INTERVAL_MS);

      child.stdout.on("data", (data: Buffer) => {
        if (stopped || !Buffer.isBuffer(data) || data.byteLength === 0) return;
        const remaining = MAX_CAPTURE_PCM_BYTES - totalBytes;
        if (remaining <= 0) return;
        const slice =
          data.byteLength <= remaining ? data : data.subarray(0, remaining);
        chunks.push(Buffer.from(slice));
        totalBytes += slice.byteLength;
      });

      const killChild = (): void => {
        clearInterval(partialTimer);
        if (!child.killed) {
          try {
            child.kill("SIGTERM");
          } catch {
            // Process may already have exited.
          }
        }
      };

      const onAbort = (): void => {
        stopped = true;
        killChild();
        clearBuffers();
      };
      options.signal.addEventListener("abort", onAbort, { once: true });

      child.once("error", (err) => {
        if (stopped) return;
        stopped = true;
        killChild();
        clearBuffers();
        options.onError?.(err);
      });

      return {
        async stop(): Promise<Buffer | null> {
          if (stopped) return null;
          stopped = true;
          options.signal.removeEventListener("abort", onAbort);
          killChild();
          if (totalBytes === 0) {
            clearBuffers();
            return null;
          }
          const combined = Buffer.concat(chunks, totalBytes);
          clearBuffers();
          const wav = encodePcm16LeToWav(combined);
          combined.fill(0);
          return wav;
        },
        cancel(): void {
          stopped = true;
          options.signal.removeEventListener("abort", onAbort);
          killChild();
          clearBuffers();
        },
      };
    },
  };
}
