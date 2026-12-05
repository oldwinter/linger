import { randomBytes, randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  unlink,
} from "node:fs/promises";
import path from "node:path";

import {
  asError,
  isNodeError,
  isWindowsReservedName,
} from "@linger/service-kit";
import type { JsonLogger } from "@linger/service-kit/node";
import { z } from "zod";

import {
  assertLoopbackEndpoint,
  createVoiceCompanionLogger,
  VoiceCompanionError,
} from "./loopback.js";

export const VOICE_PROFILE_ROLES = [
  "another_me",
  "podcast_host",
  "co_host",
] as const;

export type VoiceProfileRole = (typeof VOICE_PROFILE_ROLES)[number];

export const MIN_REFERENCE_DURATION_SEC = 5;
export const MAX_REFERENCE_DURATION_SEC = 30;
export const IDEAL_REFERENCE_DURATION_SEC = 10;
export const MIN_SAMPLE_RATE_HZ = 8_000;
export const MAX_SAMPLE_RATE_HZ = 96_000;
export const MAX_REFERENCE_AUDIO_BYTES = 16 * 1024 * 1024;
export const MIN_RMS_DBFS = -50;
export const MAX_CLIPPING_RATIO = 0.05;
export const MIN_SNR_DB = 6;

const SAFE_PROFILE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const PROFILES_INDEX_FILE = "profiles.json";
const CLIPS_DIR_NAME = "clips";
const FRAME_DURATION_SEC = 0.02;

export type VoiceQualityWarning =
  | "low_sample_rate"
  | "short_clip"
  | "long_clip"
  | "mild_clipping"
  | "moderate_background_noise"
  | "no_pause_detected";

export interface VoiceClipQualityMetrics {
  readonly sampleRateHz: number;
  readonly channels: number;
  readonly bitsPerSample: number;
  readonly durationSec: number;
  readonly rmsDbfs: number;
  readonly peakDbfs: number;
  readonly snrDb: number;
  readonly clippingRatio: number;
  readonly qualityScore: number;
  readonly warnings: readonly VoiceQualityWarning[];
}

export interface VoiceProfile {
  readonly id: string;
  readonly name: string;
  readonly role: VoiceProfileRole;
  readonly referenceAudioPath: string;
  readonly sampleRateHz: number;
  readonly durationSec: number;
  readonly qualityScore: number;
  readonly createdAt: string;
  readonly qualityMetrics?: VoiceClipQualityMetrics;
  readonly providerVoiceId?: string;
}

export interface VoiceRoleAssignments {
  readonly another_me: string | null;
  readonly podcast_host: string | null;
  readonly co_host: string | null;
}

export interface VoiceRegistrySnapshot {
  readonly profiles: readonly VoiceProfile[];
  readonly assignments: VoiceRoleAssignments;
}

export interface RegisterVoiceProfileInput {
  readonly id?: string;
  readonly name: string;
  readonly role: VoiceProfileRole;
  readonly wavAudio: Buffer;
  readonly activateForRole?: boolean;
  readonly referenceTranscript?: string;
  readonly signal?: AbortSignal;
}

export interface LocalTtsSynthesizeInput {
  readonly text: string;
  readonly voiceProfileId?: string;
  readonly referenceAudioPath?: string;
  readonly speed?: number;
  readonly language?: string;
  readonly signal?: AbortSignal;
}

export interface LocalTtsSynthesizeResult {
  readonly wavAudio: Buffer;
  readonly sampleRateHz: number;
  readonly durationMs: number;
  readonly contentType: "audio/wav";
}

export interface LocalVoiceCloneTtsAdapter {
  readonly endpointUrl: string;
  registerReference?(input: {
    readonly profileId: string;
    readonly referenceAudioPath: string;
    readonly sampleRateHz: number;
    readonly referenceTranscript?: string;
    readonly signal?: AbortSignal;
  }): Promise<{ readonly providerVoiceId: string }>;
  synthesize(input: LocalTtsSynthesizeInput): Promise<LocalTtsSynthesizeResult>;
  deleteReference?(profileId: string, signal?: AbortSignal): Promise<void>;
}

export const DEFAULT_LOCAL_TTS_ENDPOINT_URL =
  "http://127.0.0.1:18772/v1/audio/speech";
export const DEFAULT_LOCAL_TTS_MODEL = "kokoro-v1.1-zh";
const DEFAULT_LOCAL_TTS_SAMPLE_RATE_HZ = 24_000;

export interface HttpLoopbackTtsAdapterOptions {
  readonly endpointUrl?: string;
  readonly modelId?: string;
  readonly defaultVoice?: string;
  readonly defaultSampleRateHz?: number;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly logger?: JsonLogger;
}

export interface HttpLoopbackVoiceCloneAdapterOptions {
  readonly endpointUrl: string;
  readonly modelId?: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly logger?: JsonLogger;
}

export interface VoiceCloneRegistryOptions {
  readonly storageDir: string;
  readonly ttsAdapter?: LocalVoiceCloneTtsAdapter;
  readonly now?: () => Date;
  readonly logger?: JsonLogger;
}

interface ParsedWavPcm {
  readonly sampleRateHz: number;
  readonly channels: number;
  readonly bitsPerSample: number;
  readonly audioFormat: number;
  readonly monoSamples: Float32Array;
  readonly durationSec: number;
}

const voiceProfileRoleSchema = z.enum(VOICE_PROFILE_ROLES);

