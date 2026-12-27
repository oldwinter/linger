import {
  MAX_LIVE_OCR_FILE_BYTES,
  runLocalComputerOcr,
} from "@/features/local-models/multi-angle/ocr-queries";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import {
  TeamHubError,
  TeamHubTransportError,
} from "@/features/teamhub/teamhub-error";
import { createVoiceCompanionClient } from "@/features/voice-companion/api";
import {
  bytesToBase64,
  encodeMonoPcm16Wav,
} from "@/features/voice-companion/wav-utils";

import {
  clampBoxRect,
  computeScaledDimensions,
  isRectFullyCoveredByRedactions,
  isSafeMediaSeconds,
  type NormalizedBoxRect,
} from "./media-annotation-model";
import { computePixelRedactionRect } from "./media-annotation-redaction";
import { isCanvasSecurityError } from "./media-annotation-video-capture";

const MAX_OCR_CROP_EDGE_PX = 2048;
const OCR_REDACTION_FILL = "#0f172a";
export const MAX_VIDEO_ASR_FETCH_BYTES = 100 * 1024 * 1024; // 100 MiB renderer safety cap
const TARGET_ASR_SAMPLE_RATE_HZ = 16_000;
const MAX_ASR_WINDOW_SEC = 8;
const MAX_ASR_WINDOWS = 60;
export const MAX_ASR_DURATION_SECONDS = MAX_ASR_WINDOW_SEC * MAX_ASR_WINDOWS; // 480s (8 min)
const MAX_DECODED_PCM_SAMPLES = MAX_ASR_DURATION_SECONDS * 96_000;
const SILENCE_RMS_THRESHOLD = 0.0015;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asTrimmedString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function asSafeMediaSeconds(value: unknown): number | undefined {
  return isSafeMediaSeconds(value) ? value : undefined;
}

function roundFiniteSeconds(value: number, fallback: number): number {
  if (!isSafeMediaSeconds(value)) return fallback;
  const rounded = Number(value.toFixed(2));
  return isSafeMediaSeconds(rounded) ? rounded : fallback;
}

function clampFiniteSeconds(
  value: number,
  minSec: number,
  maxSec: number,
  fallback: number,
): number {
  const safeFallback = Number.isFinite(fallback)
    ? Math.min(maxSec, Math.max(minSec, fallback))
    : minSec;
  if (!Number.isFinite(value)) {
    return safeFallback === 0 ? 0 : safeFallback;
  }
  const preClamped = Math.min(maxSec, Math.max(minSec, value));
  const rounded = roundFiniteSeconds(preClamped, safeFallback);
  const clamped = Math.min(maxSec, Math.max(minSec, rounded));
  return clamped === 0 ? 0 : clamped;
}

function parseValidRedactionRect(value: unknown): NormalizedBoxRect | null {
  if (!isPlainObject(value)) return null;
  const x = asFiniteNumber(value.x);
  const y = asFiniteNumber(value.y);
  const width = asFiniteNumber(value.width);
  const height = asFiniteNumber(value.height);
  if (
    x === undefined ||
    y === undefined ||
    width === undefined ||
    height === undefined ||
    width <= 0 ||
    height <= 0
  ) {
    return null;
  }
  return { height, width, x, y };
}

function sanitizeRedactionRects(redactions: unknown): NormalizedBoxRect[] {
  if (Array.isArray(redactions)) {
    const valid: NormalizedBoxRect[] = [];
    for (const entry of redactions) {
      const parsed = parseValidRedactionRect(entry);
      if (parsed) valid.push(parsed);
    }
    return valid;
  }
  const single = parseValidRedactionRect(redactions);
  return single ? [single] : [];
}

function transcriptSegmentKey(
  startSec: number,
  endSec: number,
  text: string,
): string {
  return `${startSec}\u0000${endSec}\u0000${text}`;
}

export interface StudioLocalOcrSuccess {
  readonly ok: true;
  readonly latencyMs: number;
  readonly lineCount: number;
  readonly provider: string;
  readonly text: string;
}

export type StudioLocalOcrErrorReason =
  | "aborted"
  | "computer_offline"
  | "cors_restricted"
  | "crop_failed"
  | "model_unavailable"
  | "redacted"
  | "update_required"
  | "request_failed";

export interface StudioLocalOcrFailure {
  readonly ok: false;
  readonly detail?: string;
  readonly reason: StudioLocalOcrErrorReason;
}

export type StudioLocalOcrResult =
  | StudioLocalOcrSuccess
  | StudioLocalOcrFailure;

export interface StudioLocalOcrInput {
  readonly client: TeamHubClient | null;
  readonly computerId?: string;
  readonly naturalHeight: number;
  readonly naturalWidth: number;
  readonly rect: NormalizedBoxRect;
  readonly redactions?: readonly NormalizedBoxRect[];
  readonly signal?: AbortSignal;
  readonly source: CanvasImageSource;
  readonly tenantId: string | null;
}

export interface VideoTranscriptSegment {
  readonly id: string;
  readonly startSec: number;
  readonly endSec: number;
  readonly text: string;
}

