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

const SAMPLE_RATE = 16_000;
const CHANNELS = 1;
const BITS_PER_SAMPLE = 16;
const PCM_FRAME_BYTES = CHANNELS * (BITS_PER_SAMPLE / 8);
const BYTES_PER_SECOND = SAMPLE_RATE * PCM_FRAME_BYTES;
const MAX_CAPTURE_PCM_BYTES = BYTES_PER_SECOND * 305; // Bounded just above 5 min
const PARTIAL_EMIT_INTERVAL_MS = 1_500;
const MAX_PROBE_OUTPUT_BYTES = 64 * 1024;
const MAX_DIAGNOSTIC_STDERR_CHARS = 512;
const WINMM_SZPNAME_MAX_CHARS = 31;
export const DEFAULT_CAPTURE_SIGKILL_GRACE_MS = 1_500;
export const DEFAULT_CAPTURE_EXIT_WAIT_MS = 2_000;
export const DEFAULT_CAPTURE_STDERR_MAX_BYTES = 8 * 1024;
export const DEFAULT_CAPTURE_STDERR_CLOSE_GRACE_MS = 100;
export const DEFAULT_CAPTURE_STARTUP_PROBE_MS = 350;
export const DEFAULT_WINDOWS_PROBE_TIMEOUT_MS = 3_000;
export const DEFAULT_WINDOWS_TASKKILL_TIMEOUT_MS = 1_500;

export interface GlobalDictationAudioCaptureSession {
  stop(): Promise<Buffer | null>;
  cancel(): void | Promise<void>;
  /** Optional bounded promise resolving once the recorder process has exited. */
  waitForExit?(): Promise<void>;
}

export interface GlobalDictationAudioCapture {
  start(options: {
    readonly onPartialAudio?: (wavChunk: Buffer, elapsedMs: number) => void;
    readonly shouldSamplePartial?: () => boolean;
    readonly onError?: (error: Error) => void;
    readonly signal: AbortSignal;
  }): Promise<GlobalDictationAudioCaptureSession>;
}

export class AudioCaptureAbortedError extends Error {
  constructor(message = "Audio capture was aborted before starting.") {
    super(message);
    this.name = "AudioCaptureAbortedError";
  }
}

export type AudioCaptureErrorCode =
  | "no_audio_input_device"
  | "capture_utility_unavailable"
  | "probe_timed_out"
  | "device_open_failed";

export class AudioCaptureError extends Error {
  readonly code: AudioCaptureErrorCode;

  constructor(code: AudioCaptureErrorCode, message: string) {
    super(message);
    this.name = "AudioCaptureError";
    this.code = code;
  }
}

export interface WindowsDshowAudioDevice {
  readonly name: string;
  readonly alternativeName?: string;
  /**
   * 0-based DirectShow disambiguation index for duplicate friendly names that
   * lack a unique `alternativeName` (passed via `-audio_device_number`).
   */
  readonly duplicateIndex?: number;
}

export interface WindowsDefaultAudioEndpointHint {
  readonly communicationsEndpointId?: string;
  readonly consoleEndpointId?: string;
  readonly defaultDeviceName?: string;
}