const qualityMetricsSchema = z.object({
  sampleRateHz: z.number().int().positive(),
  channels: z.number().int().positive(),
  bitsPerSample: z.number().int().positive(),
  durationSec: z.number().positive(),
  rmsDbfs: z.number(),
  peakDbfs: z.number(),
  snrDb: z.number(),
  clippingRatio: z.number().min(0).max(1),
  qualityScore: z.number().int().min(0).max(100),
  warnings: z.array(
    z.enum([
      "low_sample_rate",
      "short_clip",
      "long_clip",
      "mild_clipping",
      "moderate_background_noise",
      "no_pause_detected",
    ]),
  ),
});

const storedProfileSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  role: voiceProfileRoleSchema,
  referenceAudioPath: z.string().min(1),
  sampleRateHz: z.number().int().positive(),
  durationSec: z.number().positive(),
  qualityScore: z.number().int().min(0).max(100),
  createdAt: z.string().min(1),
  qualityMetrics: qualityMetricsSchema.optional(),
  providerVoiceId: z.string().optional(),
});

const storedIndexSchema = z.object({
  version: z.literal(1),
  profiles: z.array(storedProfileSchema),
  assignments: z.object({
    another_me: z.string().nullable(),
    podcast_host: z.string().nullable(),
    co_host: z.string().nullable(),
  }),
});

/** Validates that a profile identifier cannot escape the storage root. */
export function assertSafeProfileId(profileId: string): string {
  const trimmed = profileId.trim();
  if (
    !SAFE_PROFILE_ID_PATTERN.test(trimmed) ||
    isWindowsReservedName(trimmed)
  ) {
    throw new VoiceCompanionError({
      code: "path_traversal_rejected",
      message: `Voice profile id "${profileId}" contains disallowed characters or reserved segments.`,
      details: { profile_id: profileId },
    });
  }
  return trimmed;
}

/**
 * Resolves a path strictly inside `rootDir`, rejecting relative traversal (`..`),
 * null bytes, and symlink escapes.
 */
export async function resolveConfinedPath(
  rootDir: string,
  ...segments: readonly string[]
): Promise<string> {
  for (const segment of segments) {
    if (segment.includes("\0") || isWindowsReservedName(segment)) {
      throw new VoiceCompanionError({
        code: "path_traversal_rejected",
        message: "Path segment is not permitted inside voice storage.",
      });
    }
  }

  const normalizedRoot = path.resolve(rootDir);
  const candidate = path.resolve(normalizedRoot, ...segments);
  const relative = path.relative(normalizedRoot, candidate);
  if (
    relative === "" ||
    relative.startsWith("..") ||
    path.isAbsolute(relative)
  ) {
    throw new VoiceCompanionError({
      code: "path_traversal_rejected",
      message: "Resolved path escapes the voice companion storage directory.",
    });
  }

  let canonicalRoot = normalizedRoot;
  try {
    canonicalRoot = await realpath(normalizedRoot);
  } catch (error) {
    if (!isNodeError(error, "ENOENT")) {
      throw asError(error);
    }
  }

  // Walk existing path prefixes to ensure no intermediate symlink escapes root.
  const parts = relative.split(path.sep);
  let cursor = canonicalRoot;
  for (const part of parts) {
    cursor = path.join(cursor, part);
    try {
      const stat = await lstat(cursor);
      if (stat.isSymbolicLink()) {
        throw new VoiceCompanionError({
          code: "path_traversal_rejected",
          message: "Symbolic links are not permitted inside voice storage.",
        });
      }
    } catch (error) {
      if (isNodeError(error, "ENOENT")) {
        break;
      }
      throw error;
    }
  }

  return path.resolve(canonicalRoot, relative);
}

/** Writes `content` atomically to `targetPath` via temp file + fsync + rename. */
export async function atomicWriteFile(
  targetPath: string,
  content: Buffer | string,
): Promise<void> {
  const dir = path.dirname(targetPath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tempPath = path.join(
    dir,
    `.${path.basename(targetPath)}.${randomBytes(8).toString("hex")}.tmp`,
  );
  const handle = await open(tempPath, "wx", 0o600);
  try {
    const payload =
      typeof content === "string" ? Buffer.from(content, "utf8") : content;
    await handle.writeFile(payload);
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => {});
    await unlink(tempPath).catch(() => {});
    throw error;
  }
  await handle.close();
  try {
    await rename(tempPath, targetPath);
  } catch (error) {
    await unlink(tempPath).catch(() => {});
    throw error;
  }
}

/**
 * Parses a RIFF/WAVE PCM buffer and downmixes to normalized mono Float32 samples
 * in `[-1, 1]`. Rejects malformed headers, compressed codecs, and truncated payloads.
 */
