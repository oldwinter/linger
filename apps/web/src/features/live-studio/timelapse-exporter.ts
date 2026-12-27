import { preloadStudioAvatars } from "./avatar-preloader";
import type { GifWorkerLike } from "./gif-worker-client";
import type { TimelapseThemePalette } from "./timelapse-palette";
import {
  collectDeskAnchors,
  createTimelapseBackdropCanvas,
  renderTimelapseFrame,
  TIMELAPSE_DIMENSIONS,
  TIMELAPSE_EXPORT_DIMENSIONS,
  type TimelapseCanvasLabels,
} from "./timelapse-renderer";
import type {
  LiveStudioTimelapseResponse,
  TimelapseAspectRatio,
} from "./types";

export type TimelapseExportStage = "frames" | "palette";

export interface ExportTimelapseOptions {
  readonly aspectRatio: TimelapseAspectRatio;
  readonly avatarImages?: ReadonlyMap<string, HTMLImageElement | null>;
  /** Optional test hook to inject a mock Web Worker for deterministic testing. */
  readonly createWorker?: () => GifWorkerLike;
  readonly data: LiveStudioTimelapseResponse;
  readonly labels: TimelapseCanvasLabels;
  /** Optional monotonic clock override for deterministic unit tests. */
  readonly now?: () => number;
  readonly onProgress?: (percent: number) => void;
  readonly onStageProgress?: (
    stage: TimelapseExportStage,
    percent: number,
  ) => void;
  readonly palette: TimelapseThemePalette;
  readonly redact: boolean;
  readonly signal?: AbortSignal;
  /** Optional delay override for deterministic unit tests. */
  readonly wait?: (ms: number) => Promise<void>;
}

// 12 fps x 10s = 120 frames (80ms delay + 800ms Act 3 dawn hold) with Median-Cut
// 255+1 adaptive palette & transparent delta compression (strictly <= 4.5 MB).
export const GIF_FPS = 12;
export const GIF_FRAME_COUNT = 120;
export const GIF_FRAME_DELAY_MS = 80;
export const GIF_FINAL_HOLD_MS = 800;

// 24 fps x 10s = 240 frames at 4 Mbps eliminates dawn gradient banding cleanly.
export const WEBM_FPS = 24;
export const WEBM_FRAME_COUNT = 240;
export const WEBM_TARGET_DURATION_MS = 10_000;
export const WEBM_FRAME_INTERVAL_MS =
  WEBM_TARGET_DURATION_MS / WEBM_FRAME_COUNT;
export const WEBM_VIDEO_BITS_PER_SECOND = 4_000_000;

const WEBM_MIME_CANDIDATES = [
  "video/webm;codecs=vp9",
  "video/webm;codecs=vp8",
  "video/webm",
] as const;

export class WebmUnsupportedError extends Error {
  constructor() {
    super("Browser does not support client-side WebM recording.");
    this.name = "WebmUnsupportedError";
  }
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) {
    throw new DOMException("Export canceled", "AbortError");
  }
}

function nextFrameYield(ms = 0): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

/**
 * Renders the 10-second timelapse into a 12 fps adaptive-palette GIF89a Blob.
 * Captures frames on an offscreen canvas with preloaded real WebP avatars, then
 * transfers RGBA `ArrayBuffer`s zero-copy to a dedicated Web Worker (closing
 * Wave 4 GIF Worker P2) and always terminates the worker on finish/error/abort.
 */
