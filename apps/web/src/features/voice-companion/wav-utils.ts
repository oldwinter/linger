import type { VoiceClipQualityMetrics, VoiceQualityWarning } from "./types";

export const MIN_CLIP_DURATION_SEC = 5;
export const MAX_CLIP_DURATION_SEC = 30;
export const IDEAL_CLIP_DURATION_SEC = 10;

export interface LocalWavInspectionResult {
  readonly valid: boolean;
  readonly errorMessage?: string;
  readonly metrics?: VoiceClipQualityMetrics;
}

function readAscii(view: DataView, start: number, length: number): string {
  let out = "";
  for (let i = 0; i < length; i += 1) {
    out += String.fromCharCode(view.getUint8(start + i));
  }
  return out;
}

function toDbfs(linear: number): number {
  if (linear <= 1e-9) return -96;
  return Number((20 * Math.log10(linear)).toFixed(1));
}

function percentile(sorted: readonly number[], ratio: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.floor(ratio * (sorted.length - 1))),
  );
  return sorted[idx] ?? 0;
}

/**
 * Inspects a local WAV file completely in-browser to give instant duration,
 * SNR, clipping, and 0-100 quality feedback before registering the voice clip.
 */
export function inspectLocalWavBytes(
  bytes: Uint8Array,
): LocalWavInspectionResult {
  if (bytes.byteLength < 44) {
    return {
      valid: false,
      errorMessage: "Select a valid PCM WAV audio file.",
    };
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (readAscii(view, 0, 4) !== "RIFF" || readAscii(view, 8, 4) !== "WAVE") {
    return {
      valid: false,
      errorMessage: "Unsupported audio file: expected a RIFF/WAVE WAV clip.",
    };
  }

  let audioFormat: number | undefined;
  let channels: number | undefined;
  let sampleRateHz: number | undefined;
  let bitsPerSample: number | undefined;
  let dataStart: number | undefined;
  let dataLength: number | undefined;

  let offset = 12;
  while (offset + 8 <= bytes.byteLength) {
    const chunkId = readAscii(view, offset, 4);
    const chunkSize = view.getUint32(offset + 4, true);
    const payloadStart = offset + 8;
    const payloadEnd = payloadStart + chunkSize;
    if (payloadEnd > bytes.byteLength) {
      return {
        valid: false,
        errorMessage: "WAV file appears truncated or corrupted.",
      };
    }
    if (chunkId === "fmt " && chunkSize >= 16) {
      audioFormat = view.getUint16(payloadStart, true);
      channels = view.getUint16(payloadStart + 2, true);
      sampleRateHz = view.getUint32(payloadStart + 4, true);
      bitsPerSample = view.getUint16(payloadStart + 14, true);
    } else if (chunkId === "data") {
      dataStart = payloadStart;
      dataLength = chunkSize;
      break;
    }
    offset = payloadEnd + (chunkSize % 2);
  }

  if (
    audioFormat === undefined ||
    channels === undefined ||
    sampleRateHz === undefined ||
    bitsPerSample === undefined ||
    dataStart === undefined ||
    dataLength === undefined
  ) {
    return {
      valid: false,
      errorMessage: "WAV file is missing required format or audio data chunks.",
    };
  }

  const supportedPcm =
    (audioFormat === 1 && bitsPerSample === 16) ||
    (audioFormat === 3 && bitsPerSample === 32);
  if (!supportedPcm || channels < 1 || channels > 2 || sampleRateHz < 8_000) {
    return {
      valid: false,
      errorMessage:
        "Use mono or stereo 16-bit PCM (or 32-bit float) WAV at 8 kHz or higher.",
    };
  }

  const bytesPerSample = bitsPerSample / 8;
  const frameSize = bytesPerSample * channels;
  const totalFrames = Math.floor(dataLength / frameSize);
  if (totalFrames <= 0) {
    return {
      valid: false,
      errorMessage: "WAV audio clip contains no samples.",
    };
  }

  const durationSec = totalFrames / sampleRateHz;
  if (
    durationSec < MIN_CLIP_DURATION_SEC ||
    durationSec > MAX_CLIP_DURATION_SEC
  ) {
    return {
      valid: false,
      errorMessage: `Clip must be between ${MIN_CLIP_DURATION_SEC}s and ${MAX_CLIP_DURATION_SEC}s (detected ${durationSec.toFixed(1)}s).`,
    };
  }

  const samples = new Float32Array(totalFrames);
  let sumSq = 0;
  let peak = 0;
  let clipped = 0;
  for (let frame = 0; frame < totalFrames; frame += 1) {
    let channelSum = 0;
    const base = dataStart + frame * frameSize;
    for (let ch = 0; ch < channels; ch += 1) {
      const sampleOffset = base + ch * bytesPerSample;
      channelSum +=
        audioFormat === 1
          ? view.getInt16(sampleOffset, true) / 32_768
          : view.getFloat32(sampleOffset, true);
    }
    const sample = channelSum / channels;
    samples[frame] = sample;
    sumSq += sample * sample;
    const abs = Math.abs(sample);
    if (abs > peak) peak = abs;
    if (abs >= 0.995) clipped += 1;
  }

  const overallRms = Math.sqrt(sumSq / totalFrames);
  const rmsDbfs = toDbfs(overallRms);
  const peakDbfs = toDbfs(peak);
  const clippingRatio = clipped / totalFrames;

  if (rmsDbfs < -50) {
    return {
      valid: false,
      errorMessage: "Clip is too quiet; record closer to your microphone.",
    };
  }
  if (clippingRatio > 0.05) {
    return {
      valid: false,
      errorMessage: "Clip is heavily distorted; lower microphone gain.",
    };
  }

  const frameLen = Math.max(1, Math.round(sampleRateHz * 0.02));
  const frameRms: number[] = [];
  for (let start = 0; start + frameLen <= samples.length; start += frameLen) {
    let sq = 0;
    for (let i = start; i < start + frameLen; i += 1) {
      const s = samples[i] ?? 0;
      sq += s * s;
    }
    frameRms.push(Math.sqrt(sq / frameLen));
  }
  frameRms.sort((a, b) => a - b);

  const floorRms = percentile(frameRms, 0.1);
  const activeRms = percentile(frameRms, 0.85);
  const snrDb =
    floorRms < 1e-5
      ? 45
      : Math.min(
          45,
          Number(
            (20 * Math.log10(Math.max(1, activeRms / floorRms))).toFixed(1),
          ),
        );

  const warnings: VoiceQualityWarning[] = [];
  let score = 100;
  if (sampleRateHz < 16_000) {
    score -= 15;
    warnings.push("low_sample_rate");
  }
  if (durationSec < 7) {
    score -= 10;
    warnings.push("short_clip");
  } else if (durationSec > 20) {
    score -= 5;
    warnings.push("long_clip");
  } else {
    score -= Math.min(
      6,
      Math.round(Math.abs(durationSec - IDEAL_CLIP_DURATION_SEC) * 0.5),
    );
  }
  if (clippingRatio > 0.005) {
    score -= Math.min(20, Math.round(clippingRatio * 400));
    warnings.push("mild_clipping");
  }
  if (snrDb < 16) {
    score -= Math.min(25, Math.round((16 - snrDb) * 2.5));
    warnings.push("moderate_background_noise");
  }

  return {
    valid: true,
    metrics: {
      sampleRateHz,
      channels,
      bitsPerSample,
      durationSec: Number(durationSec.toFixed(1)),
      rmsDbfs,
      peakDbfs,
      snrDb,
      clippingRatio: Number(clippingRatio.toFixed(4)),
      qualityScore: Math.max(0, Math.min(100, Math.round(score))),
      warnings,
    },
  };
}

/** Encodes mono Float32 samples in [-1, 1] into a standard 16-bit PCM WAV byte array. */
export function encodeMonoPcm16Wav(
  samples: Float32Array,
  sampleRateHz: number,
): Uint8Array<ArrayBuffer> {
  const dataLength = samples.length * 2;
  const buffer = new ArrayBuffer(44 + dataLength);
  const view = new DataView(buffer);

  const writeAscii = (offset: number, text: string): void => {
    for (let i = 0; i < text.length; i += 1) {
      view.setUint8(offset + i, text.charCodeAt(i));
    }
  };

  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataLength, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRateHz, true);
  view.setUint32(28, sampleRateHz * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, "data");
  view.setUint32(40, dataLength, true);

  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0));
    const int16 =
      clamped < 0 ? Math.round(clamped * 32_768) : Math.round(clamped * 32_767);
    view.setInt16(44 + i * 2, int16, true);
  }
  return new Uint8Array(buffer);
}

/** Converts raw bytes into base64 without overflowing call stacks on large clips. */
export function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

/** Decodes a base64 WAV payload into an object URL (or data URL fallback). */
export function base64ToAudioUrl(
  base64: string,
  contentType = "audio/wav",
): { readonly url: string; readonly revoke: () => void } | null {
  const trimmed = base64.trim();
  if (!trimmed) return null;
  const clean = trimmed.includes(",")
    ? trimmed.slice(trimmed.indexOf(",") + 1)
    : trimmed;
  if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
    try {
      const binary = atob(clean);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
      }
      const blob = new Blob([bytes], { type: contentType });
      const objectUrl = URL.createObjectURL(blob);
      return {
        url: objectUrl,
        revoke: () => {
          if (typeof URL.revokeObjectURL === "function") {
            URL.revokeObjectURL(objectUrl);
          }
        },
      };
    } catch {
      return null;
    }
  }
  return {
    url: `data:${contentType};base64,${clean}`,
    revoke: () => {},
  };
}

/** Formats milliseconds into `m:ss` for podcast timelines and meeting timestamps. */
export function formatTimeMs(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1_000));
  const minutes = Math.floor(totalSec / 60);
  const seconds = totalSec % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}