export function parseWavPcm(wavBuffer: Buffer): ParsedWavPcm {
  if (!Buffer.isBuffer(wavBuffer) || wavBuffer.length < 44) {
    throw new VoiceCompanionError({
      code: "reference_audio_invalid_wav",
      message: "Reference audio must be a valid RIFF/WAVE PCM file.",
    });
  }
  if (wavBuffer.length > MAX_REFERENCE_AUDIO_BYTES) {
    throw new VoiceCompanionError({
      code: "reference_audio_invalid_wav",
      message: `Reference audio exceeds the ${MAX_REFERENCE_AUDIO_BYTES} byte limit.`,
      details: { byte_length: wavBuffer.length },
    });
  }

  const riff = wavBuffer.toString("ascii", 0, 4);
  const wave = wavBuffer.toString("ascii", 8, 12);
  if (riff !== "RIFF" || wave !== "WAVE") {
    throw new VoiceCompanionError({
      code: "reference_audio_invalid_wav",
      message: "Invalid WAV header: expected RIFF/WAVE signature.",
    });
  }

  let audioFormat: number | undefined;
  let channels: number | undefined;
  let sampleRateHz: number | undefined;
  let bitsPerSample: number | undefined;
  let dataStart: number | undefined;
  let dataLength: number | undefined;

  let offset = 12;
  while (offset + 8 <= wavBuffer.length) {
    const chunkId = wavBuffer.toString("ascii", offset, offset + 4);
    const chunkSize = wavBuffer.readUInt32LE(offset + 4);
    const payloadStart = offset + 8;
    const payloadEnd = payloadStart + chunkSize;
    if (payloadEnd > wavBuffer.length) {
      throw new VoiceCompanionError({
        code: "reference_audio_invalid_wav",
        message: `Truncated WAV chunk "${chunkId}".`,
      });
    }

    if (chunkId === "fmt ") {
      if (chunkSize < 16) {
        throw new VoiceCompanionError({
          code: "reference_audio_invalid_wav",
          message: "Malformed WAV fmt chunk.",
        });
      }
      audioFormat = wavBuffer.readUInt16LE(payloadStart);
      channels = wavBuffer.readUInt16LE(payloadStart + 2);
      sampleRateHz = wavBuffer.readUInt32LE(payloadStart + 4);
      bitsPerSample = wavBuffer.readUInt16LE(payloadStart + 14);
    } else if (chunkId === "data") {
      dataStart = payloadStart;
      dataLength = chunkSize;
      break;
    }

    // RIFF chunks are word-aligned (padded to an even byte boundary).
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
    throw new VoiceCompanionError({
      code: "reference_audio_invalid_wav",
      message: "WAV file is missing required fmt or data chunks.",
    });
  }

  const supportedPcm =
    (audioFormat === 1 && (bitsPerSample === 16 || bitsPerSample === 24)) ||
    (audioFormat === 3 && bitsPerSample === 32);
  if (!supportedPcm) {
    throw new VoiceCompanionError({
      code: "reference_audio_invalid_wav",
      message: `Unsupported WAV encoding (format=${audioFormat}, bits=${bitsPerSample}); use 16-bit/24-bit PCM or 32-bit float PCM.`,
      details: { audio_format: audioFormat, bits_per_sample: bitsPerSample },
    });
  }

  if (channels < 1 || channels > 2) {
    throw new VoiceCompanionError({
      code: "reference_audio_invalid_wav",
      message: `Unsupported channel count (${channels}); expected mono or stereo WAV.`,
      details: { channels },
    });
  }

  if (sampleRateHz < MIN_SAMPLE_RATE_HZ || sampleRateHz > MAX_SAMPLE_RATE_HZ) {
    throw new VoiceCompanionError({
      code: "reference_audio_invalid_wav",
      message: `Sample rate ${sampleRateHz} Hz is outside the supported range (${MIN_SAMPLE_RATE_HZ}-${MAX_SAMPLE_RATE_HZ} Hz).`,
      details: { sample_rate_hz: sampleRateHz },
    });
  }

  const bytesPerSample = bitsPerSample / 8;
  const frameSizeBytes = bytesPerSample * channels;
  if (dataLength < frameSizeBytes || dataLength % frameSizeBytes !== 0) {
    throw new VoiceCompanionError({
      code: "reference_audio_invalid_wav",
      message:
        "WAV data chunk length is empty or misaligned with sample frames.",
    });
  }

  const totalFrames = dataLength / frameSizeBytes;
  const monoSamples = new Float32Array(totalFrames);

  for (let frame = 0; frame < totalFrames; frame += 1) {
    let sum = 0;
    const frameOffset = dataStart + frame * frameSizeBytes;
    for (let channel = 0; channel < channels; channel += 1) {
      const sampleOffset = frameOffset + channel * bytesPerSample;
      let normalized: number;
      if (audioFormat === 1 && bitsPerSample === 16) {
        normalized = wavBuffer.readInt16LE(sampleOffset) / 32_768;
      } else if (audioFormat === 1 && bitsPerSample === 24) {
        const low = wavBuffer[sampleOffset] ?? 0;
        const mid = wavBuffer[sampleOffset + 1] ?? 0;
        const high = wavBuffer[sampleOffset + 2] ?? 0;
        let signed = low | (mid << 8) | (high << 16);
        if (signed & 0x800000) signed -= 0x1000000;
        normalized = signed / 8_388_608;
      } else {
        normalized = wavBuffer.readFloatLE(sampleOffset);
        if (!Number.isFinite(normalized)) {
          throw new VoiceCompanionError({
            code: "reference_audio_invalid_wav",
            message: "WAV float PCM contains non-finite sample values.",
          });
        }
      }
      sum += normalized;
    }
    monoSamples[frame] = sum / channels;
  }

  return {
    sampleRateHz,
    channels,
    bitsPerSample,
    audioFormat,
    monoSamples,
    durationSec: totalFrames / sampleRateHz,
  };
}

function toDbfs(linear: number): number {
  if (linear <= 1e-9) return -96;
  return Number((20 * Math.log10(linear)).toFixed(2));
}

function percentile(sortedValues: readonly number[], ratio: number): number {
  if (sortedValues.length === 0) return 0;
  const clamped = Math.min(1, Math.max(0, ratio));
  const index = Math.min(
    sortedValues.length - 1,
    Math.floor(clamped * (sortedValues.length - 1)),
  );
  return sortedValues[index] ?? 0;
}

/**
 * Validates reference clip WAV integrity, duration (5-30s, ideal 10s), loudness,
 * clipping ratio, and estimated SNR, returning a 0-100 quality assessment.
 */