export async function exportTimelapseGif(
  options: ExportTimelapseOptions,
): Promise<Blob> {
  const {
    aspectRatio,
    createWorker,
    data,
    labels,
    onProgress,
    onStageProgress,
    palette,
    redact,
    signal,
    wait = nextFrameYield,
  } = options;
  throwIfAborted(signal);

  const { height, width } = TIMELAPSE_EXPORT_DIMENSIONS[aspectRatio];
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) {
    throw new Error("Could not acquire 2D canvas context for GIF export.");
  }

  const anchors = collectDeskAnchors(data.events, width, height, aspectRatio);
  const layoutVariant = anchors.length <= 3 ? "compact-loft" : "open-studio";
  const backdropCanvas = createTimelapseBackdropCanvas(
    width,
    height,
    palette,
    layoutVariant,
  );

  // Await real same-origin WebP avatar portraits before rendering frame 0.
  const avatarImages =
    options.avatarImages ??
    (await preloadStudioAvatars(
      anchors.map((a) => a.figure),
      { signal },
    ));
  throwIfAborted(signal);

  const frameBuffers: ArrayBuffer[] = [];
  const delaysMs: number[] = [];

  for (let index = 0; index < GIF_FRAME_COUNT; index += 1) {
    throwIfAborted(signal);
    const progress = index / (GIF_FRAME_COUNT - 1);
    renderTimelapseFrame(ctx, {
      anchors,
      aspectRatio,
      avatarImages,
      backdropCanvas,
      data,
      height,
      labels,
      palette,
      progress,
      redact,
      width,
    });
    const imageData = ctx.getImageData(0, 0, width, height);
    const pixels = imageData.data;
    if (
      pixels.buffer instanceof ArrayBuffer &&
      pixels.byteOffset === 0 &&
      pixels.byteLength === pixels.buffer.byteLength
    ) {
      frameBuffers.push(pixels.buffer);
    } else {
      const ownedCopy = new Uint8ClampedArray(pixels.byteLength);
      ownedCopy.set(pixels);
      frameBuffers.push(ownedCopy.buffer);
    }
    delaysMs.push(
      index === GIF_FRAME_COUNT - 1 ? GIF_FINAL_HOLD_MS : GIF_FRAME_DELAY_MS,
    );

    const pct = Math.round(((index + 1) / GIF_FRAME_COUNT) * 55);
    onProgress?.(pct);
    onStageProgress?.("frames", pct);
    if (index % 6 === 5) {
      await wait(0);
    }
  }

  throwIfAborted(signal);
  onProgress?.(56);
  onStageProgress?.("palette", 56);

  let gifBytes: Uint8Array;
  const canUseWorker = Boolean(createWorker) || typeof Worker === "function";

  if (canUseWorker) {
    const { encodeGifInWorker } = await import("./gif-worker-client");
    gifBytes = await encodeGifInWorker({
      createWorker,
      delaysMs,
      frameBuffers,
      height,
      loopCount: 0,
      onProgress: (workerPct) => {
        const mapped = Math.min(99, 56 + Math.round((workerPct / 100) * 43));
        onProgress?.(mapped);
        onStageProgress?.("palette", mapped);
      },
      signal,
      width,
    });
  } else {
    // Fallback strictly for headless environments without Web Worker (e.g. jsdom unit tests).
    const { encodeGif89a } = await import("./gif-encoder");
    gifBytes = encodeGif89a({
      frames: frameBuffers.map((buffer, idx) => ({
        delayMs: delaysMs[idx] ?? GIF_FRAME_DELAY_MS,
        rgba: new Uint8ClampedArray(buffer),
      })),
      height,
      loopCount: 0,
      onProgress: (fraction) => {
        const mapped = Math.min(99, 56 + Math.round(fraction * 43));
        onProgress?.(mapped);
        onStageProgress?.("palette", mapped);
      },
      width,
    });
  }

  throwIfAborted(signal);
  onProgress?.(100);
  onStageProgress?.("palette", 100);
  const copy = new Uint8Array(gifBytes.byteLength);
  copy.set(gifBytes);
  return new Blob([copy], { type: "image/gif" });
}

export function resolveSupportedWebmMimeType(): string | null {
  if (typeof MediaRecorder === "undefined") return null;
  if (typeof MediaRecorder.isTypeSupported !== "function") {
    return "video/webm";
  }
  for (const candidate of WEBM_MIME_CANDIDATES) {
    if (MediaRecorder.isTypeSupported(candidate)) {
      return candidate;
    }
  }
  return null;
}

/**
 * Renders the 10-second timelapse into a smooth 24 fps, 4 Mbps WebM video via
 * `canvas.captureStream(24)` + `MediaRecorder` with offscreen backdrop caching
 * and preloaded real WebP avatars.
 */
