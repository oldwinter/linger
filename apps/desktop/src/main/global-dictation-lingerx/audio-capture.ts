// Zero-disk-write RAM streaming microphone capture adapter for Global Dictation.
// Captures 16 kHz mono 16-bit signed PCM via stdout pipe only — never writes
// audio files to disk, always passes `windowsHide: true` and `shell: false`,
// resolves real Windows DirectShow audio capture devices (preferring the
// user's default communications/recording microphone), captures bounded stderr
// for unexpected-exit diagnostics, refuses to spawn if the AbortSignal is
// already aborted, escalates `SIGTERM -> SIGKILL` across the child process
// group if a hung recorder or probe does not exit promptly, and awaits bounded
// process exit on stop, cancel, abort, and dispose.

import { spawn, type ChildProcess } from "node:child_process";
import type { Readable } from "node:stream";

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
const MAX_PROBE_OUTPUT_BYTES = 64 * 1024;
const MAX_DIAGNOSTIC_STDERR_CHARS = 512;
export const DEFAULT_CAPTURE_SIGKILL_GRACE_MS = 1_500;
export const DEFAULT_CAPTURE_EXIT_WAIT_MS = 2_000;
export const DEFAULT_CAPTURE_STDERR_MAX_BYTES = 8 * 1024;
export const DEFAULT_WINDOWS_PROBE_TIMEOUT_MS = 3_000;

export class AudioCaptureAbortedError extends Error {
  constructor(message = "Audio capture was aborted before starting.") {
    super(message);
    this.name = "AudioCaptureAbortedError";
  }
}

export interface WindowsDshowAudioDevice {
  readonly name: string;
  readonly alternativeName?: string;
}

export interface WindowsDefaultAudioEndpointHint {
  readonly communicationsEndpointId?: string;
  readonly consoleEndpointId?: string;
  readonly defaultDeviceName?: string;
}

