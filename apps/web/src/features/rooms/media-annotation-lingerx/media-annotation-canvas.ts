import {
  MAX_EXPORT_EDGE_PX,
  computeScaledDimensions,
  normalizedToPixelBox,
  normalizedToPixelPoint,
} from "./media-annotation-model";
import type {
  BoxAnnotation,
  MediaAnnotationItem,
  PinAnnotation,
} from "./media-annotation-types";
import { isCanvasSecurityError } from "./media-annotation-video-capture";

export type CanvasExportResult =
  | {
      readonly ok: true;
      readonly file: File;
      readonly width: number;
      readonly height: number;
    }
  | {
      readonly ok: false;
      readonly reason: "cors_restricted" | "export_failed";
    };

export interface RenderAnnotatedImageInput {
  readonly annotations: readonly MediaAnnotationItem[];
  readonly filename: string;
  readonly maxEdge?: number;
  readonly naturalHeight: number;
  readonly naturalWidth: number;
  readonly source: CanvasImageSource;
  readonly timestampLabel?: string;
}

const MARKER_FILL = "#e52e3b";
const MARKER_RING = "#ffffff";
const MARKER_OUTER_SHADOW = "rgba(15, 17, 23, 0.42)";
const BOX_FILL = "rgba(229, 46, 59, 0.13)";
const TIMESTAMP_BG = "rgba(15, 17, 23, 0.84)";
const TIMESTAMP_BORDER = "rgba(255, 255, 255, 0.24)";