export function analyzeReferenceVoiceClip(
  wavBuffer: Buffer,
): VoiceClipQualityMetrics {
  const parsed = parseWavPcm(wavBuffer);
  const { monoSamples, sampleRateHz, channels, bitsPerSample, durationSec } =
    parsed;

  if (
    durationSec < MIN_REFERENCE_DURATION_SEC ||
    durationSec > MAX_REFERENCE_DURATION_SEC
  ) {
    throw new VoiceCompanionError({
      code: "reference_audio_duration_out_of_range",
      message: `Reference voice clip must be between ${MIN_REFERENCE_DURATION_SEC}s and ${MAX_REFERENCE_DURATION_SEC}s (received ${durationSec.toFixed(1)}s).`,
      details: {
        duration_sec: Number(durationSec.toFixed(2)),
        min_duration_sec: MIN_REFERENCE_DURATION_SEC,
        max_duration_sec: MAX_REFERENCE_DURATION_SEC,
      },
    });
  }

  let sumSquares = 0;
  let peak = 0;
  let clippedSamples = 0;
  let diffSumSquares = 0;
  let previous = 0;

  for (let i = 0; i < monoSamples.length; i += 1) {
    const sample = monoSamples[i] ?? 0;
    const abs = Math.abs(sample);
    sumSquares += sample * sample;
    if (abs > peak) peak = abs;
    if (abs >= 0.995) clippedSamples += 1;
    if (i > 0) {
      const diff = sample - previous;
      diffSumSquares += diff * diff;
    }
    previous = sample;
  }

  const overallRms = Math.sqrt(sumSquares / monoSamples.length);
  const rmsDbfs = toDbfs(overallRms);
  const peakDbfs = toDbfs(peak);
  const clippingRatio = clippedSamples / monoSamples.length;

  if (rmsDbfs < MIN_RMS_DBFS) {
    throw new VoiceCompanionError({
      code: "reference_audio_too_quiet",
      message: `Reference voice clip is too quiet (${rmsDbfs} dBFS); speak clearly near the microphone.`,
      details: { rms_dbfs: rmsDbfs, min_rms_dbfs: MIN_RMS_DBFS },
    });
  }

  if (clippingRatio > MAX_CLIPPING_RATIO) {
    throw new VoiceCompanionError({
      code: "reference_audio_clipped",
      message: `Reference voice clip has excessive clipping (${(clippingRatio * 100).toFixed(1)}% clipped samples).`,
      details: {
        clipping_ratio: Number(clippingRatio.toFixed(4)),
        max_clipping_ratio: MAX_CLIPPING_RATIO,
      },
    });
  }

  const frameSize = Math.max(1, Math.round(sampleRateHz * FRAME_DURATION_SEC));
  const frameRmsValues: number[] = [];
  for (
    let start = 0;
    start + frameSize <= monoSamples.length;
    start += frameSize
  ) {
    let frameSquares = 0;
    for (let i = start; i < start + frameSize; i += 1) {
      const s = monoSamples[i] ?? 0;
      frameSquares += s * s;
    }
    frameRmsValues.push(Math.sqrt(frameSquares / frameSize));
  }
  frameRmsValues.sort((a, b) => a - b);

  const floorRms = percentile(frameRmsValues, 0.1);
  const activeRms = percentile(frameRmsValues, 0.85);
  const diffRms = Math.sqrt(
    diffSumSquares / Math.max(1, monoSamples.length - 1),
  );
  // White/hiss noise has a high first-difference energy relative to RMS (~1.41).
  const roughnessRatio = overallRms > 1e-9 ? diffRms / overallRms : 0;

  const warnings: VoiceQualityWarning[] = [];
  let snrDb: number;

  if (floorRms < 1e-5) {
    snrDb = 45;
  } else {
    const dynamicRangeDb = 20 * Math.log10(Math.max(1, activeRms / floorRms));
    if (dynamicRangeDb >= MIN_SNR_DB) {
      snrDb = Math.min(45, Number(dynamicRangeDb.toFixed(1)));
    } else if (roughnessRatio > 1.0) {
      snrDb = Number(Math.min(dynamicRangeDb, 4).toFixed(1));
    } else {
      // Continuous clean speech or tonal calibration clip without silent gaps.
      snrDb = 22;
      warnings.push("no_pause_detected");
    }
  }

  if (snrDb < MIN_SNR_DB) {
    throw new VoiceCompanionError({
      code: "reference_audio_low_snr",
      message: `Reference voice clip has too much background noise (estimated SNR ${snrDb} dB).`,
      details: { snr_db: snrDb, min_snr_db: MIN_SNR_DB },
    });
  }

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
    const distanceFromIdeal = Math.abs(
      durationSec - IDEAL_REFERENCE_DURATION_SEC,
    );
    score -= Math.min(6, Math.round(distanceFromIdeal * 0.5));
  }
  if (clippingRatio > 0.005) {
    score -= Math.min(20, Math.round(clippingRatio * 400));
    warnings.push("mild_clipping");
  }
  if (snrDb < 16) {
    score -= Math.min(25, Math.round((16 - snrDb) * 2.5));
    warnings.push("moderate_background_noise");
  }
  if (rmsDbfs < -34) {
    score -= Math.min(12, Math.round((-34 - rmsDbfs) * 0.75));
  }

  return {
    sampleRateHz,
    channels,
    bitsPerSample,
    durationSec: Number(durationSec.toFixed(2)),
    rmsDbfs,
    peakDbfs,
    snrDb,
    clippingRatio: Number(clippingRatio.toFixed(5)),
    qualityScore: Math.max(0, Math.min(100, Math.round(score))),
    warnings,
  };
}

/**
 * Encodes normalized Float32 mono samples into a standard 16-bit PCM WAV buffer.
 * Useful for local synthesis fallback and deterministic test fixtures.
 */
