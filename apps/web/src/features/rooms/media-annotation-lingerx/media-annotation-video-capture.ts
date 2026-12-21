import {
  MAX_EXPORT_EDGE_PX,
  computeScaledDimensions,
  truncateTimestampTenths,
} from "./media-annotation-model";
import type { FrameCaptureResult } from "./media-annotation-types";

const DOM_SECURITY_ERR_CODE = 18;

/**
 * Classifies browser cross-origin canvas taint errors strictly via structured
 * DOMException / error `name` or numeric `SECURITY_ERR` code (18) — never by
 * parsing natural-language `error.message` substrings.
 */
export function isCanvasSecurityError(error: unknown): boolean {
  if (typeof DOMException !== "undefined" && error instanceof DOMException) {
    return (
      error.name === "SecurityError" || error.code === DOM_SECURITY_ERR_CODE
    );
  }
  if (error instanceof Error) {
    return error.name === "SecurityError";
  }
  if (typeof error === "object" && error !== null) {
    const candidate = error as { name?: unknown; code?: unknown };
    return (
      candidate.name === "SecurityError" ||
      candidate.code === DOM_SECURITY_ERR_CODE
    );
  }
  return false;
}

/**
 * Captures the current decoded frame of a `<video>` element onto a local
 * offscreen canvas (capped at `<= 2048px` on the longest edge). Returns a
 * typed discriminated union so CORS-restricted remote videos degrade cleanly.
 */
export function captureVideoElementFrame(
  video: HTMLVideoElement,
  maxEdge: number = MAX_EXPORT_EDGE_PX,
): FrameCaptureResult {
  const naturalWidth = video.videoWidth;
  const naturalHeight = video.videoHeight;
  if (!naturalWidth || !naturalHeight || video.readyState < 2) {
    return { ok: false, reason: "not_ready" };
  }
  const { width, height } = computeScaledDimensions(
    naturalWidth,
    naturalHeight,
    maxEdge,
  );
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    return { ok: false, reason: "capture_failed" };
  }
  try {
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(video, 0, 0, width, height);
    const dataUrl = canvas.toDataURL("image/png");
    if (!dataUrl || dataUrl === "data:,") {
      return { ok: false, reason: "capture_failed" };
    }
    return {
      ok: true,
      frame: {
        dataUrl,
        naturalWidth,
        naturalHeight,
        timestampSec: truncateTimestampTenths(video.currentTime),
      },
    };
  } catch (error) {
    if (isCanvasSecurityError(error)) {
      return { ok: false, reason: "cors_restricted" };
    }
    return { ok: false, reason: "capture_failed" };
  }
}