export async function exportTimelapseWebm(
  options: ExportTimelapseOptions,
): Promise<Blob> {
  const {
    aspectRatio,
    data,
    labels,
    now = () => performance.now(),
    onProgress,
    onStageProgress,
    palette,
    redact,
    signal,
    wait = nextFrameYield,
  } = options;
  const mimeType = resolveSupportedWebmMimeType();
  const canvas = document.createElement("canvas");
  if (!mimeType || typeof canvas.captureStream !== "function") {
    throw new WebmUnsupportedError();
  }

  const { height, width } = TIMELAPSE_DIMENSIONS[aspectRatio];
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("Could not acquire 2D canvas context for WebM export.");
  }

  const anchors = collectDeskAnchors(data.events, width, height, aspectRatio);
  const layoutVariant = anchors.length <= 3 ? "compact-loft" : "open-studio";
  const backdropCanvas = createTimelapseBackdropCanvas(
    width,
    height,
    palette,
    layoutVariant,
  );
  const avatarImages =
    options.avatarImages ??
    (await preloadStudioAvatars(
      anchors.map((a) => a.figure),
      { signal },
    ));
  throwIfAborted(signal);

  const stream = canvas.captureStream(WEBM_FPS);
  const chunks: Blob[] = [];
  let activeRecorder: MediaRecorder | undefined;
  let abortListener: (() => void) | null = null;
  let blob: Blob;
  try {
    const recorder = new MediaRecorder(stream, {
      mimeType,
      videoBitsPerSecond: WEBM_VIDEO_BITS_PER_SECOND,
    });
    recorder.ondataavailable = (event) => {
      if (event.data.size > 0) {
        chunks.push(event.data);
      }
    };

    const recorderState: { error: Error | null } = { error: null };
    const stopped = new Promise<Blob>((resolve, reject) => {
      recorder.onerror = () => {
        const error = new Error("MediaRecorder failed while recording WebM.");
        recorderState.error = error;
        reject(error);
      };
      recorder.onstop = () => resolve(new Blob(chunks, { type: mimeType }));
      if (signal) {
        abortListener = () => {
          reject(new DOMException("Export canceled", "AbortError"));
        };
        if (signal.aborted) {
          abortListener();
        } else {
          signal.addEventListener("abort", abortListener, { once: true });
        }
      }
    });
    stopped.catch(() => {});

    activeRecorder = recorder;
    recorder.start(250);
    const startedAtMs = now();

    for (let index = 0; index < WEBM_FRAME_COUNT; index += 1) {
      throwIfAborted(signal);
      if (recorderState.error) throw recorderState.error;
      const progress = index / (WEBM_FRAME_COUNT - 1);
      renderTimelapseFrame(ctx, {
        anchors,
        aspectRatio,
        avatarImages,
        backdropCanvas,
        data,
        height,
        labels,
        palette,
        progress,
        redact,
        width,
      });
      const pct = Math.min(
        98,
        Math.round(((index + 1) / WEBM_FRAME_COUNT) * 98),
      );
      onProgress?.(pct);
      onStageProgress?.("frames", pct);
      const targetElapsedMs = (index + 1) * WEBM_FRAME_INTERVAL_MS;
      const waitMs = Math.max(0, targetElapsedMs - (now() - startedAtMs));
      await wait(waitMs);
    }

    throwIfAborted(signal);
    if (recorder.state !== "inactive") {
      recorder.stop();
    }
    blob = await stopped;
    throwIfAborted(signal);
  } catch (error) {
    try {
      if (activeRecorder && activeRecorder.state !== "inactive") {
        activeRecorder.stop();
      }
    } catch {
      // Ignore cleanup stop errors so AbortError is never masked.
    }
    if (signal?.aborted) {
      if (error instanceof DOMException && error.name === "AbortError") {
        throw error;
      }
      throw new DOMException("Export canceled", "AbortError");
    }
    throw error;
  } finally {
    if (signal && abortListener) {
      signal.removeEventListener("abort", abortListener);
    }
    for (const track of stream.getTracks()) track.stop();
  }

  onProgress?.(100);
  onStageProgress?.("frames", 100);
  return blob;
}

/** Triggers a local browser file download and revokes the temporary object URL. */
export function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = "noopener";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 1_000);
}