export type StudioLocalAsrErrorReason =
  | "aborted"
  | "asr_unavailable"
  | "audio_too_long"
  | "audio_unsupported"
  | "cors_restricted"
  | "no_speech";

export type StudioLocalAsrResult =
  | {
      readonly ok: true;
      readonly segments: readonly VideoTranscriptSegment[];
    }
  | {
      readonly ok: false;
      readonly detail?: string;
      readonly reason: StudioLocalAsrErrorReason;
    };

export interface StudioLocalAsrClipResponse {
  readonly duration_ms?: number;
  readonly language?: string;
  readonly segments?: readonly {
    readonly end?: number;
    readonly start?: number;
    readonly text?: string;
  }[];
  readonly text?: string;
  readonly transcript?: string;
}

export interface TranscribeVideoLocallyInput {
  readonly audioContextFactory?: () => AudioContext;
  readonly durationSec?: number;
  readonly fetchImpl?: typeof fetch;
  readonly language?: string;
  readonly onProgress?: (completed: number, total: number) => void;
  readonly onSegment?: (segment: VideoTranscriptSegment) => void;
  readonly signal?: AbortSignal;
  readonly transcribeClip?: (input: {
    readonly audio_wav_base64: string;
    readonly language?: string;
    readonly mime_type: string;
  }) => Promise<StudioLocalAsrClipResponse>;
  readonly videoUrl: string;
}

export interface SpeechAudioWindow {
  readonly endSec: number;
  readonly pcm: Float32Array;
  readonly startSec: number;
}

/**
 * Resolves the active tenant ID from the current browser pathname (`/t/:id/...`)
 * without requiring a React Router context (safe in standalone studio tests).
 */