export function encodeMonoWav16(
  samples: Float32Array,
  sampleRateHz: number,
): Buffer {
  const dataByteLength = samples.length * 2;
  const buffer = Buffer.allocUnsafe(44 + dataByteLength);
  buffer.write("RIFF", 0, 4, "ascii");
  buffer.writeUInt32LE(36 + dataByteLength, 4);
  buffer.write("WAVE", 8, 4, "ascii");
  buffer.write("fmt ", 12, 4, "ascii");
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRateHz, 24);
  buffer.writeUInt32LE(sampleRateHz * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36, 4, "ascii");
  buffer.writeUInt32LE(dataByteLength, 40);
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0));
    const int16 =
      clamped < 0 ? Math.round(clamped * 32_768) : Math.round(clamped * 32_767);
    buffer.writeInt16LE(int16, 44 + i * 2);
  }
  return buffer;
}

/**
 * Loopback-only HTTP client adapter for local voice-cloning TTS sidecars
 * (e.g. `localmodels tts` or OpenAI-compatible loopback speech synthesis).
 */
export class HttpLoopbackVoiceCloneAdapter implements LocalVoiceCloneTtsAdapter {
  readonly endpointUrl: string;
  readonly #baseUrl: URL;
  readonly #modelId: string;
  readonly #fetchImpl: typeof fetch;
  readonly #timeoutMs: number;
  readonly #logger: JsonLogger;

  constructor(options: HttpLoopbackVoiceCloneAdapterOptions) {
    this.#baseUrl = assertLoopbackEndpoint(options.endpointUrl, {
      label: "local TTS endpoint",
    });
    this.endpointUrl = this.#baseUrl.toString().replace(/\/$/u, "");
    this.#modelId = options.modelId ?? "local-voice-clone";
    this.#fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.#timeoutMs = options.timeoutMs ?? 45_000;
    this.#logger =
      options.logger ?? createVoiceCompanionLogger("voice-clone-tts");
  }

  async registerReference(input: {
    readonly profileId: string;
    readonly referenceAudioPath: string;
    readonly sampleRateHz: number;
    readonly referenceTranscript?: string;
    readonly signal?: AbortSignal;
  }): Promise<{ readonly providerVoiceId: string }> {
    assertLoopbackEndpoint(this.endpointUrl, { label: "local TTS endpoint" });
    const url = `${this.endpointUrl}/v1/voices/clone`;
    const response = await this.#fetchWithTimeout(
      url,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          profile_id: input.profileId,
          reference_audio_path: input.referenceAudioPath,
          sample_rate_hz: input.sampleRateHz,
          reference_transcript: input.referenceTranscript,
        }),
      },
      input.signal,
    );
    if (!response.ok) {
      throw new VoiceCompanionError({
        code: "local_tts_failed",
        message: `Local TTS voice registration failed with HTTP ${response.status}.`,
        details: { status: response.status },
      });
    }
    const payload: unknown = await response.json();
    const parsed = z.object({ voice_id: z.string().min(1) }).safeParse(payload);
    if (!parsed.success) {
      return { providerVoiceId: input.profileId };
    }
    return { providerVoiceId: parsed.data.voice_id };
  }

  async synthesize(
    input: LocalTtsSynthesizeInput,
  ): Promise<LocalTtsSynthesizeResult> {
    assertLoopbackEndpoint(this.endpointUrl, { label: "local TTS endpoint" });
    const url = `${this.endpointUrl}/v1/audio/speech`;
    this.#logger.log("info", "voice_companion.tts_synthesize_start", {
      has_reference: Boolean(input.referenceAudioPath),
      char_count: input.text.length,
      speed: input.speed ?? 1,
    });
    const response = await this.#fetchWithTimeout(
      url,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: this.#modelId,
          input: input.text,
          voice: input.voiceProfileId ?? "default",
          reference_audio_path: input.referenceAudioPath,
          speed: input.speed ?? 1,
          language: input.language,
          response_format: "wav",
        }),
      },
      input.signal,
    );
    if (!response.ok) {
      throw new VoiceCompanionError({
        code: "local_tts_failed",
        message: `Local TTS synthesis failed with HTTP ${response.status}.`,
        details: { status: response.status },
      });
    }
    const wavAudio = Buffer.from(await response.arrayBuffer());
    const parsed = parseWavPcm(wavAudio);
    return {
      wavAudio,
      sampleRateHz: parsed.sampleRateHz,
      durationMs: Math.round(parsed.durationSec * 1_000),
      contentType: "audio/wav",
    };
  }

  async deleteReference(
    profileId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    assertLoopbackEndpoint(this.endpointUrl, { label: "local TTS endpoint" });
    const url = `${this.endpointUrl}/v1/voices/${encodeURIComponent(profileId)}`;
    const response = await this.#fetchWithTimeout(
      url,
      { method: "DELETE" },
      signal,
    );
    if (!response.ok && response.status !== 404) {
      throw new VoiceCompanionError({
        code: "local_tts_failed",
        message: `Local TTS voice deletion failed with HTTP ${response.status}.`,
        details: { status: response.status },
      });
    }
  }

  async #fetchWithTimeout(
    url: string,
    init: RequestInit,
    callerSignal?: AbortSignal,
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
    const onCallerAbort = (): void => controller.abort();
    callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
    try {
      return await this.#fetchImpl(url, {
        ...init,
        redirect: "error",
        signal: controller.signal,
      });
    } catch (cause) {
      throw new VoiceCompanionError({
        code: "local_tts_failed",
        message: "Failed to reach loopback local TTS endpoint.",
        cause,
      });
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener("abort", onCallerAbort);
    }
  }
}