function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
) {
  const r = Math.min(radius, width / 2, height / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + width - r, y);
  ctx.quadraticCurveTo(x + width, y, x + width, y + r);
  ctx.lineTo(x + width, y + height - r);
  ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
  ctx.lineTo(x + r, y + height);
  ctx.quadraticCurveTo(x, y + height, x, y + height - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function drawNumberBadge(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  radius: number,
  label: string,
) {
  ctx.save();
  // Subtle dark rim shadow keeps badges legible over pure white areas.
  ctx.shadowColor = MARKER_OUTER_SHADOW;
  ctx.shadowBlur = Math.max(4, radius * 0.45);
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = Math.max(1, radius * 0.14);

  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.fillStyle = MARKER_FILL;
  ctx.fill();

  ctx.shadowColor = "transparent";
  ctx.lineWidth = Math.max(2, radius * 0.16);
  ctx.strokeStyle = MARKER_RING;
  ctx.stroke();

  ctx.fillStyle = "#ffffff";
  ctx.font = `700 ${Math.round(radius * 1.05)}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(label, cx, cy + radius * 0.04);
  ctx.restore();
}

function drawBoxAnnotation(
  ctx: CanvasRenderingContext2D,
  box: BoxAnnotation,
  width: number,
  height: number,
  unit: number,
) {
  const rect = normalizedToPixelBox(box, width, height);
  const strokeWidth = Math.max(2.5, Math.round(unit * 3.4));
  const cornerRadius = Math.max(6, Math.round(unit * 10));
  const badgeRadius = Math.max(12, Math.round(unit * 15));

  ctx.save();
  drawRoundedRectPath(
    ctx,
    rect.x,
    rect.y,
    rect.width,
    rect.height,
    cornerRadius,
  );
  ctx.fillStyle = BOX_FILL;
  ctx.fill();

  // Outer contrast halo so the highlight frame reads cleanly on dark & light images.
  ctx.lineWidth = strokeWidth + Math.max(2, unit * 2.2);
  ctx.strokeStyle = "rgba(255, 255, 255, 0.85)";
  ctx.stroke();

  ctx.lineWidth = strokeWidth;
  ctx.strokeStyle = MARKER_FILL;
  ctx.stroke();
  ctx.restore();

  const badgeX = Math.min(
    width - badgeRadius - 4,
    Math.max(badgeRadius + 4, rect.x),
  );
  const badgeY = Math.min(
    height - badgeRadius - 4,
    Math.max(badgeRadius + 4, rect.y),
  );
  drawNumberBadge(ctx, badgeX, badgeY, badgeRadius, String(box.number));
}

function drawPinAnnotation(
  ctx: CanvasRenderingContext2D,
  pin: PinAnnotation,
  width: number,
  height: number,
  unit: number,
) {
  const point = normalizedToPixelPoint(pin, width, height);
  const radius = Math.max(13, Math.round(unit * 16.5));
  const cx = Math.min(width - radius - 4, Math.max(radius + 4, point.x));
  const cy = Math.min(height - radius - 4, Math.max(radius + 4, point.y));
  drawNumberBadge(ctx, cx, cy, radius, String(pin.number));
}

function drawTimestampBadge(
  ctx: CanvasRenderingContext2D,
  label: string,
  unit: number,
) {
  const fontSize = Math.max(14, Math.round(unit * 19));
  const padX = Math.max(12, Math.round(unit * 15));
  const padY = Math.max(7, Math.round(unit * 9));
  const dotRadius = Math.max(4, Math.round(unit * 5));
  const dotGap = Math.max(8, Math.round(unit * 10));
  const margin = Math.max(14, Math.round(unit * 18));

  ctx.save();
  ctx.font = `600 ${fontSize}px ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace`;
  const textWidth = ctx.measureText(label).width;
  const pillWidth = padX * 2 + dotRadius * 2 + dotGap + textWidth;
  const pillHeight = fontSize + padY * 2;
  const radius = pillHeight / 2;

  ctx.shadowColor = "rgba(0, 0, 0, 0.35)";
  ctx.shadowBlur = Math.max(8, Math.round(unit * 12));
  ctx.shadowOffsetY = Math.max(2, Math.round(unit * 3));

  drawRoundedRectPath(ctx, margin, margin, pillWidth, pillHeight, radius);
  ctx.fillStyle = TIMESTAMP_BG;
  ctx.fill();

  ctx.shadowColor = "transparent";
  ctx.lineWidth = Math.max(1.25, unit * 1.5);
  ctx.strokeStyle = TIMESTAMP_BORDER;
  ctx.stroke();

  const dotX = margin + padX + dotRadius;
  const centerY = margin + pillHeight / 2;
  ctx.beginPath();
  ctx.arc(dotX, centerY, dotRadius, 0, Math.PI * 2);
  ctx.fillStyle = MARKER_FILL;
  ctx.fill();

  ctx.fillStyle = "#ffffff";
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText(label, dotX + dotRadius + dotGap, centerY + 0.5);
  ctx.restore();
}

function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob | null> {
  return new Promise((resolve, reject) => {
    try {
      canvas.toBlob((blob) => {
        resolve(blob);
      }, "image/png");
    } catch (error) {
      reject(error);
    }
  });
}

function dataUrlToBlob(dataUrl: string): Blob | null {
  const commaIndex = dataUrl.indexOf(",");
  if (commaIndex === -1) return null;
  const meta = dataUrl.slice(0, commaIndex);
  const payload = dataUrl.slice(commaIndex + 1);
  const mimeMatch = /^data:([^;]+)/u.exec(meta);
  const mime = mimeMatch?.[1] ?? "image/png";
  const binary = atob(payload);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mime });
}

/**
 * Composites the base image/frame, optional timestamp pill, highlight boxes,
 * and numbered pins onto a local offscreen `<canvas>` capped at `<= 2048px`
 * along the longest edge, returning a PNG `File` ready for composer staging.
 */
export async function renderAnnotatedImageFile({
  annotations,
  filename,
  maxEdge = MAX_EXPORT_EDGE_PX,
  naturalHeight,
  naturalWidth,
  source,
  timestampLabel,
}: RenderAnnotatedImageInput): Promise<CanvasExportResult> {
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
    return { ok: false, reason: "export_failed" };
  }

  try {
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(source, 0, 0, width, height);

    const unit = Math.min(2.1, Math.max(0.75, Math.max(width, height) / 1000));

    // Render boxes before pins so pins stay clickable and legible on top.
    for (const item of annotations) {
      if (item.kind === "box") {
        drawBoxAnnotation(ctx, item, width, height, unit);
      }
    }
    for (const item of annotations) {
      if (item.kind === "pin") {
        drawPinAnnotation(ctx, item, width, height, unit);
      }
    }
    if (timestampLabel) {
      drawTimestampBadge(ctx, timestampLabel, unit);
    }

    let blob: Blob | null = null;
    if (typeof canvas.toBlob === "function") {
      blob = await canvasToPngBlob(canvas);
    }
    if (!blob && typeof canvas.toDataURL === "function") {
      const dataUrl = canvas.toDataURL("image/png");
      if (dataUrl && dataUrl !== "data:,") {
        blob = dataUrlToBlob(dataUrl);
      }
    }
    if (!blob) {
      return { ok: false, reason: "export_failed" };
    }
    const file = new File([blob], filename, {
      lastModified: Date.now(),
      type: "image/png",
    });
    return { ok: true, file, width, height };
  } catch (error) {
    if (isCanvasSecurityError(error)) {
      return { ok: false, reason: "cors_restricted" };
    }
    return { ok: false, reason: "export_failed" };
  }
}

export function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = "async";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Image could not be loaded"));
    img.src = src;
  });
}