export function resolveTenantIdFromLocation(): string | null {
  if (typeof window === "undefined") return null;
  const match = /^\/t\/([^/?#]+)/u.exec(window.location.pathname ?? "");
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

export function resolveLocalModelsSettingsHref(
  tenantId: string | null | undefined,
): string | null {
  const trimmed = asTrimmedString(tenantId);
  if (!trimmed) return null;
  return `/t/${encodeURIComponent(trimmed)}/settings/models?tab=local`;
}

function extractBase64FromDataUrl(dataUrl: string): string {
  const commaIndex = dataUrl.indexOf(",");
  return commaIndex >= 0 ? dataUrl.slice(commaIndex + 1) : dataUrl;
}

function estimateBase64ByteLength(base64: string): number {
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((base64.length * 3) / 4) - padding);
}

/**
 * Crops the normalized rectangle from the loaded image/frame onto a local
 * offscreen `<canvas>`, burns opaque solid blackout over every intersecting
 * active-frame redaction mask before encoding, and encodes it as a PNG base64
 * payload bounded within the local OCR endpoint's 2.5 MiB live cap.
 */
export function cropNormalizedBoxToPngBase64(input: {
  readonly naturalHeight: number;
  readonly naturalWidth: number;
  readonly rect: NormalizedBoxRect;
  readonly redactions?: readonly NormalizedBoxRect[];
  readonly source: CanvasImageSource;
}):
  | {
      readonly ok: true;
      readonly base64: string;
      readonly height: number;
      readonly mimeType: "image/png";
      readonly width: number;
    }
  | {
      readonly ok: false;
      readonly reason: "cors_restricted" | "crop_failed" | "redacted";
    } {
  if (!isPlainObject(input.rect)) {
    return { ok: false, reason: "crop_failed" };
  }
  const rawW = asFiniteNumber(input.naturalWidth);
  const rawH = asFiniteNumber(input.naturalHeight);
  const safeW =
    rawW !== undefined && rawW > 0 ? Math.max(1, Math.round(rawW)) : 1;
  const safeH =
    rawH !== undefined && rawH > 0 ? Math.max(1, Math.round(rawH)) : 1;
  const clamped = clampBoxRect(input.rect);
  const redactions = sanitizeRedactionRects(input.redactions);

  if (
    redactions.length > 0 &&
    isRectFullyCoveredByRedactions(clamped, redactions)
  ) {
    return { ok: false, reason: "redacted" };
  }

  const sx = Math.max(0, Math.min(safeW - 1, Math.floor(clamped.x * safeW)));
  const sy = Math.max(0, Math.min(safeH - 1, Math.floor(clamped.y * safeH)));
  const sw = Math.max(
    1,
    Math.min(safeW - sx, Math.ceil(clamped.width * safeW)),
  );
  const sh = Math.max(
    1,
    Math.min(safeH - sy, Math.ceil(clamped.height * safeH)),
  );

  const maskIntersections: {
    readonly ix0: number;
    readonly ix1: number;
    readonly iy0: number;
    readonly iy1: number;
  }[] = [];
  for (const mask of redactions) {
    const maskPx = computePixelRedactionRect(mask, safeW, safeH);
    const ix0 = Math.max(sx, maskPx.x);
    const iy0 = Math.max(sy, maskPx.y);
    const ix1 = Math.min(sx + sw, maskPx.x + maskPx.width);
    const iy1 = Math.min(sy + sh, maskPx.y + maskPx.height);
    if (ix1 > ix0 && iy1 > iy0) {
      if (ix0 <= sx && iy0 <= sy && ix1 >= sx + sw && iy1 >= sy + sh) {
        return { ok: false, reason: "redacted" };
      }
      maskIntersections.push({ ix0, ix1, iy0, iy1 });
    }
  }

  const edgeLimits = [MAX_OCR_CROP_EDGE_PX, 1280, 768, 512] as const;

  for (const maxEdge of edgeLimits) {
    const { height, width } = computeScaledDimensions(sw, sh, maxEdge);
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return { ok: false, reason: "crop_failed" };

    try {
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(input.source, sx, sy, sw, sh, 0, 0, width, height);

      if (maskIntersections.length > 0) {
        ctx.save();
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = "source-over";
        ctx.fillStyle = OCR_REDACTION_FILL;
        for (const hit of maskIntersections) {
          const cx0 = Math.max(0, Math.floor(((hit.ix0 - sx) / sw) * width));
          const cy0 = Math.max(0, Math.floor(((hit.iy0 - sy) / sh) * height));
          const cx1 = Math.min(width, Math.ceil(((hit.ix1 - sx) / sw) * width));
          const cy1 = Math.min(
            height,
            Math.ceil(((hit.iy1 - sy) / sh) * height),
          );
          if (cx1 > cx0 && cy1 > cy0) {
            ctx.fillRect(cx0, cy0, cx1 - cx0, cy1 - cy0);
          }
        }
        ctx.restore();
      }

      const dataUrl = canvas.toDataURL("image/png");
      if (!dataUrl || dataUrl === "data:,") {
        return { ok: false, reason: "crop_failed" };
      }
      const base64 = extractBase64FromDataUrl(dataUrl);
      if (estimateBase64ByteLength(base64) <= MAX_LIVE_OCR_FILE_BYTES) {
        return {
          base64,
          height,
          mimeType: "image/png",
          ok: true,
          width,
        };
      }
    } catch (error) {
      if (isCanvasSecurityError(error)) {
        return { ok: false, reason: "cors_restricted" };
      }
      return { ok: false, reason: "crop_failed" };
    }
  }

  return { ok: false, reason: "crop_failed" };
}

function errorMessageText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return "";
}

function classifyLocalOcrError(error: unknown): StudioLocalOcrFailure {
  if (error instanceof DOMException && error.name === "AbortError") {
    return { ok: false, reason: "aborted" };
  }
  if (error instanceof Error && error.name === "AbortError") {
    return { ok: false, reason: "aborted" };
  }
  const message = errorMessageText(error);
  if (error instanceof TeamHubTransportError) {
    return { detail: message, ok: false, reason: "computer_offline" };
  }
  if (error instanceof TeamHubError) {
    switch (asTrimmedString(error.code).toUpperCase()) {
      case "LOCAL_OCR_UNSUPPORTED":
        return { detail: message, ok: false, reason: "update_required" };
      case "LOCAL_COMPUTER_OFFLINE":
        return { detail: message, ok: false, reason: "computer_offline" };
      case "ONNX_ENGINE_NOT_INSTALLED":
      case "OCR_MODEL_NOT_INSTALLED":
      case "LOCAL_MEDIA_NOT_INSTALLED":
      case "MODEL_FILES_MISSING":
      case "OCR_UNAVAILABLE":
      case "ENGINE_NOT_INSTALLED":
        return { detail: message, ok: false, reason: "model_unavailable" };
    }
  }
  return { detail: message, ok: false, reason: "request_failed" };
}

export function normalizeLocalOcrResponse(
  response: unknown,
): StudioLocalOcrResult {
  if (!isPlainObject(response)) {
    return { ok: false, reason: "request_failed" };
  }

  const linesArray = Array.isArray(response.lines) ? response.lines : null;
  const validLineTexts: string[] = [];
  if (linesArray) {
    for (const line of linesArray) {
      if (!isPlainObject(line)) continue;
      const lineText = asTrimmedString(line.text);
      if (lineText.length > 0) {
        validLineTexts.push(lineText);
      }
    }
  }

  const directText = asTrimmedString(response.text);
  const text = (directText || validLineTexts.join("\n")).trim();
  const rawLatencyMs = asFiniteNumber(response.latency_ms);
  const latencyMs =
    rawLatencyMs !== undefined ? Math.max(0, Math.round(rawLatencyMs)) : 0;
  const provider = asTrimmedString(response.provider) || "cpu";
  const lineCount = linesArray ? validLineTexts.length : text ? 1 : 0;

  return {
    latencyMs,
    lineCount,
    ok: true,
    provider,
    text,
  };
}

/**
 * Runs local-only PP-OCRv6 text recognition on a cropped box region via the
 * Sponsor's connected local Computer (`/v0/.../local-models/ocr`). Strictly
 * never falls back to any cloud model or external service.
 */
export async function runStudioLocalOcr(
  input: StudioLocalOcrInput,
): Promise<StudioLocalOcrResult> {
  if (input.signal?.aborted) {
    return { ok: false, reason: "aborted" };
  }
  if (!isPlainObject(input.rect)) {
    return { ok: false, reason: "crop_failed" };
  }
  const redactions = sanitizeRedactionRects(input.redactions);
  if (
    redactions.length > 0 &&
    isRectFullyCoveredByRedactions(input.rect, redactions)
  ) {
    return { ok: false, reason: "redacted" };
  }
  const tenantId = asTrimmedString(input.tenantId);
  if (!input.client || !tenantId) {
    return { ok: false, reason: "model_unavailable" };
  }

  const cropped = cropNormalizedBoxToPngBase64({
    naturalHeight: input.naturalHeight,
    naturalWidth: input.naturalWidth,
    rect: input.rect,
    redactions,
    source: input.source,
  });
  if (!cropped.ok) {
    return cropped;
  }

  try {
    let resolvedComputerId = asTrimmedString(input.computerId);
    if (!resolvedComputerId) {
      const computers: unknown = await input.client.listTenantLocalComputers(
        tenantId,
        { signal: input.signal },
      );
      if (input.signal?.aborted) {
        return { ok: false, reason: "aborted" };
      }
      const list =
        isPlainObject(computers) && Array.isArray(computers.items)
          ? computers.items
          : [];
      const online = list.find(
        (item): item is Record<string, unknown> =>
          isPlainObject(item) &&
          item.status === "online" &&
          asTrimmedString(item.computer_id).length > 0,
      );
      resolvedComputerId = online ? asTrimmedString(online.computer_id) : "";
      if (!resolvedComputerId) {
        return { ok: false, reason: "computer_offline" };
      }
    }

    const response: unknown = await runLocalComputerOcr(
      input.client,
      tenantId,
      resolvedComputerId,
      {
        image_base64: cropped.base64,
        mime_type: cropped.mimeType,
      },
      input.signal,
    );
    if (input.signal?.aborted) {
      return { ok: false, reason: "aborted" };
    }

    return normalizeLocalOcrResponse(response);
  } catch (error) {
    return classifyLocalOcrError(error);
  }
}

function mixAndResampleAudioBufferTo16k(buffer: AudioBuffer): Float32Array {
  const channels = buffer.numberOfChannels;
  const length = buffer.length;
  const sourceRateHz = buffer.sampleRate;
  if (
    !Number.isFinite(channels) ||
    channels <= 0 ||
    !Number.isFinite(length) ||
    length <= 0 ||
    !Number.isFinite(sourceRateHz) ||
    sourceRateHz <= 0
  ) {
    return new Float32Array(0);
  }
  if (channels === 1) {
    const mono = buffer.getChannelData(0);
    if (sourceRateHz === TARGET_ASR_SAMPLE_RATE_HZ) {
      // Copy into a standalone 16 kHz buffer so the decoded AudioBuffer can be released promptly.
      return new Float32Array(mono);
    }
    return resampleMonoPcmTo16k(mono, sourceRateHz);
  }

  const channelData: Float32Array[] = [];
  for (let ch = 0; ch < channels; ch += 1) {
    channelData.push(buffer.getChannelData(ch));
  }
  if (sourceRateHz === TARGET_ASR_SAMPLE_RATE_HZ) {
    const out = new Float32Array(length);
    for (let ch = 0; ch < channels; ch += 1) {
      const data = channelData[ch]!;
      for (let i = 0; i < length; i += 1) {
        out[i] = (out[i] ?? 0) + (data[i] ?? 0) / channels;
      }
    }
    return out;
  }

  const ratio = sourceRateHz / TARGET_ASR_SAMPLE_RATE_HZ;
  const outputLength = Math.max(1, Math.round(length / ratio));
  const out = new Float32Array(outputLength);
  for (let i = 0; i < outputLength; i += 1) {
    const pos = i * ratio;
    const left = Math.floor(pos);
    const right = Math.min(length - 1, left + 1);
    const frac = pos - left;
    const invFrac = 1 - frac;
    let mixed = 0;
    for (let ch = 0; ch < channels; ch += 1) {
      const data = channelData[ch]!;
      mixed += (data[left] ?? 0) * invFrac + (data[right] ?? 0) * frac;
    }
    out[i] = mixed / channels;
  }
  return out;
}

export function resampleMonoPcmTo16k(
  samples: Float32Array,
  sourceRateHz: number,
): Float32Array {
  if (
    !Number.isFinite(sourceRateHz) ||
    sourceRateHz <= 0 ||
    sourceRateHz === TARGET_ASR_SAMPLE_RATE_HZ ||
    samples.length === 0
  ) {
    return samples;
  }
  const ratio = sourceRateHz / TARGET_ASR_SAMPLE_RATE_HZ;
  const outputLength = Math.max(1, Math.round(samples.length / ratio));
  const out = new Float32Array(outputLength);
  for (let i = 0; i < outputLength; i += 1) {
    const pos = i * ratio;
    const left = Math.floor(pos);
    const right = Math.min(samples.length - 1, left + 1);
    const frac = pos - left;
    out[i] = (samples[left] ?? 0) * (1 - frac) + (samples[right] ?? 0) * frac;
  }
  return out;
}

function computeRms(
  samples: Float32Array,
  startIndex: number,
  endIndex: number,
): number {
  const count = endIndex - startIndex;
  if (count <= 0) return 0;
  let sumSq = 0;
  for (let i = startIndex; i < endIndex; i += 1) {
    const s = samples[i] ?? 0;
    if (Number.isFinite(s)) {
      sumSq += s * s;
    }
  }
  return Math.sqrt(sumSq / count);
}

/**
 * Partitions mono 16 kHz PCM into non-silent speech windows (<= 8s each) with
 * exact sample-derived timestamps, skipping silent gaps and aligning cuts near
 * low-energy pauses. Transcript-only responses can seek to the window start.
 * Finer seek targets require clip-relative segment timestamps in seconds.
 */
export function extractSpeechWindows(
  samples: Float32Array,
  sampleRateHz: number = TARGET_ASR_SAMPLE_RATE_HZ,
  options?: {
    readonly maxWindowSec?: number;
    readonly maxWindows?: number;
  },
): SpeechAudioWindow[] {
  if (
    samples.length === 0 ||
    !Number.isFinite(sampleRateHz) ||
    sampleRateHz <= 0
  ) {
    return [];
  }
  const rawMaxWindowSec = asFiniteNumber(options?.maxWindowSec);
  const maxWindowSec =
    rawMaxWindowSec !== undefined && rawMaxWindowSec > 0
      ? rawMaxWindowSec
      : MAX_ASR_WINDOW_SEC;
  const rawMaxWindows = asFiniteNumber(options?.maxWindows);
  const maxWindows =
    rawMaxWindows !== undefined && rawMaxWindows >= 1
      ? Math.floor(rawMaxWindows)
      : MAX_ASR_WINDOWS;
  const maxWindowSamples = Math.max(
    sampleRateHz,
    Math.round(maxWindowSec * sampleRateHz),
  );
  const frameStep = Math.max(1, Math.round(sampleRateHz * 0.25));

  const windows: SpeechAudioWindow[] = [];
  let cursor = 0;

  while (cursor < samples.length && windows.length < maxWindows) {
    // Advance past leading silence in 250ms steps.
    while (cursor < samples.length) {
      const probeEnd = Math.min(samples.length, cursor + frameStep);
      if (computeRms(samples, cursor, probeEnd) >= SILENCE_RMS_THRESHOLD) {
        break;
      }
      cursor = probeEnd;
    }
    if (cursor >= samples.length) break;

    const hardEnd = Math.min(samples.length, cursor + maxWindowSamples);
    let cutEnd = hardEnd;

    // Prefer splitting at a quiet 250ms pocket in the last third of the window.
    if (hardEnd < samples.length) {
      const searchStart = Math.min(
        hardEnd,
        cursor + Math.round(maxWindowSamples * 0.65),
      );
      let lowestRms = Number.POSITIVE_INFINITY;
      for (
        let pos = searchStart;
        pos + frameStep <= hardEnd;
        pos += frameStep
      ) {
        const rms = computeRms(samples, pos, pos + frameStep);
        if (rms < lowestRms) {
          lowestRms = rms;
          cutEnd = pos + frameStep;
        }
      }
    }

    // Trim trailing silence from the window so timestamps stay tight.
    let trimmedEnd = cutEnd;
    while (trimmedEnd - frameStep > cursor) {
      if (
        computeRms(samples, trimmedEnd - frameStep, trimmedEnd) >=
        SILENCE_RMS_THRESHOLD
      ) {
        break;
      }
      trimmedEnd -= frameStep;
    }

    if (computeRms(samples, cursor, trimmedEnd) >= SILENCE_RMS_THRESHOLD) {
      windows.push({
        endSec: trimmedEnd / sampleRateHz,
        pcm: samples.subarray(cursor, trimmedEnd),
        startSec: cursor / sampleRateHz,
      });
    }
    cursor = cutEnd;
  }

  return windows;
}

/**
 * Ensures local video ASR indexing only reads `blob:`, `data:`, or same-origin
 * media URLs so the "Local-only · 0 cloud upload" guarantee never triggers an
 * outbound HTTP fetch to an external domain.
 */
export function isLocalOrSameOriginVideoUrl(
  rawUrl: string,
  currentOrigin?: string,
): boolean {
  const trimmed = asTrimmedString(rawUrl);
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("blob:")) return true;
  if (lower.startsWith("data:")) {
    return (
      lower.startsWith("data:video/") ||
      lower.startsWith("data:audio/") ||
      lower.startsWith("data:application/octet-stream")
    );
  }
  const baseOrigin =
    currentOrigin ??
    (typeof window !== "undefined" &&
    window.location?.origin &&
    window.location.origin !== "null"
      ? window.location.origin
      : "http://127.0.0.1");
  try {
    const parsed = new URL(trimmed, baseOrigin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    return parsed.origin === new URL(baseOrigin).origin;
  } catch {
    return false;
  }
}

async function readResponseArrayBufferWithLimit(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<
  | { readonly ok: true; readonly buffer: ArrayBuffer }
  | { readonly ok: false; readonly reason: "aborted" | "too_large" }
> {
  if (signal?.aborted) {
    await response.body?.cancel?.().catch(() => {});
    return { ok: false, reason: "aborted" };
  }

  const rawLength = response.headers?.get?.("content-length");
  if (rawLength) {
    const declared = Number(rawLength.trim());
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel?.().catch(() => {});
      return { ok: false, reason: "too_large" };
    }
  }

  const reader = response.body?.getReader?.();
  if (!reader) {
    const buffer = await response.arrayBuffer();
    if (signal?.aborted) return { ok: false, reason: "aborted" };
    if (buffer.byteLength > maxBytes) {
      return { ok: false, reason: "too_large" };
    }
    return { buffer, ok: true };
  }

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => {});
        chunks.length = 0;
        return { ok: false, reason: "aborted" };
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        chunks.length = 0;
        return { ok: false, reason: "too_large" };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i]!;
    merged.set(chunk, offset);
    offset += chunk.byteLength;
    chunks[i] = new Uint8Array(0);
  }
  chunks.length = 0;
  return { buffer: merged.buffer, ok: true };
}