// Strips FFmpeg DirectShow log prefixes across legacy (`[dshow @ ...]`),
// modern FFmpeg 7/8/9 (`[in#0 @ ...]`, `[in#0/dshow @ ...]`), and stacked
// parent+child (`[in#0 @ ...] [dshow @ ...]`) formats.
const DSHOW_PREFIX_RE =
  /^\s*(?:\[(?:dshow|in#\d+(?:\/dshow)?)\s+@[^\]]+\]\s*)+/i;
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
// (IMMDeviceEnumerator with explicit [PreserveSig] HRESULT vtable bindings)
// and falls back to WinMM's preferred waveform input device via
// waveInMessage(WAVE_MAPPER, DRVM_MAPPER_PREFERRED_GET) -> waveInGetDevCapsW
// so we match the user's preferred microphone against ffmpeg's DirectShow list
// even for non-ASCII or duplicate friendly names.
export const WINDOWS_DEFAULT_AUDIO_ENDPOINT_PS = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$code = @'
using System;
using System.Runtime.InteropServices;

public static class LingerDefaultAudioProbe {
  private const uint WAVE_MAPPER = 0xFFFFFFFFu;
  private const uint DRVM_MAPPER_PREFERRED_GET = 0x2015u;

  [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
  private class MMDeviceEnumerator {}

  [Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IMMDevice {
    [PreserveSig]
    int Activate(ref Guid iid, int dwClsCtx, IntPtr pActivationParams, out IntPtr ppInterface);
    [PreserveSig]
    int OpenPropertyStore(int stgmAccess, out IntPtr ppProperties);
    [PreserveSig]
    int GetId([MarshalAs(UnmanagedType.LPWStr)] out string ppstrId);
    [PreserveSig]
    int GetState(out int pdwState);
  }

  [Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  private interface IMMDeviceEnumerator {
    [PreserveSig]
    int EnumAudioEndpoints(int dataFlow, int dwStateMask, out IntPtr ppDevices);
    [PreserveSig]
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

  [DllImport("winmm.dll")]
  private static extern uint waveInMessage(UIntPtr hwi, uint uMsg, out uint dw1, out uint dw2);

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
      uint preferredId = WAVE_MAPPER;
      uint flags = 0;
      uint msgRes = waveInMessage(new UIntPtr(WAVE_MAPPER), DRVM_MAPPER_PREFERRED_GET, out preferredId, out flags);
      if (msgRes != 0 || preferredId == WAVE_MAPPER) return "";
      WAVEINCAPSW caps;
      uint res = waveInGetDevCapsW(new UIntPtr(preferredId), out caps, (uint)Marshal.SizeOf(typeof(WAVEINCAPSW)));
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

function hasNonEmptyValue(value: string | undefined): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Returns true when a DirectShow audio device can be safely passed to
 * `ffmpeg -f dshow -i audio=...`. Rejects empty/whitespace-only names and
 * colon-delimited names that lack a colon-free `Alternative name` because
 * ffmpeg's `dshow` demuxer splits `video=...:audio=...` on `:`.
 */
export function isSafeWindowsDshowAudioDevice(
  device: WindowsDshowAudioDevice,
): boolean {
  if (hasNonEmptyValue(device.alternativeName)) {
    return !device.alternativeName.includes(":");
  }
  return hasNonEmptyValue(device.name) && !device.name.includes(":");
}

/**
 * Parses `ffmpeg -hide_banner -list_devices true -f dshow -i dummy` output
 * across both modern ffmpeg (`"Name" (audio)` + `Alternative name "..."`) and
 * legacy ffmpeg (`DirectShow audio devices` section + `"Name"` +
 * `Alternative name "..."`). Ignores video-only, `(none)`, and unsafe
 * colon-delimited devices that lack a safe `Alternative name`, while
 * preserving duplicate USB device names distinctly.
 */
export function parseWindowsDshowAudioDevices(
  output: string,
): WindowsDshowAudioDevice[] {
  const rawDevices: Array<{
    name: string;
    alternativeName?: string;
    duplicateIndex?: number;
  }> = [];
  const nameCounts = new Map<string, number>();
  let section: "none" | "video" | "audio" = "none";
  let lastAudioDeviceIndex = -1;

  const pushAudioDevice = (name: string): void => {
    const seenCount = nameCounts.get(name) ?? 0;
    nameCounts.set(name, seenCount + 1);
    rawDevices.push({
      name,
      ...(seenCount > 0 ? { duplicateIndex: seenCount } : {}),
    });
    lastAudioDeviceIndex = rawDevices.length - 1;
  };

  for (const rawLine of output.split(/\r?\n/)) {
    const line = stripNullBytes(rawLine)
      .replace(ANSI_ESCAPE_RE, "")
      .replace(DSHOW_PREFIX_RE, "")
      .trim();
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
      const rawAltName = altMatch[1];
      if (
        hasNonEmptyValue(rawAltName) &&
        lastAudioDeviceIndex >= 0 &&
        rawDevices[lastAudioDeviceIndex] &&
        !rawDevices[lastAudioDeviceIndex]!.alternativeName
      ) {
        rawDevices[lastAudioDeviceIndex]!.alternativeName = rawAltName;
      }
      lastAudioDeviceIndex = -1;
      continue;
    }

    const modernMatch = DSHOW_MODERN_DEVICE_RE.exec(line);
    if (modernMatch) {
      const rawName = modernMatch[1];
      const kindTokens = (modernMatch[2] ?? "")
        .split(",")
        .map((token) => token.trim().toLowerCase());
      const isAudio =
        kindTokens.includes("audio") && !kindTokens.includes("none");
      if (isAudio && hasNonEmptyValue(rawName)) {
        pushAudioDevice(rawName);
      } else {
        lastAudioDeviceIndex = -1;
      }
      continue;
    }

    if (section === "audio") {
      const legacyMatch = DSHOW_LEGACY_DEVICE_RE.exec(line);
      if (legacyMatch) {
        const rawName = legacyMatch[1];
        if (hasNonEmptyValue(rawName)) {
          pushAudioDevice(rawName);
          continue;
        }
      }
    }

    lastAudioDeviceIndex = -1;
  }

  return rawDevices
    .filter(isSafeWindowsDshowAudioDevice)
    .map((device): WindowsDshowAudioDevice => {
      // When a distinct Alternative name is present, it uniquely identifies
      // the DirectShow device without needing `-audio_device_number`.
      if (hasNonEmptyValue(device.alternativeName)) {
        return {
          name: device.name,
          alternativeName: device.alternativeName,
        };
      }
      return device.duplicateIndex !== undefined && device.duplicateIndex > 0
        ? { name: device.name, duplicateIndex: device.duplicateIndex }
        : { name: device.name };
    });
}

/**
 * Parses the JSON line produced by `WINDOWS_DEFAULT_AUDIO_ENDPOINT_PS`.
 * Returns `null` on empty or malformed output so callers fall back cleanly.
 * Preserves trailing spaces on `defaultDeviceName` so a 31-character truncated
 * WinMM `szPname` ending in whitespace keeps its exact 31-character length.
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
  const rawDefaultName =
    typeof obj.defaultDeviceName === "string"
      ? stripNullBytes(obj.defaultDeviceName).replace(/[\r\n]+/g, "")
      : "";
  const defaultDeviceName = rawDefaultName.trim() ? rawDefaultName : undefined;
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
 * remaining safe devices in enumeration order as fallbacks.
 */
export function selectWindowsDshowAudioDevices(
  devices: readonly WindowsDshowAudioDevice[],
  hint?: WindowsDefaultAudioEndpointHint | null,
): WindowsDshowAudioDevice[] {
  const safeDevices = devices.filter(isSafeWindowsDshowAudioDevice);
  if (safeDevices.length <= 1 || !hint) {
    return [...safeDevices];
  }

  const commGuid = extractGuid(hint.communicationsEndpointId);
  const consoleGuid = extractGuid(hint.consoleEndpointId);
  const rawHintName = hint.defaultDeviceName
    ? stripNullBytes(hint.defaultDeviceName).replace(/[\r\n]+/g, "")
    : "";
  const rawHintLower = rawHintName.toLowerCase();
  const trimmedHintLower = rawHintLower.trim();
  const isTruncatedWinmmHint = rawHintName.length === WINMM_SZPNAME_MAX_CHARS;

  const score = (device: WindowsDshowAudioDevice): number => {
    if (commGuid && deviceMatchesEndpointGuid(device, commGuid)) return 0;
    if (consoleGuid && deviceMatchesEndpointGuid(device, consoleGuid)) return 1;
    if (trimmedHintLower) {
      const candidateLower = device.name.toLowerCase();
      if (isTruncatedWinmmHint) {
        if (candidateLower === rawHintLower) return 2;
        // WinMM `waveInGetDevCapsW` truncates `szPname` to 31 UTF-16 code units.
        // Match strictly forward against longer DirectShow friendly names using
        // the untrimmed 31-unit hint so a trailing space at the truncation
        // boundary cannot falsely exact-match a shorter trimmed device name.
        if (
          candidateLower.length > rawHintLower.length &&
          candidateLower.startsWith(rawHintLower)
        ) {
          return 3;
        }
      } else {
        if (candidateLower === rawHintLower) return 2;
        if (candidateLower.trim() === trimmedHintLower) return 3;
      }
    }
    return 4;
  };

  return safeDevices
    .map((device, index) => ({ device, index, rank: score(device) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.device);
}

/**
 * Formats a DirectShow `-i` argument value for `ffmpeg` (`shell: false`).
 * Prefers DirectShow's `Alternative name` when available because it avoids
 * colon delimiter collisions, duplicate friendly names, and non-ASCII
 * codepage issues on Windows. Preserves exact untrimmed quoted names and
 * rejects empty or unsafe colon-delimited names without a safe
 * `Alternative name`.
 */
export function formatWindowsDshowAudioInput(
  device: WindowsDshowAudioDevice,
): string {
  if (!isSafeWindowsDshowAudioDevice(device)) {
    throw new Error(
      `DirectShow audio device "${device.name}" is empty or contains a colon delimiter without a safe Alternative name.`,
    );
  }
  const target = hasNonEmptyValue(device.alternativeName)
    ? device.alternativeName
    : device.name;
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

export interface BoundedStderrCollector {
  push(chunk: Buffer | string): void;
  drain(stream: Readable | null | undefined): void;
  readSanitized(): string;
  clear(): void;
}

export function createBoundedStderrCollector(
  maxBytes = DEFAULT_CAPTURE_STDERR_MAX_BYTES,
): BoundedStderrCollector {
  const limit = Math.max(64, Math.round(maxBytes));
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let truncated = false;

  const push = (chunk: Buffer | string): void => {
    const fromString = typeof chunk === "string";
    const buf = fromString
      ? Buffer.from(chunk, "utf8")
      : Buffer.isBuffer(chunk)
        ? chunk
        : null;
    if (!buf || buf.byteLength === 0) return;

    try {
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
    } finally {
      if (fromString) {
        buf.fill(0);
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
    const combined = Buffer.concat(chunks, totalBytes);
    try {
      return sanitizeCaptureStderr(combined.toString("utf8"), truncated);
    } finally {
      combined.fill(0);
    }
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

function formatCaptureErrorWithStderr(err: Error, stderrDetail: string): Error {
  if (!stderrDetail) return err;
  const base = err.message.trim() || "Audio capture process error";
  const wrapped = new Error(`${base}: ${stderrDetail}`);
  wrapped.name = err.name;
  return wrapped;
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
  const deviceDisambiguationArgs =
    !hasNonEmptyValue(device.alternativeName) &&
    typeof device.duplicateIndex === "number" &&
    device.duplicateIndex > 0
      ? ["-audio_device_number", String(device.duplicateIndex)]
      : [];
  return {
    file: "ffmpeg",
    args: [
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "dshow",
      ...deviceDisambiguationArgs,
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

export type WindowsTaskkillSpawnImpl = (
  file: string,
  args: readonly string[],
  options: {
    readonly stdio: "ignore";
    readonly detached: false;
    readonly shell: false;
    readonly windowsHide: true;
  },
) => ChildProcess;

/**
 * Terminates a Windows process tree (`/PID <pid> /T /F`) without flashing a
 * console window (`windowsHide: true`, `shell: false`) so descendant processes
 * such as `csc.exe` launched by PowerShell `Add-Type` are never orphaned.
 */
export function createWindowsTaskkillTreeKiller(
  timeoutMs = DEFAULT_WINDOWS_TASKKILL_TIMEOUT_MS,
  spawnImpl?: WindowsTaskkillSpawnImpl,
): (pid: number) => Promise<void> {
  const boundedTimeoutMs = Math.max(50, Math.round(timeoutMs));
  return (pid: number): Promise<void> => {
    if (!Number.isInteger(pid) || pid <= 0) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let settled = false;
      let killer: ChildProcess;
      try {
        killer = spawnImpl
          ? spawnImpl("taskkill", ["/PID", String(pid), "/T", "/F"], {
              stdio: "ignore",
              detached: false,
              shell: false,
              windowsHide: true,
            })
          : spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
              stdio: "ignore",
              detached: false,
              shell: false,
              windowsHide: true,
            });
      } catch {
        resolve();
        return;
      }

      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        killer.off("exit", finish);
        killer.off("close", finish);
        resolve();
      };

      const timer = setTimeout(() => {
        try {
          killer.kill("SIGKILL");
        } catch {
          // Ignore kill errors on an already-exited taskkill process.
        }
        finish();
      }, boundedTimeoutMs);
      timer.unref?.();

      killer.on("error", finish);
      killer.once("exit", finish);
      killer.once("close", finish);
    });
  };
}

export interface DefaultAudioCaptureOptions {
  readonly platform?: NodeJS.Platform;
  readonly sigkillGraceMs?: number;
  readonly exitWaitTimeoutMs?: number;
  readonly startupProbeTimeoutMs?: number;
  readonly stderrCloseGraceMs?: number;
  readonly windowsProbeTimeoutMs?: number;
  readonly maxStderrBytes?: number;
  readonly spawnImpl?: AudioCaptureSpawnImpl;
  readonly killProcessGroup?: (pid: number, signal: NodeJS.Signals) => void;
  readonly killWindowsProcessTree?: (pid: number) => void | Promise<void>;
}

/**
 * Resolves the Windows process-tree killer for `createDefaultAudioCapture`.
 * Returns an explicit override when provided; omits the real OS `taskkill`
 * killer whenever a custom/mock `spawnImpl` is injected or when targeting a
 * non-Windows `platform`; wires `createWindowsTaskkillTreeKiller()` for real
 * Windows production spawning (`platform === "win32"` with no `spawnImpl`).
 */
export function resolveWindowsProcessTreeKiller(
  options: Pick<
    DefaultAudioCaptureOptions,
    "spawnImpl" | "killWindowsProcessTree"
  >,
  platform: NodeJS.Platform,
  createDefaultKiller: () => (
    pid: number,
  ) => void | Promise<void> = createWindowsTaskkillTreeKiller,
): ((pid: number) => void | Promise<void>) | undefined {
  if (options.killWindowsProcessTree) {
    return options.killWindowsProcessTree;
  }
  if (options.spawnImpl || platform !== "win32") {
    return undefined;
  }
  return createDefaultKiller();
}

interface ChildLifecycleOptions {
  readonly sigkillGraceMs: number;
  readonly exitWaitTimeoutMs: number;
  readonly killProcessGroup?: (pid: number, signal: NodeJS.Signals) => void;
  readonly killWindowsProcessTree?: (pid: number) => void | Promise<void>;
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
      activeChild.pid > 0 &&
      options.killProcessGroup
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

  const dispatchDirectKillEscalation = (): void => {
    if (exited) return;
    sendSignal("SIGTERM");
    if (!exited && sigkillTimer === undefined) {
      sigkillTimer = setTimeout(() => {
        sigkillTimer = undefined;
        if (!exited) {
          sendSignal("SIGKILL");
        }
      }, options.sigkillGraceMs);
      sigkillTimer.unref?.();
    }
  };

  const terminate = (): Promise<void> => {
    options.onBeforeTerminate?.();
    if (terminatePromise) return terminatePromise;
    if (!exited && !terminating) {
      terminating = true;
      if (
        options.platform === "win32" &&
        typeof activeChild.pid === "number" &&
        activeChild.pid > 0 &&
        options.killWindowsProcessTree
      ) {
        // Terminate the full Windows process tree (`/PID <pid> /T /F`) while
        // the parent PID is still alive so descendants (e.g. `csc.exe`) are
        // killed too; fall back to direct child termination if still alive.
        void Promise.resolve(options.killWindowsProcessTree(activeChild.pid))
          .catch(() => undefined)
          .finally(() => {
            if (!exited) {
              dispatchDirectKillEscalation();
            }
          });
      } else {
        dispatchDirectKillEscalation();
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

    const readAndZeroProbeOutput = (): {
      readonly stdout: string;
      readonly stderr: string;
    } => {
      const stdoutBuf = Buffer.concat(stdoutChunks, stdoutBytes);
      const stderrBuf = Buffer.concat(stderrChunks, stderrBytes);
      try {
        return {
          stdout: stdoutBuf.toString("utf8"),
          stderr: stderrBuf.toString("utf8"),
        };
      } finally {
        stdoutBuf.fill(0);
        stderrBuf.fill(0);
        for (const c of stdoutChunks) c.fill(0);
        for (const c of stderrChunks) c.fill(0);
        stdoutChunks.length = 0;
        stderrChunks.length = 0;
        stdoutBytes = 0;
        stderrBytes = 0;
      }
    };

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
      for (const c of stdoutChunks) c.fill(0);
      for (const c of stderrChunks) c.fill(0);
      stdoutChunks.length = 0;
      stderrChunks.length = 0;
      resolve(outcome);
    };

    const terminateAndFinish = (outcome: ProbeOutcome): void => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      for (const c of stdoutChunks) c.fill(0);
      for (const c of stderrChunks) c.fill(0);
      stdoutChunks.length = 0;
      stderrChunks.length = 0;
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
      const { stdout, stderr } = readAndZeroProbeOutput();
      finish({
        kind: "completed",
        stdout,
        stderr,
        exitCode,
        signal,
        timedOut,
      });
    };

    const timeoutTimer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      const { stdout, stderr } = readAndZeroProbeOutput();
      terminateAndFinish({
        kind: "completed",
        stdout,
        stderr,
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
      throw new AudioCaptureError(
        "capture_utility_unavailable",
        "No local microphone capture utility is available.",
      );
    }

    const devices = parseWindowsDshowAudioDevices(
      `${dshowOutcome.stderr}\n${dshowOutcome.stdout}`,
    );

    if (devices.length === 0) {
      probeAbort.abort();
      await defaultEndpointProbePromise;
      const detail = sanitizeCaptureStderr(dshowOutcome.stderr);
      if (dshowOutcome.timedOut) {
        const base =
          "Timed out probing Windows audio capture devices (ffmpeg DirectShow).";
        throw new AudioCaptureError(
          "probe_timed_out",
          detail ? `${base} (${detail})` : base,
        );
      }
      const base =
        "No Windows microphone (DirectShow audio capture device) was found. Connect or enable an audio input device in Windows Sound Settings and try again.";
      throw new AudioCaptureError(
        "no_audio_input_device",
        detail ? `${base} (${detail})` : base,
      );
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
      readonly initialChunks: Buffer[];
      readonly detachStartupStdout: () => void;
    }
  | {
      readonly kind: "failed";
      readonly error: Error;
      readonly hasStderrDetail: boolean;
    }
  | { readonly kind: "unavailable" }
  | { readonly kind: "aborted" };

function trySpawnCapture(
  command: CaptureCommand,
  platform: NodeJS.Platform,
  signal: AbortSignal,
  lifecycleOpts: ChildLifecycleOptions,
  maxStderrBytes: number,
  startupProbeTimeoutMs: number,
  stderrCloseGraceMs: number,
  spawnImpl?: AudioCaptureSpawnImpl,
): Promise<SpawnAttemptResult> {
  // Fail closed before invoking spawn if the caller already aborted.
  if (signal.aborted) {
    return Promise.resolve({ kind: "aborted" });
  }

  return new Promise((resolve) => {
    let settled = false;
    let spawned = false;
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

    const initialChunks: Buffer[] = [];
    let initialBytes = 0;
    let startupTimer: ReturnType<typeof setTimeout> | undefined;
    let exitGraceTimer: ReturnType<typeof setTimeout> | undefined;
    let earlyExitInfo: {
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
    } | null = null;

    const clearTimers = (): void => {
      if (startupTimer !== undefined) {
        clearTimeout(startupTimer);
        startupTimer = undefined;
      }
      if (exitGraceTimer !== undefined) {
        clearTimeout(exitGraceTimer);
        exitGraceTimer = undefined;
      }
    };

    const zeroInitialChunks = (): void => {
      for (const chunk of initialChunks) {
        chunk.fill(0);
      }
      initialChunks.length = 0;
      initialBytes = 0;
    };

    const onStartupStdout = (data: Buffer): void => {
      if (!Buffer.isBuffer(data) || data.byteLength === 0) return;
      const remaining = MAX_CAPTURE_PCM_BYTES - initialBytes;
      if (remaining > 0) {
        const slice =
          data.byteLength <= remaining ? data : data.subarray(0, remaining);
        initialChunks.push(Buffer.from(slice));
        initialBytes += slice.byteLength;
      }
      // First PCM byte proves the audio device opened and is streaming.
      if (!settled && spawned && !earlyExitInfo) {
        commitSpawned();
      }
    };

    const detachStartupStdout = (): void => {
      child.stdout?.off("data", onStartupStdout);
    };

    const detachStartupLifecycle = (): void => {
      clearTimers();
      child.off("error", onError);
      child.off("spawn", onSpawn);
      child.off("exit", onEarlyExit);
      child.off("close", onEarlyClose);
      signal.removeEventListener("abort", onAbort);
    };

    const commitSpawned = (): void => {
      if (settled) return;
      if (signal.aborted) {
        abortSpawnedChild();
        return;
      }
      settled = true;
      detachStartupLifecycle();
      resolve({
        kind: "spawned",
        child,
        stderrCollector,
        detachStderrListener,
        initialChunks,
        detachStartupStdout,
      });
    };

    const failEarlyExit = (
      code: number | null,
      exitSignal: NodeJS.Signals | null,
    ): void => {
      if (settled) return;
      settled = true;
      detachStartupLifecycle();
      detachStartupStdout();
      zeroInitialChunks();
      stderrCollector.drain(child.stderr);
      const stderrDetail = stderrCollector.readSanitized();
      detachStderrListener();
      stderrCollector.clear();
      resolve({
        kind: "failed",
        error: formatUnexpectedExitError(code, exitSignal, stderrDetail),
        hasStderrDetail: stderrDetail.length > 0,
      });
    };

    const abortSpawnedChild = (): void => {
      if (settled) return;
      settled = true;
      detachStartupLifecycle();
      detachStartupStdout();
      zeroInitialChunks();
      detachStderrListener();
      stderrCollector.clear();
      // Keep a no-op error listener so a late ENOENT spawn failure after abort
      // can never trigger an unhandled EventEmitter crash.
      child.on("error", () => undefined);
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

    const onError = (err: Error): void => {
      if (settled) return;
      if (signal.aborted) {
        abortSpawnedChild();
        return;
      }
      settled = true;
      detachStartupLifecycle();
      detachStartupStdout();
      zeroInitialChunks();
      if (!spawned) {
        detachStderrListener();
        stderrCollector.clear();
        resolve({ kind: "unavailable" });
        return;
      }

      // Guard against secondary error events while terminating the spawned child.
      child.on("error", () => undefined);
      let childClosed = false;
      const onPostErrorClose = (): void => {
        childClosed = true;
      };
      child.once("close", onPostErrorClose);

      const lifecycle = attachChildLifecycle(child, {
        platform,
        ...lifecycleOpts,
      });

      const finalizePostSpawnError = (): void => {
        child.off("close", onPostErrorClose);
        stderrCollector.drain(child.stderr);
        const stderrDetail = stderrCollector.readSanitized();
        detachStderrListener();
        stderrCollector.clear();
        if (signal.aborted) {
          resolve({ kind: "aborted" });
          return;
        }
        resolve({
          kind: "failed",
          error: formatCaptureErrorWithStderr(err, stderrDetail),
          hasStderrDetail: stderrDetail.length > 0,
        });
      };

      void lifecycle.terminate().then(() => {
        const stderrStream = child.stderr;
        if (
          signal.aborted ||
          childClosed ||
          !stderrStream ||
          stderrStream.readableEnded ||
          stderrStream.destroyed
        ) {
          finalizePostSpawnError();
          return;
        }
        let done = false;
        const finish = (): void => {
          if (done) return;
          done = true;
          clearTimeout(graceTimer);
          child.off("close", finish);
          stderrStream.off("end", finish);
          stderrStream.off("close", finish);
          signal.removeEventListener("abort", finish);
          finalizePostSpawnError();
        };
        const graceTimer = setTimeout(finish, stderrCloseGraceMs);
        graceTimer.unref?.();
        child.once("close", finish);
        stderrStream.once("end", finish);
        stderrStream.once("close", finish);
        signal.addEventListener("abort", finish, { once: true });
      });
    };

    const onEarlyClose = (
      code: number | null,
      exitSignal: NodeJS.Signals | null,
    ): void => {
      if (settled) return;
      if (signal.aborted) {
        abortSpawnedChild();
        return;
      }
      const finalCode = earlyExitInfo ? earlyExitInfo.code : code;
      const finalSignal = earlyExitInfo ? earlyExitInfo.signal : exitSignal;
      earlyExitInfo = null;
      failEarlyExit(finalCode, finalSignal);
    };

    const onEarlyExit = (
      code: number | null,
      exitSignal: NodeJS.Signals | null,
    ): void => {
      if (settled || earlyExitInfo) return;
      if (signal.aborted) {
        abortSpawnedChild();
        return;
      }
      earlyExitInfo = { code, signal: exitSignal };
      if (startupTimer !== undefined) {
        clearTimeout(startupTimer);
        startupTimer = undefined;
      }
      detachStartupStdout();
      zeroInitialChunks();
      // Wait briefly through `close` so trailing stderr lines flushed after
      // `exit` (e.g. DirectShow "Device busy") are captured for diagnostics.
      const stderrStream = child.stderr;
      if (
        !stderrStream ||
        stderrStream.readableEnded ||
        stderrStream.destroyed
      ) {
        failEarlyExit(code, exitSignal);
        return;
      }
      exitGraceTimer = setTimeout(() => {
        exitGraceTimer = undefined;
        const info = earlyExitInfo;
        earlyExitInfo = null;
        failEarlyExit(info?.code ?? code, info?.signal ?? exitSignal);
      }, stderrCloseGraceMs);
      exitGraceTimer.unref?.();
    };

    const onSpawn = (): void => {
      if (settled) return;
      if (signal.aborted) {
        abortSpawnedChild();
        return;
      }
      spawned = true;
      if (child.exitCode !== null || child.signalCode !== null) {
        onEarlyExit(child.exitCode, child.signalCode);
        return;
      }
      // If PCM audio already arrived or the startup probe window is 0ms,
      // commit immediately.
      if (initialBytes > 0 || startupProbeTimeoutMs <= 0) {
        commitSpawned();
        return;
      }
      startupTimer = setTimeout(() => {
        startupTimer = undefined;
        if (settled || earlyExitInfo) return;
        if (child.exitCode !== null || child.signalCode !== null) {
          onEarlyExit(child.exitCode, child.signalCode);
          return;
        }
        commitSpawned();
      }, startupProbeTimeoutMs);
      startupTimer.unref?.();
    };

    // Handle an already-exited child synchronously (e.g. reused mock handle).
    if (child.exitCode !== null || child.signalCode !== null) {
      failEarlyExit(child.exitCode, child.signalCode);
      return;
    }

    child.stdout?.on("data", onStartupStdout);
    signal.addEventListener("abort", onAbort, { once: true });
    child.once("error", onError);
    child.once("exit", onEarlyExit);
    child.once("close", onEarlyClose);
    child.once("spawn", onSpawn);
  });
}

interface ResolvedAudioCaptureStartConfig {
  readonly platform: NodeJS.Platform;
  readonly startupProbeTimeoutMs: number;
  readonly stderrCloseGraceMs: number;
  readonly windowsProbeTimeoutMs: number;
  readonly maxStderrBytes: number;
  readonly spawnImpl?: AudioCaptureSpawnImpl;
  readonly lifecycleOpts: ChildLifecycleOptions;
}

function resolveAudioCaptureStartConfig(
  cfg: DefaultAudioCaptureOptions,
): ResolvedAudioCaptureStartConfig {
  const platform = cfg.platform ?? process.platform;
  const spawnImpl = cfg.spawnImpl;
  const sigkillGraceMs = Math.max(
    1,
    Math.round(cfg.sigkillGraceMs ?? DEFAULT_CAPTURE_SIGKILL_GRACE_MS),
  );
  const exitWaitTimeoutMs = Math.max(
    sigkillGraceMs + 50,
    Math.round(cfg.exitWaitTimeoutMs ?? DEFAULT_CAPTURE_EXIT_WAIT_MS),
  );
  const startupProbeTimeoutMs = Math.max(
    0,
    Math.round(cfg.startupProbeTimeoutMs ?? DEFAULT_CAPTURE_STARTUP_PROBE_MS),
  );
  const stderrCloseGraceMs = Math.max(
    1,
    Math.round(cfg.stderrCloseGraceMs ?? DEFAULT_CAPTURE_STDERR_CLOSE_GRACE_MS),
  );
  const windowsProbeTimeoutMs = Math.max(
    50,
    Math.round(cfg.windowsProbeTimeoutMs ?? DEFAULT_WINDOWS_PROBE_TIMEOUT_MS),
  );
  const maxStderrBytes = Math.max(
    64,
    Math.round(cfg.maxStderrBytes ?? DEFAULT_CAPTURE_STDERR_MAX_BYTES),
  );
  const explicitKillProcessGroup = cfg.killProcessGroup;
  const explicitKillWindowsProcessTree = cfg.killWindowsProcessTree;
  const killProcessGroup =
    explicitKillProcessGroup ??
    (!spawnImpl && platform !== "win32"
      ? (pid: number, signal: NodeJS.Signals) => {
          process.kill(-pid, signal);
        }
      : undefined);
  const killWindowsProcessTree = resolveWindowsProcessTreeKiller(
    {
      ...(spawnImpl ? { spawnImpl } : {}),
      ...(explicitKillWindowsProcessTree
        ? { killWindowsProcessTree: explicitKillWindowsProcessTree }
        : {}),
    },
    platform,
  );
  const lifecycleOpts: ChildLifecycleOptions = {
    sigkillGraceMs,
    exitWaitTimeoutMs,
    ...(killProcessGroup ? { killProcessGroup } : {}),
    ...(killWindowsProcessTree ? { killWindowsProcessTree } : {}),
  };

  return {
    platform,
    startupProbeTimeoutMs,
    stderrCloseGraceMs,
    windowsProbeTimeoutMs,
    maxStderrBytes,
    ...(spawnImpl ? { spawnImpl } : {}),
    lifecycleOpts,
  };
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

  return {
    async start(options): Promise<GlobalDictationAudioCaptureSession> {
      // Fail closed before inspecting/spawning any recorder if already aborted.
      if (options.signal.aborted) {
        throw new AudioCaptureAbortedError();
      }

      // Resolve all spawns and both OS process killers from one immutable
      // per-start() snapshot so mutating the options object before or during
      // start() can never pair a mocked spawnImpl with a real OS killer.
      const {
        platform,
        startupProbeTimeoutMs,
        stderrCloseGraceMs,
        windowsProbeTimeoutMs,
        maxStderrBytes,
        spawnImpl,
        lifecycleOpts,
      } = resolveAudioCaptureStartConfig(cfg);

      const commands =
        platform === "win32"
          ? await resolveWindowsCaptureCommands({
              signal: options.signal,
              timeoutMs: windowsProbeTimeoutMs,
              lifecycleOpts,
              ...(spawnImpl ? { spawnImpl } : {}),
            })
          : defaultCaptureCommands(platform);

      let spawned: Extract<SpawnAttemptResult, { kind: "spawned" }> | null =
        null;
      let lastFailureError: Error | null = null;
      let lastFailureHasStderrDetail = false;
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
          startupProbeTimeoutMs,
          stderrCloseGraceMs,
          spawnImpl,
        );
        if (attempt.kind === "aborted") {
          throw new AudioCaptureAbortedError();
        }
        if (attempt.kind === "failed") {
          if (
            !lastFailureError ||
            (attempt.hasStderrDetail && !lastFailureHasStderrDetail)
          ) {
            lastFailureError = attempt.error;
            lastFailureHasStderrDetail = attempt.hasStderrDetail;
          }
          continue;
        }
        if (attempt.kind === "spawned") {
          spawned = attempt;
          break;
        }
      }
      if (!spawned || !spawned.child.stdout) {
        if (spawned) {
          spawned.detachStartupStdout();
          for (const chunk of spawned.initialChunks) chunk.fill(0);
          spawned.initialChunks.length = 0;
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
        if (lastFailureError) {
          throw new AudioCaptureError(
            "device_open_failed",
            lastFailureError.message,
          );
        }
        throw new AudioCaptureError(
          "capture_utility_unavailable",
          "No local microphone capture utility is available.",
        );
      }

      const activeChild = spawned.child;
      const activeStdout = spawned.child.stdout;
      const stderrCollector = spawned.stderrCollector;
      const detachStderrListener = spawned.detachStderrListener;
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let lastPartialSampledBytes = 0;
      let stopped = false;
      let unexpectedExitReported = false;
      let pendingExitInfo: {
        readonly code: number | null;
        readonly signal: NodeJS.Signals | null;
      } | null = null;
      let pendingUnexpectedExitPromise: Promise<void> | null = null;
      let resolvePendingUnexpectedExit: (() => void) | null = null;
      const startedAt = Date.now();

      // Transfer any PCM chunks buffered during the startup probe seamlessly
      // before handing stdout off to the active listener.
      spawned.detachStartupStdout();
      for (const initialChunk of spawned.initialChunks) {
        chunks.push(initialChunk);
        totalBytes += initialChunk.byteLength;
      }
      spawned.initialChunks.length = 0;

      const clearPcmChunks = (): void => {
        for (const chunk of chunks) {
          chunk.fill(0);
        }
        chunks.length = 0;
        totalBytes = 0;
        lastPartialSampledBytes = 0;
      };

      const clearBuffers = (): void => {
        clearPcmChunks();
        stderrCollector.clear();
      };

      let partialTimer: ReturnType<typeof setInterval> | undefined;
      let exitGraceTimer: ReturnType<typeof setTimeout> | undefined;
      const clearPartialTimer = (): void => {
        if (partialTimer !== undefined) {
          clearInterval(partialTimer);
          partialTimer = undefined;
        }
      };
      const clearExitGraceTimer = (): void => {
        if (exitGraceTimer !== undefined) {
          clearTimeout(exitGraceTimer);
          exitGraceTimer = undefined;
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
        clearExitGraceTimer();
        pendingExitInfo = null;
        options.signal.removeEventListener("abort", onAbort);
        activeStdout.off("data", onStdoutData);
        detachStderrListener();
        activeChild.off("exit", onUnexpectedExit);
        activeChild.off("close", onUnexpectedClose);
      };

      const settlePendingUnexpectedExit = (): void => {
        const resolvePending = resolvePendingUnexpectedExit;
        resolvePendingUnexpectedExit = null;
        pendingUnexpectedExitPromise = null;
        resolvePending?.();
      };

      const onAbort = (): void => {
        if (stopped) return;
        stopped = true;
        unexpectedExitReported = true;
        detachActiveListeners();
        clearBuffers();
        settlePendingUnexpectedExit();
        void lifecycle.terminate();
      };

      const onChildError = (err: Error): void => {
        if (stopped) return;
        stopped = true;
        unexpectedExitReported = true;
        detachActiveListeners();
        clearBuffers();
        settlePendingUnexpectedExit();
        void lifecycle.terminate();
        options.onError?.(err);
      };

      const finalizeUnexpectedExit = (
        code: number | null,
        signal: NodeJS.Signals | null,
      ): void => {
        if (unexpectedExitReported) return;
        unexpectedExitReported = true;
        clearExitGraceTimer();
        pendingExitInfo = null;
        activeChild.off("close", onUnexpectedClose);
        stderrCollector.drain(activeChild.stderr);
        const stderrDetail = stderrCollector.readSanitized();
        detachStderrListener();
        clearBuffers();
        try {
          options.onError?.(
            formatUnexpectedExitError(code, signal, stderrDetail),
          );
        } finally {
          settlePendingUnexpectedExit();
        }
      };

      const onUnexpectedClose = (
        code: number | null,
        signal: NodeJS.Signals | null,
      ): void => {
        if (!pendingExitInfo && stopped) return;
        stopped = true;
        clearPartialTimer();
        options.signal.removeEventListener("abort", onAbort);
        activeStdout.off("data", onStdoutData);
        activeChild.off("exit", onUnexpectedExit);
        const finalCode = pendingExitInfo ? pendingExitInfo.code : code;
        const finalSignal = pendingExitInfo ? pendingExitInfo.signal : signal;
        finalizeUnexpectedExit(finalCode, finalSignal);
      };

      const onUnexpectedExit = (
        code: number | null,
        signal: NodeJS.Signals | null,
      ): void => {
        if (stopped) return;
        stopped = true;
        pendingExitInfo = { code, signal };
        // Halt sampling and zeroize PCM immediately while waiting briefly
        // through `close` so trailing stderr flushed after `exit` is retained.
        clearPartialTimer();
        options.signal.removeEventListener("abort", onAbort);
        activeStdout.off("data", onStdoutData);
        clearPcmChunks();
        const stderrStream = activeChild.stderr;
        if (
          !stderrStream ||
          stderrStream.readableEnded ||
          stderrStream.destroyed
        ) {
          finalizeUnexpectedExit(code, signal);
          return;
        }
        pendingUnexpectedExitPromise = new Promise<void>((resolve) => {
          resolvePendingUnexpectedExit = resolve;
        });
        exitGraceTimer = setTimeout(() => {
          exitGraceTimer = undefined;
          const info = pendingExitInfo;
          finalizeUnexpectedExit(info?.code ?? code, info?.signal ?? signal);
        }, stderrCloseGraceMs);
        exitGraceTimer.unref?.();
      };

      const lifecycle = attachChildLifecycle(activeChild, {
        platform,
        ...lifecycleOpts,
        onBeforeTerminate: clearPartialTimer,
      });

      // Handle an abort or premature exit that landed right as trySpawnCapture settled.
      if (options.signal.aborted) {
        stopped = true;
        unexpectedExitReported = true;
        detachActiveListeners();
        clearBuffers();
        await lifecycle.terminate();
        throw new AudioCaptureAbortedError();
      }
      if (activeChild.exitCode !== null || activeChild.signalCode !== null) {
        stopped = true;
        unexpectedExitReported = true;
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
      activeChild.once("close", onUnexpectedClose);
      // Keep error listener attached so late shutdown errors never crash EventEmitter.
      activeChild.on("error", onChildError);

      return {
        async stop(): Promise<Buffer | null> {
          if (stopped) {
            if (pendingUnexpectedExitPromise) {
              // Wait through `close` or the bounded stderr grace window so
              // trailing diagnostics from an unexpected exit are preserved
              // and reported before clearing stderr buffers.
              await pendingUnexpectedExitPromise;
              await lifecycle.terminate();
              return null;
            }
            unexpectedExitReported = true;
            detachActiveListeners();
            clearBuffers();
            await lifecycle.terminate();
            return null;
          }
          stopped = true;
          unexpectedExitReported = true;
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
          unexpectedExitReported = true;
          detachActiveListeners();
          clearBuffers();
          settlePendingUnexpectedExit();
          return lifecycle.terminate();
        },
        waitForExit(): Promise<void> {
          return lifecycle.terminate();
        },
      };
    },
  };
}
