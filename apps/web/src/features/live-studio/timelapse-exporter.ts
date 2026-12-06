/* oxlint-disable react-doctor/async-await-in-loop -- Frame capture yields to the browser between sequential canvas renders so progress updates and cancellation stay responsive. */
import { encodeGif89a, type GifFrameInput } from "./gif-encoder";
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

const GIF_FRAME_COUNT = 50;
const GIF_FRAME_DELAY_MS = 200; // 50 * 200ms = 10.0s total replay

export const WEBM_TARGET_DURATION_MS = 10_000;
export const WEBM_FRAME_COUNT = 125;
export const WEBM_FRAME_INTERVAL_MS = 80; // 125 * 80ms = 10.0s total replay

const WEBM_MIME_CANDIDATES = [
  "video/webm;codecs=vp9",
  "video/webm;codecs=vp8",
  "video/webm",
] as const;

export class WebmUnsupportedError extends Error {
  constructor() {
    super("WebM MediaRecorder export is unavailable in this browser.");
    this.name = "WebmUnsupportedError";
  }
}

export interface ExportTimelapseOptions {
  readonly aspectRatio: TimelapseAspectRatio;
  readonly data: LiveStudioTimelapseResponse;
  readonly labels: TimelapseCanvasLabels;
  readonly now?: () => number;
  readonly onProgress?: (percent: number) => void;
  readonly palette: TimelapseThemePalette;
  readonly redact: boolean;
  readonly signal?: AbortSignal;
  readonly wait?: (ms: number) => Promise<void>;
}

function nextFrameYield(ms = 0): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) {
    throw new DOMException("Export cancelled", "AbortError");
  }
}

/**
 * Renders the 10-second timelapse offscreen and encodes a pure-TS GIF89a blob
 * with live 0%-100% progress updates.
 */
export async function exportTimelapseGif(
  options: ExportTimelapseOptions,
): Promise<Blob> {
  const { aspectRatio, data, labels, onProgress, palette, redact, signal } =
    options;
  const { height, width } = TIMELAPSE_EXPORT_DIMENSIONS[aspectRatio];

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) {
    throw new Error("Could not acquire 2D canvas context for GIF export.");
  }

  const anchors = collectDeskAnchors(data.events, width, height, aspectRatio);
  const backdropCanvas = createTimelapseBackdropCanvas(width, height, palette);

  const frames: GifFrameInput[] = [];
  for (let index = 0; index < GIF_FRAME_COUNT; index += 1) {
    throwIfAborted(signal);
    const progress = index / (GIF_FRAME_COUNT - 1);
    renderTimelapseFrame(ctx, {
      anchors,
      aspectRatio,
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
    frames.push({
      delayMs: index === GIF_FRAME_COUNT - 1 ? 800 : GIF_FRAME_DELAY_MS,
      rgba: new Uint8ClampedArray(imageData.data),
    });
    onProgress?.(Math.round(((index + 1) / GIF_FRAME_COUNT) * 82));
    if (index % 4 === 3) {
      await nextFrameYield(0);
    }
  }

  throwIfAborted(signal);
  onProgress?.(90);
  await nextFrameYield(0);

  const gifBytes = encodeGif89a({
    frames,
    height,
    loopCount: 0,
    width,
  });

  throwIfAborted(signal);
  onProgress?.(100);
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
 * Renders the 10-second timelapse into a client-side WebM video via
 * `canvas.captureStream` + `MediaRecorder` when supported by the browser.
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

  const stream = canvas.captureStream(15);
  const chunks: Blob[] = [];
  const recorder = new MediaRecorder(stream, { mimeType });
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
  });
  // Guard against unhandled rejections if MediaRecorder fails during the frame loop or abort.
  stopped.catch(() => {});

  const anchors = collectDeskAnchors(data.events, width, height, aspectRatio);
  const backdropCanvas = createTimelapseBackdropCanvas(width, height, palette);

  recorder.start(250);
  const startedAtMs = now();

  try {
    for (let index = 0; index < WEBM_FRAME_COUNT; index += 1) {
      throwIfAborted(signal);
      if (recorderState.error) throw recorderState.error;
      const progress = index / (WEBM_FRAME_COUNT - 1);
      renderTimelapseFrame(ctx, {
        anchors,
        aspectRatio,
        backdropCanvas,
        data,
        height,
        labels,
        palette,
        progress,
        redact,
        width,
      });
      onProgress?.(
        Math.min(98, Math.round(((index + 1) / WEBM_FRAME_COUNT) * 98)),
      );
      const targetElapsedMs = (index + 1) * WEBM_FRAME_INTERVAL_MS;
      const waitMs = Math.max(0, targetElapsedMs - (now() - startedAtMs));
      await wait(waitMs);
    }
  } catch (error) {
    if (recorder.state !== "inactive") {
      recorder.stop();
    }
    for (const track of stream.getTracks()) track.stop();
    throw error;
  }

  if (recorder.state !== "inactive") {
    recorder.stop();
  }
  const blob = await stopped;
  for (const track of stream.getTracks()) track.stop();
  onProgress?.(100);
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