async function fetchBoundedVideoAudioBytes(input: {
  readonly fetchImpl: typeof fetch;
  readonly signal?: AbortSignal;
  readonly videoUrl: string;
}): Promise<
  | { readonly ok: true; readonly buffer: ArrayBuffer }
  | {
      readonly ok: false;
      readonly detail?: string;
      readonly reason: StudioLocalAsrErrorReason;
    }
> {
  try {
    const response = await input.fetchImpl(input.videoUrl, {
      credentials: "same-origin",
      signal: input.signal,
    });
    if (!response.ok) {
      return {
        detail: `Video audio fetch failed (${response.status})`,
        ok: false,
        reason: "audio_unsupported",
      };
    }
    const readOutcome = await readResponseArrayBufferWithLimit(
      response,
      MAX_VIDEO_ASR_FETCH_BYTES,
      input.signal,
    );
    if (!readOutcome.ok) {
      return readOutcome.reason === "aborted"
        ? { ok: false, reason: "aborted" }
        : {
            detail: "Video exceeds the 100 MiB local audio indexing limit.",
            ok: false,
            reason: "audio_unsupported",
          };
    }
    return { buffer: readOutcome.buffer, ok: true };
  } catch (error) {
    if (input.signal?.aborted) {
      return { ok: false, reason: "aborted" };
    }
    return {
      detail: errorMessageText(error),
      ok: false,
      reason: "cors_restricted",
    };
  }
}

