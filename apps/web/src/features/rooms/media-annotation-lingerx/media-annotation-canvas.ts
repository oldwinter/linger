import {
  ANNOTATION_MARKER_FILL,
  ANNOTATION_MARKER_FILL_SOFT,
  ANNOTATION_MARKER_RING,
  ANNOTATION_MARKER_SHADOW,
  computeMarkerMetrics,
  formatTimestampFont,
  resolveBoxPlacement,
  resolveCanonicalTimestampPlacement,
  resolvePinPlacements,
  type ResolvedBoxPlacement,
  type ResolvedPinPlacement,
  type TimestampPillGeometry,
} from "./media-annotation-geometry";
import {
  MAX_EXPORT_EDGE_PX,
  computeScaledDimensions,
} from "./media-annotation-model";
import {
  burnIrreversibleMosaicMask,
  computePixelRedactionRect,
  stripPngMetadataChunks,
} from "./media-annotation-redaction";
import type {
  BoxAnnotation,
  MediaAnnotationItem,
  PinAnnotation,
  RedactAnnotation,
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

const TIMESTAMP_BG = "rgba(15, 17, 23, 0.86)";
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
  ctx.shadowColor = ANNOTATION_MARKER_SHADOW;
  ctx.shadowBlur = Math.max(3, radius * 0.45);
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = Math.max(1, radius * 0.14);

  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.fillStyle = ANNOTATION_MARKER_FILL;
  ctx.fill();

  ctx.shadowColor = "transparent";
  ctx.lineWidth = Math.max(1.5, radius * 0.16);
  ctx.strokeStyle = ANNOTATION_MARKER_RING;
  ctx.stroke();

  ctx.fillStyle = "#ffffff";
  ctx.font = `700 ${Math.max(8, Math.round(radius * 1.05))}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(label, cx, cy + radius * 0.04);
  ctx.restore();
}

function drawBoxAnnotation(
  ctx: CanvasRenderingContext2D,
  placement: ResolvedBoxPlacement,
  strokeWidth: number,
  unit: number,
) {
  const cornerRadius = Math.max(4, Math.round(unit * 10));

  ctx.save();
  drawRoundedRectPath(
    ctx,
    placement.x,
    placement.y,
    placement.width,
    placement.height,
    cornerRadius,
  );
  ctx.fillStyle = ANNOTATION_MARKER_FILL_SOFT;
  ctx.fill();

  ctx.lineWidth = strokeWidth + Math.max(1.5, unit * 2.2);
  ctx.strokeStyle = "rgba(255, 255, 255, 0.88)";
  ctx.stroke();

  ctx.lineWidth = strokeWidth;
  ctx.strokeStyle = ANNOTATION_MARKER_FILL;
  ctx.stroke();
  ctx.restore();

  drawNumberBadge(
    ctx,
    placement.badgeX,
    placement.badgeY,
    placement.radius,
    String(placement.number),
  );
}

function drawPinAnnotation(
  ctx: CanvasRenderingContext2D,
  placement: ResolvedPinPlacement,
  unit: number,
) {
  if (placement.hasCallout) {
    // Draw a crisp leader line from the outer rim of the badge to the exact
    // anchor dot so the pointer stem and origin stay completely unobstructed.
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(placement.calloutStartX, placement.calloutStartY);
    ctx.lineTo(placement.anchorX, placement.anchorY);
    ctx.lineWidth = Math.max(3, unit * 4);
    ctx.strokeStyle = "rgba(255, 255, 255, 0.9)";
    ctx.lineCap = "round";
    ctx.stroke();

    ctx.lineWidth = Math.max(1.5, unit * 2);
    ctx.strokeStyle = ANNOTATION_MARKER_FILL;
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(
      placement.anchorX,
      placement.anchorY,
      placement.anchorDotRadius,
      0,
      Math.PI * 2,
    );
    ctx.fillStyle = ANNOTATION_MARKER_FILL;
    ctx.fill();
    ctx.lineWidth = Math.max(1.25, unit * 1.4);
    ctx.strokeStyle = ANNOTATION_MARKER_RING;
    ctx.stroke();
    ctx.restore();
  }

  drawNumberBadge(
    ctx,
    placement.badgeX,
    placement.badgeY,
    placement.radius,
    String(placement.number),
  );
}

function drawTimestampBadge(
  ctx: CanvasRenderingContext2D,
  pill: TimestampPillGeometry,
  label: string,
) {
  const radius = Math.min(pill.width, pill.height) / 2;

  ctx.save();
  ctx.shadowColor = "rgba(0, 0, 0, 0.35)";
  ctx.shadowBlur = Math.max(
    3,
    Math.round(Math.min(pill.width, pill.height) * 0.3),
  );
  ctx.shadowOffsetY = Math.max(
    1,
    Math.round(Math.min(pill.width, pill.height) * 0.08),
  );

  drawRoundedRectPath(ctx, pill.x, pill.y, pill.width, pill.height, radius);
  ctx.fillStyle = TIMESTAMP_BG;
  ctx.fill();

  ctx.shadowColor = "transparent";
  ctx.lineWidth = 1.25;
  ctx.strokeStyle = TIMESTAMP_BORDER;
  ctx.stroke();

  ctx.font = formatTimestampFont(pill.fontSize);

  if (pill.orientation === "vertical") {
    const centerX = pill.x + pill.width / 2;
    const dotY = pill.y + pill.padX + pill.dotRadius;
    ctx.beginPath();
    ctx.arc(centerX, dotY, pill.dotRadius, 0, Math.PI * 2);
    ctx.fillStyle = ANNOTATION_MARKER_FILL;
    ctx.fill();

    ctx.translate(centerX, dotY + pill.dotRadius + pill.dotGap);
    ctx.rotate(Math.PI / 2);
    ctx.fillStyle = "#ffffff";
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText(label, 0, 0, pill.maxTextWidth);
    ctx.restore();
    return;
  }

  const dotX = pill.x + pill.padX + pill.dotRadius;
  const centerY = pill.y + pill.height / 2;
  ctx.beginPath();
  ctx.arc(dotX, centerY, pill.dotRadius, 0, Math.PI * 2);
  ctx.fillStyle = ANNOTATION_MARKER_FILL;
  ctx.fill();

  ctx.fillStyle = "#ffffff";
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText(
    label,
    dotX + pill.dotRadius + pill.dotGap,
    centerY + 0.5,
    pill.maxTextWidth,
  );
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
 * Composites the base image/frame, optional collision-avoiding timestamp pill,
 * highlight boxes, and numbered pins onto a local offscreen `<canvas>` capped
 * at `<= 2048px` along the longest edge, returning a PNG `File`.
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

    const metrics = computeMarkerMetrics(width, height);
    const redactions = annotations.filter(
      (item): item is RedactAnnotation => item.kind === "redact",
    );
    const boxes = annotations.filter(
      (item): item is BoxAnnotation => item.kind === "box",
    );
    const pins = annotations.filter(
      (item): item is PinAnnotation => item.kind === "pin",
    );

    // Burn irreversible privacy mosaic masks directly onto the pixel buffer
    // before any overlays so original sensitive pixels are completely wiped.
    for (const mask of redactions) {
      burnIrreversibleMosaicMask(
        ctx,
        computePixelRedactionRect(mask, width, height),
        width,
        height,
      );
    }

    // Draw timestamp badge next using the single canonical export-space
    // placement shared with live stage preview.
    if (timestampLabel) {
      const { pill } = resolveCanonicalTimestampPlacement({
        annotations,
        label: timestampLabel,
        maxEdge,
        measureContext: ctx,
        naturalHeight,
        naturalWidth,
      });
      drawTimestampBadge(ctx, pill, timestampLabel);
    }

    for (const box of boxes) {
      drawBoxAnnotation(
        ctx,
        resolveBoxPlacement(box, width, height),
        metrics.strokeWidth,
        metrics.unit,
      );
    }
    const pinPlacements = resolvePinPlacements(pins, width, height);
    for (const pin of pinPlacements) {
      drawPinAnnotation(ctx, pin, metrics.unit);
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
    let outputBlob = blob;
    if (typeof blob.arrayBuffer === "function") {
      const rawBytes = new Uint8Array(await blob.arrayBuffer());
      const sanitizedBytes = stripPngMetadataChunks(rawBytes);
      outputBlob = new Blob([sanitizedBytes], { type: "image/png" });
    }
    const file = new File([outputBlob], filename, {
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
