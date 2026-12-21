import {
  MAX_EXPORT_EDGE_PX,
  computeScaledDimensions,
} from "./media-annotation-model";
import type { FrameCaptureResult } from "./media-annotation-types";

/**
 * Detects browser cross-origin canvas taint errors (`SecurityError`) without
 * leaking uncaught exceptions into the console or crashing the UI.
 */
export function isCanvasSecurityError(error: unknown): boolean {
  if (typeof DOMException !== "undefined" && error instanceof DOMException) {
    return error.name === "SecurityError" || error.code === 18;
  }
  if (error instanceof Error) {
    return (
      error.name === "SecurityError" ||
      /tainted|cross-origin|securityerror/iu.test(error.message)
    );
  }
  if (typeof error === "object" && error !== null && "name" in error) {
    return (error as { name?: unknown }).name === "SecurityError";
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
        timestampSec: Number.isFinite(video.currentTime)
          ? video.currentTime
          : 0,
      },
    };
  } catch (error) {
    if (isCanvasSecurityError(error)) {
      return { ok: false, reason: "cors_restricted" };
    }
    return { ok: false, reason: "capture_failed" };
  }
}