async function extractBoundedSpeechWindows(input: {
  readonly audioContextFactory: () => AudioContext;
  readonly fetchImpl: typeof fetch;
  readonly signal?: AbortSignal;
  readonly videoUrl: string;
}): Promise<
  | {
      readonly decodedDurationSec: number;
      readonly ok: true;
      readonly windows: SpeechAudioWindow[];
    }
  | {
      readonly ok: false;
      readonly detail?: string;
      readonly reason: StudioLocalAsrErrorReason;
    }
> {
  const fetchOutcome = await fetchBoundedVideoAudioBytes(input);
  if (!fetchOutcome.ok) return fetchOutcome;
  if (input.signal?.aborted) return { ok: false, reason: "aborted" };

  let audioContext: AudioContext | undefined;
  try {
    audioContext = input.audioContextFactory();
    const decoded = await audioContext.decodeAudioData(fetchOutcome.buffer);
    if (input.signal?.aborted) return { ok: false, reason: "aborted" };

    const reportedDuration =
      Number.isFinite(decoded.duration) && decoded.duration > 0
        ? decoded.duration
        : 0;
    const computedDuration =
      Number.isFinite(decoded.sampleRate) &&
      decoded.sampleRate > 0 &&
      Number.isFinite(decoded.length) &&
      decoded.length > 0
        ? decoded.length / decoded.sampleRate
        : 0;
    const maxDecodedDurationSec = Math.max(reportedDuration, computedDuration);

    if (
      maxDecodedDurationSec > MAX_ASR_DURATION_SECONDS ||
      decoded.length > MAX_DECODED_PCM_SAMPLES
    ) {
      return {
        detail: `Decoded audio exceeds the ${MAX_ASR_DURATION_SECONDS}s local audio indexing limit.`,
        ok: false,
        reason: "audio_too_long",
      };
    }

    const pcm16k = mixAndResampleAudioBufferTo16k(decoded);
    const resampledDuration =
      pcm16k.length > 0 ? pcm16k.length / TARGET_ASR_SAMPLE_RATE_HZ : 0;
    const positiveDurations = [
      reportedDuration,
      computedDuration,
      resampledDuration,
    ].filter((duration) => duration > 0);
    const decodedDurationSec =
      positiveDurations.length > 0 ? Math.min(...positiveDurations) : 0;
    const windows = extractSpeechWindows(pcm16k, TARGET_ASR_SAMPLE_RATE_HZ);
    return { decodedDurationSec, ok: true, windows };
  } catch (error) {
    return {
      detail: errorMessageText(error),
      ok: false,
      reason: "audio_unsupported",
    };
  } finally {
    await audioContext?.close?.().catch(() => {});
  }
}