function resolveSpeechEndpointUrl(rawEndpoint: string): string {
  const validated = assertLoopbackEndpoint(rawEndpoint, {
    label: "local TTS endpoint",
  });
  const trimmedPath = validated.pathname.replace(/\/+$/u, "");
  if (trimmedPath.endsWith("/v1/audio/speech")) {
    return validated.toString();
  }
  const normalizedBase = validated.toString().replace(/\/+$/u, "");
  return `${normalizedBase}/v1/audio/speech`;
}

function parseSampleRateFromHeaders(
  headers: Headers,
  fallback: number,
): number {
  const raw = headers.get("x-audio-sample-rate")?.trim();
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (
    Number.isSafeInteger(parsed) &&
    parsed >= MIN_SAMPLE_RATE_HZ &&
    parsed <= MAX_SAMPLE_RATE_HZ
  ) {
    return parsed;
  }
  return fallback;
}

function wrapRawPcm16AsWav(
  pcmBuffer: Buffer,
  sampleRateHz: number,
): LocalTtsSynthesizeResult {
  const sampleCount = Math.floor(pcmBuffer.byteLength / 2);
  if (sampleCount === 0) {
    throw new VoiceCompanionError({
      code: "local_tts_failed",
      message: "Local TTS returned empty PCM audio.",
    });
  }
  const samples = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i += 1) {
    samples[i] = pcmBuffer.readInt16LE(i * 2) / 32_768;
  }
  const wavAudio = encodeMonoWav16(samples, sampleRateHz);
  return {
    wavAudio,
    sampleRateHz,
    durationMs: Math.max(1, Math.round((sampleCount / sampleRateHz) * 1_000)),
    contentType: "audio/wav",
  };
}

/**
 * Loopback-only OpenAI-compatible local TTS adapter (default `kokoro-v1.1-zh`
 * on `http://127.0.0.1:18772/v1/audio/speech`). Does not require voice-cloning
 * registration routes, validates RIFF/WAVE headers, wraps raw PCM16 if needed,
 * and throws typed `VoiceCompanionError("local_tts_failed")` when unreachable.
 */
export class HttpLoopbackTtsAdapter implements LocalVoiceCloneTtsAdapter {
  readonly endpointUrl: string;
  readonly #speechUrl: string;
  readonly #modelId: string;
  readonly #defaultVoice: string;
  readonly #defaultSampleRateHz: number;
  readonly #fetchImpl: typeof fetch;
  readonly #timeoutMs: number;
  readonly #logger: JsonLogger;

  constructor(options: HttpLoopbackTtsAdapterOptions = {}) {
    const rawEndpoint = options.endpointUrl ?? DEFAULT_LOCAL_TTS_ENDPOINT_URL;
    const validated = assertLoopbackEndpoint(rawEndpoint, {
      label: "local TTS endpoint",
    });
    this.endpointUrl = validated.toString().replace(/\/+$/u, "");
    this.#speechUrl = resolveSpeechEndpointUrl(this.endpointUrl);
    this.#modelId = options.modelId ?? DEFAULT_LOCAL_TTS_MODEL;
    this.#defaultVoice = options.defaultVoice ?? "default";
    this.#defaultSampleRateHz =
      options.defaultSampleRateHz ?? DEFAULT_LOCAL_TTS_SAMPLE_RATE_HZ;
    this.#fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.#timeoutMs = options.timeoutMs ?? 30_000;
    this.#logger =
      options.logger ?? createVoiceCompanionLogger("local-loopback-tts");
  }

  async synthesize(
    input: LocalTtsSynthesizeInput,
  ): Promise<LocalTtsSynthesizeResult> {
    assertLoopbackEndpoint(this.#speechUrl, { label: "local TTS endpoint" });
    const text = input.text.trim();
    if (!text) {
      throw new VoiceCompanionError({
        code: "invalid_input",
        message: "Local TTS synthesis requires non-empty input text.",
      });
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
    timer.unref?.();
    const onCallerAbort = (): void => controller.abort();
    input.signal?.addEventListener("abort", onCallerAbort, { once: true });

    let response: Response;
    try {
      response = await this.#fetchImpl(this.#speechUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        redirect: "error",
        body: JSON.stringify({
          model: this.#modelId,
          input: text,
          voice: input.voiceProfileId ?? this.#defaultVoice,
          response_format: "wav",
          speed: input.speed ?? 1,
          ...(input.referenceAudioPath
            ? { reference_audio_path: input.referenceAudioPath }
            : {}),
          ...(input.language ? { language: input.language } : {}),
        }),
        signal: controller.signal,
      });
    } catch (cause) {
      this.#logger.log("warn", "voice_companion.local_tts_unreachable", {
        endpoint: this.#speechUrl,
      });
      throw new VoiceCompanionError({
        code: "local_tts_failed",
        message: "Failed to reach loopback local TTS endpoint.",
        cause,
      });
    } finally {
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onCallerAbort);
    }

    if (!response.ok) {
      this.#logger.log("warn", "voice_companion.local_tts_http_error", {
        status: response.status,
      });
      throw new VoiceCompanionError({
        code: "local_tts_failed",
        message: `Local TTS synthesis failed with HTTP ${response.status}.`,
        details: { status: response.status },
      });
    }

    const rawAudio = Buffer.from(await response.arrayBuffer());
    if (rawAudio.byteLength === 0) {
      throw new VoiceCompanionError({
        code: "local_tts_failed",
        message: "Local TTS synthesis returned empty audio.",
      });
    }

    const isRiffWave =
      rawAudio.byteLength >= 44 &&
      rawAudio.toString("ascii", 0, 4) === "RIFF" &&
      rawAudio.toString("ascii", 8, 12) === "WAVE";

    if (isRiffWave) {
      try {
        const parsed = parseWavPcm(rawAudio);
        return {
          wavAudio: rawAudio,
          sampleRateHz: parsed.sampleRateHz,
          durationMs: Math.max(1, Math.round(parsed.durationSec * 1_000)),
          contentType: "audio/wav",
        };
      } catch (cause) {
        throw new VoiceCompanionError({
          code: "local_tts_failed",
          message: "Local TTS returned a malformed WAV payload.",
          cause,
        });
      }
    }

    const contentType = (
      response.headers.get("content-type") ?? ""
    ).toLowerCase();
    const isTextOrJson =
      contentType.includes("application/json") ||
      contentType.startsWith("text/");
    if (
      !isTextOrJson &&
      rawAudio.byteLength >= 2 &&
      rawAudio.byteLength % 2 === 0
    ) {
      const sampleRateHz = parseSampleRateFromHeaders(
        response.headers,
        this.#defaultSampleRateHz,
      );
      return wrapRawPcm16AsWav(rawAudio, sampleRateHz);
    }

    throw new VoiceCompanionError({
      code: "local_tts_failed",
      message: "Local TTS returned unsupported non-WAV audio data.",
      details: { content_type: contentType || "unknown" },
    });
  }
}