const DSHOW_PREFIX_RE = /^\s*(?:\[dshow\s+@[^\]]+\]\s*)?/i;
const DSHOW_VIDEO_HEADER_RE = /^DirectShow video devices\b/i;
const DSHOW_AUDIO_HEADER_RE = /^DirectShow audio devices\b/i;
const DSHOW_ALT_NAME_RE = /^Alternative name\s+"([^"]+)"\s*$/i;
const DSHOW_MODERN_DEVICE_RE = /^"(.+)"\s+\(([^)]+)\)\s*$/;
const DSHOW_LEGACY_DEVICE_RE = /^"(.+)"\s*$/;
const GUID_RE =
  /\{[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}/i;
const ANSI_ESCAPE_RE = new RegExp(
  String.raw`${String.fromCharCode(0x1b)}\[[0-9;?]*[ -/]*[@-~]`,
  "g",
);

// Resolves Windows default capture endpoint IDs via Core Audio COM
// (IMMDeviceEnumerator) and falls back to WinMM waveInGetDevCapsW(0) so we can
// match the user's preferred microphone against ffmpeg's DirectShow list even
// for non-ASCII or duplicate friendly names.
const WINDOWS_DEFAULT_AUDIO_ENDPOINT_PS = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$code = @'
using System;
using System.Runtime.InteropServices;

public static class LingerDefaultAudioProbe {
  [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
  private class MMDeviceEnumerator {}

  [Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IMMDevice {
    int Activate(ref Guid iid, int dwClsCtx, IntPtr pActivationParams, out IntPtr ppInterface);
    int OpenPropertyStore(int stgmAccess, out IntPtr ppProperties);
    int GetId([MarshalAs(UnmanagedType.LPWStr)] out string ppstrId);
  }

  [Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IMMDeviceEnumerator {
    int EnumAudioEndpoints(int dataFlow, int dwStateMask, out IntPtr ppDevices);
    int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice ppEndpoint);
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct WAVEINCAPSW {
    public ushort wMid;
    public ushort wPid;
    public uint vDriverVersion;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
    public string szPname;
    public uint dwFormats;
    public ushort wChannels;
    public ushort wReserved1;
  }

  [DllImport("winmm.dll", CharSet = CharSet.Unicode)]
  private static extern uint waveInGetDevCapsW(UIntPtr uDeviceID, out WAVEINCAPSW pwic, uint cbwic);

  public static string GetEndpointId(int role) {
    IMMDeviceEnumerator enumerator = null;
    IMMDevice device = null;
    try {
      enumerator = (IMMDeviceEnumerator)(new MMDeviceEnumerator());
      int hr = enumerator.GetDefaultAudioEndpoint(1, role, out device);
      if (hr != 0 || device == null) return "";
      string id;
      hr = device.GetId(out id);
      return hr == 0 && id != null ? id : "";
    } catch {
      return "";
    } finally {
      if (device != null) Marshal.ReleaseComObject(device);
      if (enumerator != null) Marshal.ReleaseComObject(enumerator);
    }
  }

  public static string GetWaveInDefaultName() {
    try {
      WAVEINCAPSW caps;
      uint res = waveInGetDevCapsW(UIntPtr.Zero, out caps, (uint)Marshal.SizeOf(typeof(WAVEINCAPSW)));
      return res == 0 && caps.szPname != null ? caps.szPname : "";
    } catch {
      return "";
    }
  }
}
'@
try {
  Add-Type -TypeDefinition $code -Language CSharp -ErrorAction Stop | Out-Null
  $result = [ordered]@{
    communicationsEndpointId = [LingerDefaultAudioProbe]::GetEndpointId(2)
    consoleEndpointId = [LingerDefaultAudioProbe]::GetEndpointId(0)
    defaultDeviceName = [LingerDefaultAudioProbe]::GetWaveInDefaultName()
  }
  $result | ConvertTo-Json -Compress
} catch {
  '{}'
}
`.trim();

function stripNullBytes(value: string): string {
  return value.replaceAll("\0", "");
}

/**
 * Parses `ffmpeg -hide_banner -list_devices true -f dshow -i dummy` output
 * across both modern ffmpeg (`"Name" (audio)` + `Alternative name "..."`) and
 * legacy ffmpeg (`DirectShow audio devices` section + `"Name"` +
 * `Alternative name "..."`). Ignores video-only and `(none)` devices.
 */
export function parseWindowsDshowAudioDevices(
  output: string,
): WindowsDshowAudioDevice[] {
  const devices: Array<{ name: string; alternativeName?: string }> = [];
  let section: "none" | "video" | "audio" = "none";
  let lastAudioDeviceIndex = -1;

  for (const rawLine of output.split(/\r?\n/)) {
    const line = stripNullBytes(rawLine).replace(DSHOW_PREFIX_RE, "").trim();
    if (!line) continue;

    if (DSHOW_VIDEO_HEADER_RE.test(line)) {
      section = "video";
      lastAudioDeviceIndex = -1;
      continue;
    }
    if (DSHOW_AUDIO_HEADER_RE.test(line)) {
      section = "audio";
      lastAudioDeviceIndex = -1;
      continue;
    }

    const altMatch = DSHOW_ALT_NAME_RE.exec(line);
    if (altMatch) {
      const altName = altMatch[1]?.trim();
      if (
        altName &&
        lastAudioDeviceIndex >= 0 &&
        devices[lastAudioDeviceIndex] &&
        !devices[lastAudioDeviceIndex]!.alternativeName
      ) {
        devices[lastAudioDeviceIndex]!.alternativeName = altName;
      }
      lastAudioDeviceIndex = -1;
      continue;
    }

    const modernMatch = DSHOW_MODERN_DEVICE_RE.exec(line);
    if (modernMatch) {
      const name = modernMatch[1]?.trim() ?? "";
      const kindTokens = (modernMatch[2] ?? "")
        .split(",")
        .map((token) => token.trim().toLowerCase());
      const isAudio =
        kindTokens.includes("audio") && !kindTokens.includes("none");
      if (isAudio && name) {
        devices.push({ name });
        lastAudioDeviceIndex = devices.length - 1;
      } else {
        lastAudioDeviceIndex = -1;
      }
      continue;
    }

    if (section === "audio") {
      const legacyMatch = DSHOW_LEGACY_DEVICE_RE.exec(line);
      if (legacyMatch) {
        const name = legacyMatch[1]?.trim() ?? "";
        if (name) {
          devices.push({ name });
          lastAudioDeviceIndex = devices.length - 1;
          continue;
        }
      }
    }

    lastAudioDeviceIndex = -1;
  }

  return devices;
}

/**
 * Parses the JSON line produced by `WINDOWS_DEFAULT_AUDIO_ENDPOINT_PS`.
 * Returns `null` on empty or malformed output so callers fall back cleanly.
 */
export function parseWindowsDefaultAudioEndpointOutput(
  rawStdout: string,
): WindowsDefaultAudioEndpointHint | null {
  const trimmed = rawStdout.trim();
  if (!trimmed) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const obj = parsed as Record<string, unknown>;
  const communicationsEndpointId =
    typeof obj.communicationsEndpointId === "string" &&
    obj.communicationsEndpointId.trim()
      ? stripNullBytes(obj.communicationsEndpointId.trim())
      : undefined;
  const consoleEndpointId =
    typeof obj.consoleEndpointId === "string" && obj.consoleEndpointId.trim()
      ? stripNullBytes(obj.consoleEndpointId.trim())
      : undefined;
  const defaultDeviceName =
    typeof obj.defaultDeviceName === "string" && obj.defaultDeviceName.trim()
      ? stripNullBytes(obj.defaultDeviceName.trim())
      : undefined;
  if (!communicationsEndpointId && !consoleEndpointId && !defaultDeviceName) {
    return null;
  }
  return {
    ...(communicationsEndpointId ? { communicationsEndpointId } : {}),
    ...(consoleEndpointId ? { consoleEndpointId } : {}),
    ...(defaultDeviceName ? { defaultDeviceName } : {}),
  };
}

function extractGuid(value: string | undefined): string | null {
  if (!value) return null;
  const matches = value.match(new RegExp(GUID_RE.source, "gi"));
  if (!matches || matches.length === 0) return null;
  // Core Audio endpoint IDs look like `{0.0.1.00000000}.{endpoint-guid}` and
  // DirectShow alternative names look like
  // `@device_cm_{category-guid}\wave_{endpoint-guid}`, so the trailing GUID
  // identifies the audio endpoint.
  return matches[matches.length - 1]!.toLowerCase();
}

function deviceMatchesEndpointGuid(
  device: WindowsDshowAudioDevice,
  endpointGuid: string | null,
): boolean {
  if (!endpointGuid || !device.alternativeName) return false;
  return extractGuid(device.alternativeName) === endpointGuid;
}

/**
 * Orders enumerated DirectShow audio capture devices so the user's Windows
 * default communications/recording microphone comes first, preserving all
 * remaining devices in enumeration order as safe fallbacks.
 */
export function selectWindowsDshowAudioDevices(
  devices: readonly WindowsDshowAudioDevice[],
  hint?: WindowsDefaultAudioEndpointHint | null,
): WindowsDshowAudioDevice[] {
  if (devices.length <= 1 || !hint) {
    return [...devices];
  }

  const commGuid = extractGuid(hint.communicationsEndpointId);
  const consoleGuid = extractGuid(hint.consoleEndpointId);
  const normalizedName = hint.defaultDeviceName?.trim().toLowerCase() ?? "";

  const score = (device: WindowsDshowAudioDevice): number => {
    if (commGuid && deviceMatchesEndpointGuid(device, commGuid)) return 0;
    if (consoleGuid && deviceMatchesEndpointGuid(device, consoleGuid)) return 1;
    if (normalizedName) {
      const candidate = device.name.trim().toLowerCase();
      if (candidate === normalizedName) return 2;
      // WinMM `waveInGetDevCapsW` truncates `szPname` to 31 UTF-16 code units.
      if (
        normalizedName.length >= 3 &&
        (candidate.startsWith(normalizedName) ||
          normalizedName.startsWith(candidate))
      ) {
        return 3;
      }
    }
    return 4;
  };

  return devices
    .map((device, index) => ({ device, index, rank: score(device) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.device);
}

/**
 * Formats a DirectShow `-i` argument value for `ffmpeg` (`shell: false`).
 * Prefers DirectShow's `Alternative name` when available because it avoids
 * colon delimiter collisions, duplicate friendly names, and non-ASCII
 * codepage issues on Windows.
 */
export function formatWindowsDshowAudioInput(
  device: WindowsDshowAudioDevice,
): string {
  const target = device.alternativeName?.trim() || device.name.trim();
  return `audio=${target}`;
}

function replaceControlCharsWithSpace(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      out += " ";
    } else {
      out += value[i]!;
    }
  }
  return out;
}

/**
 * Sanitizes captured process `stderr` for single-line diagnostic error messages.
 */
export function sanitizeCaptureStderr(
  raw: string,
  truncated = false,
  maxChars = MAX_DIAGNOSTIC_STDERR_CHARS,
): string {
  const cleaned = replaceControlCharsWithSpace(raw.replace(ANSI_ESCAPE_RE, " "))
    .replace(/^\uFFFD+/, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  if (cleaned.length <= maxChars) {
    return truncated ? `... ${cleaned}` : cleaned;
  }
  return `... ${cleaned.slice(cleaned.length - maxChars).trimStart()}`;
}

interface BoundedStderrCollector {
  push(chunk: Buffer | string): void;
  drain(stream: Readable | null | undefined): void;
  readSanitized(): string;
  clear(): void;
}

function createBoundedStderrCollector(
  maxBytes = DEFAULT_CAPTURE_STDERR_MAX_BYTES,
): BoundedStderrCollector {
  const limit = Math.max(64, Math.round(maxBytes));
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let truncated = false;

  const push = (chunk: Buffer | string): void => {
    const buf =
      typeof chunk === "string"
        ? Buffer.from(chunk, "utf8")
        : Buffer.isBuffer(chunk)
          ? chunk
          : null;
    if (!buf || buf.byteLength === 0) return;

    if (buf.byteLength >= limit) {
      for (const existing of chunks) existing.fill(0);
      chunks.length = 0;
      chunks.push(Buffer.from(buf.subarray(buf.byteLength - limit)));
      totalBytes = limit;
      truncated = true;
      return;
    }

    chunks.push(Buffer.from(buf));
    totalBytes += buf.byteLength;

    while (totalBytes > limit && chunks.length > 0) {
      const excess = totalBytes - limit;
      const head = chunks[0]!;
      if (head.byteLength <= excess) {
        head.fill(0);
        chunks.shift();
        totalBytes -= head.byteLength;
        truncated = true;
      } else {
        const sliced = Buffer.from(head.subarray(excess));
        head.fill(0);
        chunks[0] = sliced;
        totalBytes = limit;
        truncated = true;
      }
    }
  };

  const drain = (stream: Readable | null | undefined): void => {
    if (!stream || typeof stream.read !== "function") return;
    try {
      let piece: unknown = stream.read();
      while (piece !== null) {
        if (Buffer.isBuffer(piece) || typeof piece === "string") {
          push(piece);
        }
        piece = stream.read();
      }
    } catch {
      // Ignore read errors on closed/destroyed stderr pipes.
    }
  };

  const readSanitized = (): string => {
    if (chunks.length === 0) return "";
    const text = Buffer.concat(chunks, totalBytes).toString("utf8");
    return sanitizeCaptureStderr(text, truncated);
  };

  const clear = (): void => {
    for (const chunk of chunks) {
      chunk.fill(0);
    }
    chunks.length = 0;
    totalBytes = 0;
    truncated = false;
  };

  return { push, drain, readSanitized, clear };
}

function formatUnexpectedExitError(
  code: number | null,
  signal: NodeJS.Signals | null,
  stderrDetail: string,
): Error {
  const base = `Audio capture process exited unexpectedly (code: ${String(code)}, signal: ${String(signal)})`;
  return new Error(stderrDetail ? `${base}: ${stderrDetail}` : `${base}.`);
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

function buildWindowsFfmpegCaptureCommand(
  device: WindowsDshowAudioDevice,
): CaptureCommand {
  return {
    file: "ffmpeg",
    args: [
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "dshow",
      "-i",
      formatWindowsDshowAudioInput(device),
      "-ac",
      "1",
      "-ar",
      String(SAMPLE_RATE),
      "-f",
      "s16le",
      "pipe:1",
    ],
  };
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

export type AudioCaptureSpawnImpl = (
  file: string,
  args: readonly string[],
  options: {
    readonly stdio: ["ignore", "pipe", "pipe"];
    readonly detached: boolean;
    readonly shell: false;
    readonly windowsHide: true;
  },
) => ChildProcess;

export interface DefaultAudioCaptureOptions {
  readonly platform?: NodeJS.Platform;
  readonly sigkillGraceMs?: number;
  readonly exitWaitTimeoutMs?: number;
  readonly windowsProbeTimeoutMs?: number;
  readonly maxStderrBytes?: number;
  readonly spawnImpl?: AudioCaptureSpawnImpl;
  readonly killProcessGroup?: (pid: number, signal: NodeJS.Signals) => void;
}

interface ChildLifecycleOptions {
  readonly sigkillGraceMs: number;
  readonly exitWaitTimeoutMs: number;
  readonly killProcessGroup: (pid: number, signal: NodeJS.Signals) => void;
}

interface ChildLifecycleController {
  terminate(): Promise<void>;
}

function attachChildLifecycle(
  activeChild: ChildProcess,
  options: ChildLifecycleOptions & {
    readonly platform: NodeJS.Platform;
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

type ProbeOutcome =
  | {
      readonly kind: "completed";
      readonly stdout: string;
      readonly stderr: string;
      readonly exitCode: number | null;
      readonly signal: NodeJS.Signals | null;
      readonly timedOut: boolean;
    }
  | { readonly kind: "unavailable" }
  | { readonly kind: "aborted" };

function runBoundedProbeCommand(
  file: string,
  args: readonly string[],
  options: {
    readonly platform: NodeJS.Platform;
    readonly timeoutMs: number;
    readonly signal: AbortSignal;
    readonly lifecycleOpts: ChildLifecycleOptions;
    readonly spawnImpl?: AudioCaptureSpawnImpl;
  },
): Promise<ProbeOutcome> {
  if (options.signal.aborted) {
    return Promise.resolve({ kind: "aborted" });
  }

  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let child: ChildProcess;

    try {
      child = options.spawnImpl
        ? options.spawnImpl(file, [...args], {
            stdio: ["ignore", "pipe", "pipe"],
            detached: false,
            shell: false,
            windowsHide: true,
          })
        : spawn(file, [...args], {
            stdio: ["ignore", "pipe", "pipe"],
            detached: false,
            shell: false,
            windowsHide: true,
          });
    } catch {
      resolve({ kind: "unavailable" });
      return;
    }

    const lifecycle = attachChildLifecycle(child, {
      platform: options.platform,
      ...options.lifecycleOpts,
    });

    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    const stderrChunks: Buffer[] = [];
    let stderrBytes = 0;

    const appendBounded = (
      target: Buffer[],
      currentBytes: number,
      data: Buffer | string,
    ): number => {
      const buf =
        typeof data === "string"
          ? Buffer.from(data, "utf8")
          : Buffer.isBuffer(data)
            ? data
            : null;
      if (!buf || buf.byteLength === 0) return currentBytes;
      const remaining = MAX_PROBE_OUTPUT_BYTES - currentBytes;
      if (remaining <= 0) return currentBytes;
      const slice =
        buf.byteLength <= remaining ? buf : buf.subarray(0, remaining);
      target.push(Buffer.from(slice));
      return currentBytes + slice.byteLength;
    };

    const onStdout = (data: Buffer | string): void => {
      stdoutBytes = appendBounded(stdoutChunks, stdoutBytes, data);
    };
    const onStderr = (data: Buffer | string): void => {
      stderrBytes = appendBounded(stderrChunks, stderrBytes, data);
    };

    child.stdout?.on("data", onStdout);
    child.stderr?.on("data", onStderr);

    const cleanupListeners = (): void => {
      clearTimeout(timeoutTimer);
      options.signal.removeEventListener("abort", onAbort);
      child.stdout?.off("data", onStdout);
      child.stderr?.off("data", onStderr);
      child.off("error", onError);
      child.off("close", onClose);
    };

    const finish = (outcome: ProbeOutcome): void => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      resolve(outcome);
    };

    const terminateAndFinish = (outcome: ProbeOutcome): void => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      // Guard against late ENOENT after abort/timeout.
      child.on("error", () => undefined);
      void lifecycle.terminate().then(() => {
        resolve(outcome);
      });
    };

    const onAbort = (): void => {
      terminateAndFinish({ kind: "aborted" });
    };

    const onError = (): void => {
      if (settled) return;
      finish(
        options.signal.aborted ? { kind: "aborted" } : { kind: "unavailable" },
      );
    };

    const onClose = (
      exitCode: number | null,
      signal: NodeJS.Signals | null,
    ): void => {
      if (settled) return;
      if (options.signal.aborted) {
        finish({ kind: "aborted" });
        return;
      }
      finish({
        kind: "completed",
        stdout: Buffer.concat(stdoutChunks, stdoutBytes).toString("utf8"),
        stderr: Buffer.concat(stderrChunks, stderrBytes).toString("utf8"),
        exitCode,
        signal,
        timedOut,
      });
    };

    const timeoutTimer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      terminateAndFinish({
        kind: "completed",
        stdout: Buffer.concat(stdoutChunks, stdoutBytes).toString("utf8"),
        stderr: Buffer.concat(stderrChunks, stderrBytes).toString("utf8"),
        exitCode: child.exitCode,
        signal: child.signalCode,
        timedOut: true,
      });
    }, options.timeoutMs);
    timeoutTimer.unref?.();

    options.signal.addEventListener("abort", onAbort, { once: true });
    child.once("error", onError);
    child.once("close", onClose);
  });
}

async function resolveWindowsCaptureCommands(options: {
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  readonly lifecycleOpts: ChildLifecycleOptions;
  readonly spawnImpl?: AudioCaptureSpawnImpl;
}): Promise<CaptureCommand[]> {
  if (options.signal.aborted) {
    throw new AudioCaptureAbortedError();
  }

  const probeAbort = new AbortController();
  const forwardAbort = (): void => {
    probeAbort.abort();
  };
  options.signal.addEventListener("abort", forwardAbort, { once: true });

  const dshowProbePromise = runBoundedProbeCommand(
    "ffmpeg",
    ["-hide_banner", "-list_devices", "true", "-f", "dshow", "-i", "dummy"],
    {
      platform: "win32",
      timeoutMs: options.timeoutMs,
      signal: probeAbort.signal,
      lifecycleOpts: options.lifecycleOpts,
      ...(options.spawnImpl ? { spawnImpl: options.spawnImpl } : {}),
    },
  );

  const defaultEndpointProbePromise = runBoundedProbeCommand(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-Command",
      WINDOWS_DEFAULT_AUDIO_ENDPOINT_PS,
    ],
    {
      platform: "win32",
      timeoutMs: options.timeoutMs,
      signal: probeAbort.signal,
      lifecycleOpts: options.lifecycleOpts,
      ...(options.spawnImpl ? { spawnImpl: options.spawnImpl } : {}),
    },
  );

  try {
    const dshowOutcome = await dshowProbePromise;

    if (options.signal.aborted || dshowOutcome.kind === "aborted") {
      probeAbort.abort();
      await defaultEndpointProbePromise;
      throw new AudioCaptureAbortedError();
    }

    if (dshowOutcome.kind === "unavailable") {
      probeAbort.abort();
      await defaultEndpointProbePromise;
      throw new Error("No local microphone capture utility is available.");
    }

    const devices = parseWindowsDshowAudioDevices(
      `${dshowOutcome.stderr}\n${dshowOutcome.stdout}`,
    );

    if (devices.length === 0) {
      probeAbort.abort();
      await defaultEndpointProbePromise;
      const detail = sanitizeCaptureStderr(dshowOutcome.stderr);
      const base = dshowOutcome.timedOut
        ? "Timed out probing Windows audio capture devices (ffmpeg DirectShow)."
        : "No Windows microphone (DirectShow audio capture device) was found. Connect or enable an audio input device in Windows Sound Settings and try again.";
      throw new Error(detail ? `${base} (${detail})` : base);
    }

    let endpointHint: WindowsDefaultAudioEndpointHint | null = null;
    if (devices.length > 1) {
      const endpointOutcome = await defaultEndpointProbePromise;
      if (options.signal.aborted || endpointOutcome.kind === "aborted") {
        throw new AudioCaptureAbortedError();
      }
      if (endpointOutcome.kind === "completed" && !endpointOutcome.timedOut) {
        endpointHint = parseWindowsDefaultAudioEndpointOutput(
          endpointOutcome.stdout,
        );
      }
    } else {
      // Single DirectShow audio device: no disambiguation needed, abort the
      // companion PowerShell probe promptly and wait for clean exit.
      probeAbort.abort();
      await defaultEndpointProbePromise;
      if (options.signal.aborted) {
        throw new AudioCaptureAbortedError();
      }
    }

    const ordered = selectWindowsDshowAudioDevices(devices, endpointHint);
    return ordered.map(buildWindowsFfmpegCaptureCommand);
  } finally {
    options.signal.removeEventListener("abort", forwardAbort);
  }
}

type SpawnAttemptResult =
  | {
      readonly kind: "spawned";
      readonly child: ChildProcess;
      readonly stderrCollector: BoundedStderrCollector;
      readonly detachStderrListener: () => void;
    }
  | { readonly kind: "unavailable" }
  | { readonly kind: "aborted" };

function trySpawnCapture(
  command: CaptureCommand,
  platform: NodeJS.Platform,
  signal: AbortSignal,
  lifecycleOpts: ChildLifecycleOptions,
  maxStderrBytes: number,
  spawnImpl?: AudioCaptureSpawnImpl,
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
            stdio: ["ignore", "pipe", "pipe"],
            detached,
            shell: false,
            windowsHide: true,
          })
        : spawn(command.file, [...command.args], {
            stdio: ["ignore", "pipe", "pipe"],
            detached,
            shell: false,
            windowsHide: true,
          });
    } catch {
      resolve({ kind: "unavailable" });
      return;
    }

    const stderrCollector = createBoundedStderrCollector(maxStderrBytes);
    const onStderrData = (chunk: Buffer | string): void => {
      stderrCollector.push(chunk);
    };
    child.stderr?.on("data", onStderrData);
    const detachStderrListener = (): void => {
      child.stderr?.off("data", onStderrData);
    };

    const abortSpawnedChild = (): void => {
      if (settled) return;
      settled = true;
      detachStderrListener();
      stderrCollector.clear();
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
      detachStderrListener();
      stderrCollector.clear();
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
      resolve({
        kind: "spawned",
        child,
        stderrCollector,
        detachStderrListener,
      });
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
  const windowsProbeTimeoutMs = Math.max(
    50,
    Math.round(cfg.windowsProbeTimeoutMs ?? DEFAULT_WINDOWS_PROBE_TIMEOUT_MS),
  );
  const maxStderrBytes = Math.max(
    64,
    Math.round(cfg.maxStderrBytes ?? DEFAULT_CAPTURE_STDERR_MAX_BYTES),
  );
  const killProcessGroup =
    cfg.killProcessGroup ??
    ((pid: number, signal: NodeJS.Signals) => {
      process.kill(-pid, signal);
    });
  const lifecycleOpts: ChildLifecycleOptions = {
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

      const commands =
        platform === "win32"
          ? await resolveWindowsCaptureCommands({
              signal: options.signal,
              timeoutMs: windowsProbeTimeoutMs,
              lifecycleOpts,
              ...(cfg.spawnImpl ? { spawnImpl: cfg.spawnImpl } : {}),
            })
          : defaultCaptureCommands(platform);

      let spawned: Extract<SpawnAttemptResult, { kind: "spawned" }> | null =
        null;
      for (const cmd of commands) {
        if (options.signal.aborted) {
          throw new AudioCaptureAbortedError();
        }
        const attempt = await trySpawnCapture(
          cmd,
          platform,
          options.signal,
          lifecycleOpts,
          maxStderrBytes,
          cfg.spawnImpl,
        );
        if (attempt.kind === "aborted") {
          throw new AudioCaptureAbortedError();
        }
        if (attempt.kind === "spawned") {
          spawned = attempt;
          break;
        }
      }
      if (!spawned || !spawned.child.stdout) {
        if (spawned) {
          spawned.detachStderrListener();
          spawned.stderrCollector.clear();
          await attachChildLifecycle(spawned.child, {
            platform,
            ...lifecycleOpts,
          }).terminate();
        }
        if (options.signal.aborted) {
          throw new AudioCaptureAbortedError();
        }
        throw new Error("No local microphone capture utility is available.");
      }

      const activeChild = spawned.child;
      const activeStdout = spawned.child.stdout;
      const stderrCollector = spawned.stderrCollector;
      const detachStderrListener = spawned.detachStderrListener;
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
        stderrCollector.clear();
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
        detachStderrListener();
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
        stderrCollector.drain(activeChild.stderr);
        const stderrDetail = stderrCollector.readSanitized();
        detachActiveListeners();
        clearBuffers();
        options.onError?.(
          formatUnexpectedExitError(code, signal, stderrDetail),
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
        detachActiveListeners();
        clearBuffers();
        await lifecycle.terminate();
        throw new AudioCaptureAbortedError();
      }
      if (activeChild.exitCode !== null || activeChild.signalCode !== null) {
        stopped = true;
        stderrCollector.drain(activeChild.stderr);
        const stderrDetail = stderrCollector.readSanitized();
        detachActiveListeners();
        clearBuffers();
        throw formatUnexpectedExitError(
          activeChild.exitCode,
          activeChild.signalCode,
          stderrDetail,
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