export function normalizeAsrWindowSegments(
  response: unknown,
  windowBounds: {
    readonly durationSec?: number;
    readonly endSec: number;
    readonly startSec: number;
  },
  nextId: () => string,
  seenKeys?: Set<string>,
): VideoTranscriptSegment[] {
  if (!isPlainObject(response)) {
    return [];
  }

  const rawWinStart = asSafeMediaSeconds(windowBounds.startSec);
  const rawWinEnd = asSafeMediaSeconds(windowBounds.endSec);
  const rawDuration = asSafeMediaSeconds(windowBounds.durationSec);

  const winStart =
    rawWinStart === undefined || rawWinStart === 0 ? 0 : rawWinStart;
  const winEnd =
    rawWinEnd === undefined ? winStart : rawWinEnd === 0 ? 0 : rawWinEnd;
  const exactMaxBound =
    rawDuration !== undefined
      ? Math.min(winEnd, rawDuration === 0 ? 0 : rawDuration)
      : winEnd;
  if (exactMaxBound < winStart) {
    return [];
  }

  const seen = seenKeys ?? new Set<string>();
  const normalized: VideoTranscriptSegment[] = [];
  let sawValidSegment = false;

  if (Array.isArray(response.segments)) {
    for (const sub of response.segments) {
      if (!isPlainObject(sub)) continue;
      const text = asTrimmedString(sub.text);
      if (!text) continue;
      sawValidSegment = true;

      const rawStart = asSafeMediaSeconds(sub.start);
      const offsetStart = rawStart ?? 0;
      const startSec = clampFiniteSeconds(
        winStart + offsetStart,
        winStart,
        exactMaxBound,
        winStart,
      );

      const rawEnd = asSafeMediaSeconds(sub.end);
      const endCandidate =
        rawEnd !== undefined && rawEnd >= offsetStart
          ? winStart + rawEnd
          : exactMaxBound;
      const endSec = clampFiniteSeconds(
        endCandidate,
        startSec,
        exactMaxBound,
        exactMaxBound,
      );

      const key = transcriptSegmentKey(startSec, endSec, text);
      if (seen.has(key)) continue;
      seen.add(key);

      normalized.push({
        endSec,
        id: nextId(),
        startSec,
        text,
      });
    }
  }

  if (!sawValidSegment) {
    const fallbackText =
      asTrimmedString(response.transcript) || asTrimmedString(response.text);
    if (fallbackText) {
      const startSec = clampFiniteSeconds(
        winStart,
        winStart,
        exactMaxBound,
        winStart,
      );
      const endSec = clampFiniteSeconds(
        exactMaxBound,
        startSec,
        exactMaxBound,
        exactMaxBound,
      );
      const key = transcriptSegmentKey(startSec, endSec, fallbackText);
      if (!seen.has(key)) {
        seen.add(key);
        normalized.push({
          endSec,
          id: nextId(),
          startSec,
          text: fallbackText,
        });
      }
    }
  }

  return normalized;
}