/**
 * Local-only registry of cloned user voice reference clips and active role
 * assignments (`another_me`, `podcast_host`, `co_host`). All files live strictly
 * under `storageDir` with atomic manifest & WAV persistence.
 */
export class VoiceCloneRegistry {
  readonly #storageDir: string;
  readonly #ttsAdapter?: LocalVoiceCloneTtsAdapter;
  readonly #now: () => Date;
  readonly #logger: JsonLogger;
  #writeQueue: Promise<unknown> = Promise.resolve();

  constructor(options: VoiceCloneRegistryOptions) {
    if (!options.storageDir.trim()) {
      throw new VoiceCompanionError({
        code: "invalid_input",
        message: "VoiceCloneRegistry requires a non-empty storageDir.",
      });
    }
    if (options.ttsAdapter) {
      assertLoopbackEndpoint(options.ttsAdapter.endpointUrl, {
        label: "local TTS cloning adapter",
      });
    }
    this.#storageDir = path.resolve(options.storageDir);
    this.#ttsAdapter = options.ttsAdapter;
    this.#now = options.now ?? (() => new Date());
    this.#logger = options.logger ?? createVoiceCompanionLogger("voice-clone");
  }

  get storageDir(): string {
    return this.#storageDir;
  }

  async getSnapshot(): Promise<VoiceRegistrySnapshot> {
    const index = await this.#loadIndex();
    return {
      profiles: [...index.profiles],
      assignments: { ...index.assignments },
    };
  }

  async listProfiles(): Promise<VoiceProfile[]> {
    const index = await this.#loadIndex();
    return [...index.profiles];
  }

  async getProfile(profileId: string): Promise<VoiceProfile | null> {
    const safeId = assertSafeProfileId(profileId);
    const index = await this.#loadIndex();
    return index.profiles.find((item) => item.id === safeId) ?? null;
  }

  async getRoleAssignments(): Promise<VoiceRoleAssignments> {
    const index = await this.#loadIndex();
    return { ...index.assignments };
  }

  async getAssignedProfile(
    role: VoiceProfileRole,
  ): Promise<VoiceProfile | null> {
    const index = await this.#loadIndex();
    const assignedId = index.assignments[role];
    if (!assignedId) return null;
    return index.profiles.find((item) => item.id === assignedId) ?? null;
  }

  async registerProfile(
    input: RegisterVoiceProfileInput,
  ): Promise<VoiceProfile> {
    const trimmedName = input.name.trim();
    if (!trimmedName || trimmedName.length > 80) {
      throw new VoiceCompanionError({
        code: "invalid_input",
        message: "Voice profile name must be between 1 and 80 characters.",
      });
    }
    if (!VOICE_PROFILE_ROLES.includes(input.role)) {
      throw new VoiceCompanionError({
        code: "invalid_input",
        message: `Unsupported voice profile role "${String(input.role)}".`,
      });
    }

    const metrics = analyzeReferenceVoiceClip(input.wavAudio);
    const profileId = assertSafeProfileId(
      input.id ?? `vp_${randomUUID().replaceAll("-", "").slice(0, 16)}`,
    );

    return this.#serialized(async () => {
      await mkdir(this.#storageDir, { recursive: true, mode: 0o700 });
      const index = await this.#loadIndex();
      if (index.profiles.some((existing) => existing.id === profileId)) {
        throw new VoiceCompanionError({
          code: "conflict",
          message: `Voice profile "${profileId}" already exists.`,
          details: { profile_id: profileId },
        });
      }

      const clipPath = await resolveConfinedPath(
        this.#storageDir,
        CLIPS_DIR_NAME,
        `${profileId}.wav`,
      );
      await atomicWriteFile(clipPath, input.wavAudio);

      let providerVoiceId: string | undefined;
      if (this.#ttsAdapter?.registerReference) {
        try {
          const registered = await this.#ttsAdapter.registerReference({
            profileId,
            referenceAudioPath: clipPath,
            sampleRateHz: metrics.sampleRateHz,
            referenceTranscript: input.referenceTranscript,
            signal: input.signal,
          });
          providerVoiceId = registered.providerVoiceId;
        } catch (error) {
          await unlink(clipPath).catch(() => {});
          throw error;
        }
      }

      const profile: VoiceProfile = {
        id: profileId,
        name: trimmedName,
        role: input.role,
        referenceAudioPath: clipPath,
        sampleRateHz: metrics.sampleRateHz,
        durationSec: metrics.durationSec,
        qualityScore: metrics.qualityScore,
        createdAt: this.#now().toISOString(),
        qualityMetrics: metrics,
        ...(providerVoiceId !== undefined ? { providerVoiceId } : {}),
      };