export function sanitizeVideoTranscriptSegment(
  segment: unknown,
): VideoTranscriptSegment | null {
  if (!isPlainObject(segment)) return null;
  const id = asTrimmedString(segment.id);
  const text = asTrimmedString(segment.text);
  if (!id || !text) return null;
  const rawStart = asSafeMediaSeconds(segment.startSec);
  const startSec = rawStart ?? 0;
  const rawEnd = asSafeMediaSeconds(segment.endSec);
  const endSec = rawEnd !== undefined && rawEnd >= startSec ? rawEnd : startSec;
  return { endSec, id, startSec, text };
}

export function sanitizeVideoTranscriptSegments(
  segments: unknown,
): VideoTranscriptSegment[] {
  if (!Array.isArray(segments)) return [];
  const result: VideoTranscriptSegment[] = [];
  for (const segment of segments) {
    const sanitized = sanitizeVideoTranscriptSegment(segment);
    if (sanitized) result.push(sanitized);
  }
  return result;
}

/**
 * Extracts and transcribes a video's audio track strictly through the local
 * loopback ASR service (`/v1/voice-companion/audio/transcribe`). Never routes
 * audio bytes to cloud services or fetches cross-origin external video URLs.
 */
export async function transcribeVideoUrlLocally(
  input: TranscribeVideoLocallyInput,
): Promise<StudioLocalAsrResult> {
  if (input.signal?.aborted) {
    return { ok: false, reason: "aborted" };
  }

  if (!isLocalOrSameOriginVideoUrl(input.videoUrl)) {
    return {
      detail: "Cross-origin remote video URLs are blocked for local ASR.",
      ok: false,
      reason: "cors_restricted",
    };
  }

  if (
    typeof input.durationSec === "number" &&
    Number.isFinite(input.durationSec) &&
    input.durationSec > MAX_ASR_DURATION_SECONDS
  ) {
    return {
      detail: `Video duration exceeds the ${MAX_ASR_DURATION_SECONDS}s local audio indexing limit.`,
      ok: false,
      reason: "audio_too_long",
    };
  }

  const AudioCtx =
    input.audioContextFactory ??
    (typeof AudioContext !== "undefined" ? () => new AudioContext() : null);
  if (!AudioCtx) {
    return { ok: false, reason: "audio_unsupported" };
  }

  const fetchImpl = input.fetchImpl ?? globalThis.fetch?.bind(globalThis);
  if (!fetchImpl) {
    return { ok: false, reason: "audio_unsupported" };
  }

  const extraction = await extractBoundedSpeechWindows({
    audioContextFactory: AudioCtx,
    fetchImpl,
    signal: input.signal,
    videoUrl: input.videoUrl,
  });
  if (!extraction.ok) {
    return extraction;
  }
  const inputDurationSec = asSafeMediaSeconds(input.durationSec);
  const decodedDurationSec =
    extraction.decodedDurationSec > 0
      ? asSafeMediaSeconds(extraction.decodedDurationSec)
      : undefined;
  const knownDurationSec =
    inputDurationSec !== undefined && decodedDurationSec !== undefined
      ? Math.min(inputDurationSec, decodedDurationSec)
      : (inputDurationSec ?? decodedDurationSec);

  const windows =
    knownDurationSec !== undefined
      ? extraction.windows.filter(
          (win) =>
            isSafeMediaSeconds(win.startSec) &&
            isSafeMediaSeconds(win.endSec) &&
            Math.min(win.endSec, knownDurationSec) >= win.startSec,
        )
      : extraction.windows;

  if (windows.length === 0) {
    return { ok: false, reason: "no_speech" };
  }

  const transcribeClip: (clipInput: {
    readonly audio_wav_base64: string;
    readonly language?: string;
    readonly mime_type: string;
  }) => Promise<StudioLocalAsrClipResponse> =
    input.transcribeClip ??
    ((clipInput) =>
      createVoiceCompanionClient().transcribeAudio(clipInput, input.signal));

  const segments: VideoTranscriptSegment[] = [];
  const seenSegmentKeys = new Set<string>();
  let segSeq = 0;

  for (let i = 0; i < windows.length; i += 1) {
    if (input.signal?.aborted) {
      return { ok: false, reason: "aborted" };
    }
    const win = windows[i]!;
    input.onProgress?.(i, windows.length);

    try {
      const wavBytes = encodeMonoPcm16Wav(win.pcm, TARGET_ASR_SAMPLE_RATE_HZ);
      const response: unknown = await transcribeClip({
        audio_wav_base64: bytesToBase64(wavBytes),
        language: input.language,
        mime_type: "audio/wav",
      });
      if (input.signal?.aborted) {
        return { ok: false, reason: "aborted" };
      }

      const windowSegments = normalizeAsrWindowSegments(
        response,
        {
          durationSec: knownDurationSec,
          endSec: win.endSec,
          startSec: win.startSec,
        },
        () => `asr-${++segSeq}`,
        seenSegmentKeys,
      );
      for (const segment of windowSegments) {
        segments.push(segment);
        input.onSegment?.(segment);
      }
    } catch (error) {
      if (input.signal?.aborted) {
        return { ok: false, reason: "aborted" };
      }
      return {
        detail: errorMessageText(error),
        ok: false,
        reason: "asr_unavailable",
      };
    }
  }

  input.onProgress?.(windows.length, windows.length);

  if (segments.length === 0) {
    return { ok: false, reason: "no_speech" };
  }
  return { ok: true, segments };
}

export function filterTranscriptSegments(
  segments: readonly VideoTranscriptSegment[],
  query: string,
): readonly VideoTranscriptSegment[] {
  const safeSegments = sanitizeVideoTranscriptSegments(segments);
  const normalized = asTrimmedString(query).toLowerCase();
  if (!normalized) return safeSegments;
  return safeSegments.filter((segment) =>
    segment.text.toLowerCase().includes(normalized),
  );
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof text !== "string" || !text) return false;
  if (
    typeof navigator !== "undefined" &&
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === "function"
  ) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to legacy textarea fallback.
    }
  }
  if (
    typeof document !== "undefined" &&
    document.body &&
    typeof document.execCommand === "function"
  ) {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    textarea.style.pointerEvents = "none";
    document.body.appendChild(textarea);
    try {
      textarea.select();
      return Boolean(document.execCommand("copy"));
    } catch {
      return false;
    } finally {
      document.body.removeChild(textarea);
    }
  }
  return false;
}