      const shouldActivate =
        input.activateForRole ?? index.assignments[input.role] === null;
      const nextAssignments: VoiceRoleAssignments = shouldActivate
        ? { ...index.assignments, [input.role]: profile.id }
        : index.assignments;

      await this.#saveIndex({
        profiles: [...index.profiles, profile],
        assignments: nextAssignments,
      });

      this.#logger.log("info", "voice_companion.profile_registered", {
        profile_id: profile.id,
        role: profile.role,
        sample_rate_hz: profile.sampleRateHz,
        duration_sec: profile.durationSec,
        quality_score: profile.qualityScore,
        activated: shouldActivate,
      });

      return profile;
    });
  }

  async assignRole(
    role: VoiceProfileRole,
    profileId: string | null,
  ): Promise<VoiceRoleAssignments> {
    if (!VOICE_PROFILE_ROLES.includes(role)) {
      throw new VoiceCompanionError({
        code: "invalid_input",
        message: `Unsupported voice profile role "${String(role)}".`,
      });
    }
    const safeId = profileId === null ? null : assertSafeProfileId(profileId);

    return this.#serialized(async () => {
      const index = await this.#loadIndex();
      if (
        safeId !== null &&
        !index.profiles.some((existing) => existing.id === safeId)
      ) {
        throw new VoiceCompanionError({
          code: "not_found",
          message: `Voice profile "${safeId}" was not found.`,
          details: { profile_id: safeId },
        });
      }
      const nextAssignments: VoiceRoleAssignments = {
        ...index.assignments,
        [role]: safeId,
      };
      await this.#saveIndex({
        profiles: index.profiles,
        assignments: nextAssignments,
      });
      this.#logger.log("info", "voice_companion.role_assigned", {
        role,
        profile_id: safeId,
      });
      return nextAssignments;
    });
  }

  async deleteProfile(
    profileId: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const safeId = assertSafeProfileId(profileId);
    return this.#serialized(async () => {
      const index = await this.#loadIndex();
      const target = index.profiles.find((existing) => existing.id === safeId);
      if (!target) return false;

      if (this.#ttsAdapter?.deleteReference) {
        await this.#ttsAdapter.deleteReference(safeId, signal);
      }

      const clipPath = await resolveConfinedPath(
        this.#storageDir,
        CLIPS_DIR_NAME,
        `${safeId}.wav`,
      );
      await unlink(clipPath).catch((error: unknown) => {
        if (!isNodeError(error, "ENOENT")) throw error;
      });

      const nextProfiles = index.profiles.filter(
        (existing) => existing.id !== safeId,
      );
      const nextAssignments: VoiceRoleAssignments = {
        another_me:
          index.assignments.another_me === safeId
            ? null
            : index.assignments.another_me,
        podcast_host:
          index.assignments.podcast_host === safeId
            ? null
            : index.assignments.podcast_host,
        co_host:
          index.assignments.co_host === safeId
            ? null
            : index.assignments.co_host,
      };

      await this.#saveIndex({
        profiles: nextProfiles,
        assignments: nextAssignments,
      });

      this.#logger.log("info", "voice_companion.profile_deleted", {
        profile_id: safeId,
      });
      return true;
    });
  }

  async readReferenceAudio(profileId: string): Promise<Buffer> {
    const safeId = assertSafeProfileId(profileId);
    const clipPath = await resolveConfinedPath(
      this.#storageDir,
      CLIPS_DIR_NAME,
      `${safeId}.wav`,
    );
    try {
      return await readFile(clipPath);
    } catch (error) {
      if (isNodeError(error, "ENOENT")) {
        throw new VoiceCompanionError({
          code: "not_found",
          message: `Reference audio for profile "${safeId}" was not found.`,
          details: { profile_id: safeId },
        });
      }
      throw error;
    }
  }

  async #loadIndex(): Promise<VoiceRegistrySnapshot> {
    const indexPath = await resolveConfinedPath(
      this.#storageDir,
      PROFILES_INDEX_FILE,
    );
    let raw: string;
    try {
      raw = await readFile(indexPath, "utf8");
    } catch (error) {
      if (isNodeError(error, "ENOENT")) {
        return {
          profiles: [],
          assignments: {
            another_me: null,
            podcast_host: null,
            co_host: null,
          },
        };
      }
      throw error;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch (cause) {
      throw new VoiceCompanionError({
        code: "invalid_input",
        message: "Stored voice profile registry index is corrupted JSON.",
        cause,
      });
    }

    const result = storedIndexSchema.safeParse(parsedJson);
    if (!result.success) {
      throw new VoiceCompanionError({
        code: "invalid_input",
        message:
          "Stored voice profile registry index failed schema validation.",
      });
    }

    return {
      profiles: result.data.profiles,
      assignments: result.data.assignments,
    };
  }

  async #saveIndex(snapshot: VoiceRegistrySnapshot): Promise<void> {
    await mkdir(this.#storageDir, { recursive: true, mode: 0o700 });
    const indexPath = await resolveConfinedPath(
      this.#storageDir,
      PROFILES_INDEX_FILE,
    );
    const serialized = JSON.stringify(
      {
        version: 1,
        profiles: snapshot.profiles,
        assignments: snapshot.assignments,
      },
      null,
      2,
    );
    await atomicWriteFile(indexPath, `${serialized}\n`);
  }

  #serialized<T>(task: () => Promise<T>): Promise<T> {
    const next = this.#writeQueue.then(task, task);
    this.#writeQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}
